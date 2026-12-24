/**
 * @file analytics.js — Pure calculations: buckets, calibration, context,
 * cache economics, forecasting, waste, credits, drain, advisor, heatmap.
 *
 * Original implementation. No DOM/network. Loaded after shared/usage.js;
 * merges into globalThis.ClaudeCounter.shared. Node tests require it after
 * usage.js (see test/analytics.test.mjs).
 *
 * Endpoint honesty: this file only *parses* fields if they appear in the
 * /usage or SSE payloads we already receive. It does not invent or fetch
 * undocumented endpoints for credits/routines/orgs; absent data stays
 * absent (hidden in UI, never shown as 0).
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	const clamp100 = (v) => Math.max(0, Math.min(100, v));
	const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
	const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

	// ---------- 1. Buckets: per-model / credits / routines / plan / org ----------
	const MODEL_LABELS = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', design: 'Design' };
	function labelForKey(key) {
		for (const [k, v] of Object.entries(MODEL_LABELS)) if (key.toLowerCase().includes(k)) return v;
		return key.replace(/^(seven_day|weekly|five_hour|session)[_-]?/i, '').replace(/[_-]+/g, ' ').trim() || key;
	}
	function bucketFrom(key, w, scale = 1) {
		if (!w || typeof w !== 'object') return null;
		const raw = num(w.utilization) ?? num(w.pct) ?? num(w.percent) ??
			(num(w.used) !== null && num(w.limit) > 0 ? (w.used / w.limit) * 100 / scale : null);
		if (raw === null) return null;
		const resetMs = base.parseResetMs ? base.parseResetMs(w.resets_at ?? w.reset_at ?? w.resetsAt) : null;
		return {
			key, label: labelForKey(key), pct: clamp100(raw * scale),
			resets_at: resetMs ? new Date(resetMs).toISOString() : null,
			window_hours: num(w.window_hours) > 0 ? Math.min(w.window_hours, 24 * 31) : (key.includes('five') || key.includes('session') ? 5 : 168)
		};
	}
	/**
	 * Defensively extract extra buckets/credits/routines/plan/org from a
	 * usage-shaped payload. Returns null when nothing extra is present.
	 * Recognized shapes (only if present): seven_day_<model>/weekly_<model>/
	 * <model> window objects, extra_usage/overage {spent,limit,...},
	 * prepaid_credits/credits {balance,...}, routines/routine_runs
	 * {used,limit}, plan/tier strings, organization/org {name,uuid}.
	 */
	function parseUsageBuckets(raw, scaleHint = null) {
		if (!raw || typeof raw !== 'object') return null;
		const out = {};
		const buckets = [];
		// Scale is explicit from the caller (endpoint % = 1, SSE
		// fraction = 100); guessing from a `windows` key mis-scaled
		// SSE buckets without windows and dropped endpoint buckets
		// when an empty windows object was present.
		const scale = scaleHint === 100 || scaleHint === 1 ? scaleHint : (raw.windows ? 100 : 1);
		// Buckets may sit at top level, inside windows{}, or both.
		const sources = [raw];
		if (raw.windows && typeof raw.windows === 'object') sources.push(raw.windows);
		for (const source of sources) for (const [key, value] of Object.entries(source)) {
			if (['five_hour', 'seven_day', '5h', '7d', 'session', 'weekly'].includes(key)) continue;
			if (/^(seven_day|weekly|five_hour|session)[_-]/i.test(key) ||
				Object.keys(MODEL_LABELS).some((m) => key.toLowerCase() === m || key.toLowerCase().endsWith('_' + m))) {
				const b = bucketFrom(key, value, scale);
				if (b) buckets.push(b);
			}
		}
		if (buckets.length) out.buckets = [...new Map(buckets.map((b) => [b.key, b])).values()].slice(0, 32);
		const money = (o) => {
			if (!o || typeof o !== 'object') return null;
			const spent = num(o.spent) ?? num(o.used_amount) ?? num(o.amount_used) ?? num(o.current_spend);
			const limit = num(o.limit) ?? num(o.monthly_limit) ?? num(o.spend_limit) ?? num(o.cap);
			const balance = num(o.balance) ?? num(o.remaining) ?? num(o.prepaid_balance) ?? num(o.credits_remaining);
			if (spent === null && limit === null && balance === null) return null;
			return {
				...(spent !== null ? { spent } : {}), ...(limit !== null ? { limit } : {}),
				...(balance !== null ? { balance } : {}),
				currency: typeof o.currency === 'string' ? o.currency.toUpperCase() : 'USD',
				pct: spent !== null && limit > 0 ? clamp100((spent / limit) * 100) : null
			};
		};
		const credits = money(raw.prepaid_credits) || money(raw.credits) || money(raw.extra_usage) ||
			money(raw.overage) || money(raw.overage_spend_limit);
		if (credits) out.credits = credits;
		const r = raw.routines || raw.routine_runs || raw.routine_budget;
		if (r && typeof r === 'object' && (num(r.used) !== null || num(r.limit) !== null)) {
			out.routines = {
				used: num(r.used), limit: num(r.limit),
				pct: num(r.used) !== null && num(r.limit) > 0 ? clamp100((r.used / r.limit) * 100) : null,
				resets_at: (() => { const ms = base.parseResetMs?.(r.resets_at ?? r.reset_at); return ms ? new Date(ms).toISOString() : null; })()
			};
		}
		const plan = raw.plan || raw.tier || raw.subscription_tier || raw.organization?.plan || raw.org?.plan;
		if (typeof plan === 'string' && plan) out.plan = plan.slice(0, 60);
		const org = raw.organization || raw.org;
		if (org && typeof org === 'object' && (org.name || org.uuid || org.id)) {
			out.org = { name: typeof org.name === 'string' ? org.name.slice(0, 80) : null, id: org.uuid || org.id || null };
		}
		return Object.keys(out).length ? out : null;
	}
	/** Parse an organizations-list-shaped payload if one is ever supplied. */
	function parseOrganizations(raw) {
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.organizations) ? raw.organizations : null;
		if (!list) return null;
		return list.filter((o) => o && (o.uuid || o.id)).map((o) => ({
			id: o.uuid || o.id, name: typeof o.name === 'string' ? o.name : null,
			plan: typeof (o.plan || o.tier) === 'string' ? (o.plan || o.tier) : null
		}));
	}
	/** Tiered polling: core usage frequent, credits/routines ~30min. */
	function pollIntervalMs(kind) { return kind === 'credits' || kind === 'routines' ? 30 * 60000 : 5 * 60000; }
	function shouldPoll(kind, lastFetchMs, nowMs = Date.now(), failures = 0) {
		if (!lastFetchMs) return true;
		return nowMs - lastFetchMs >= Math.max(pollIntervalMs(kind), backoffDelayMs(failures));
	}
	/** Exponential backoff on 429/5xx: 30s,1m,2m,... capped 30m. */
	function backoffDelayMs(failures) {
		if (!failures || failures < 1) return 0;
		return Math.min(30 * 60000, 30000 * 2 ** (failures - 1));
	}
	/** Account/org switch => cached snapshot+history must be cleared. */
	function shouldClearOnAccountChange(prevOrgId, nextOrgId) {
		return !!(prevOrgId && nextOrgId && prevOrgId !== nextOrgId);
	}

	// ---------- 2. Token calibration tiers ----------
	// o200k_base systematically under-counts Claude tokens; factors are
	// planning estimates (labelled ≈, shown as a range), not measurements.
	const CALIBRATION = Object.freeze({
		opus: { factor: 1.25, spread: 0.12 }, sonnet: { factor: 1.2, spread: 0.1 },
		haiku: { factor: 1.15, spread: 0.1 }, fable: { factor: 1.3, spread: 0.15 },
		default: { factor: 1.2, spread: 0.12 }
	});
	function modelFamily(model) {
		const m = String(model || '').toLowerCase();
		return Object.keys(CALIBRATION).find((k) => k !== 'default' && m.includes(k)) || 'default';
	}
	/**
	 * Tier 1 measured (server input_tokens), tier 2 calibrated range from
	 * raw o200k count, tier 3 chars/token fallback. planning = upper end.
	 */
	function calibrateTokens({ rawCount = null, measured = null, charCount = null, model = null } = {}) {
		if (num(measured) > 0) return { tier: 'measured', estimate: measured, low: measured, high: measured, planning: measured, label: `${measured.toLocaleString()} tokens` };
		if (num(rawCount) > 0) {
			const { factor, spread } = CALIBRATION[modelFamily(model)];
			const est = rawCount * factor;
			const low = Math.round(est * (1 - spread)), high = Math.round(est * (1 + spread));
			return { tier: 'calibrated', estimate: Math.round(est), low, high, planning: high, factor, label: `≈${low.toLocaleString()}–${high.toLocaleString()} tokens` };
		}
		if (num(charCount) > 0) {
			const est = Math.round(charCount / 3.5);
			return { tier: 'fallback', estimate: est, low: Math.round(est * 0.8), high: Math.round(est * 1.25), planning: Math.round(est * 1.25), label: `≈${est.toLocaleString()} tokens (rough)` };
		}
		return null;
	}
	/** Find server-reported input_tokens defensively in a message/conversation. */
	function measuredInputTokens(obj) {
		if (!obj || typeof obj !== 'object') return null;
		const direct = num(obj.input_tokens) ?? num(obj.usage?.input_tokens) ?? num(obj.token_usage?.input_tokens);
		if (direct > 0) return direct;
		return null;
	}

	// ---------- 3. Context composition / turns-to-full / compaction ----------
	function contextComposition(parts, limitTokens = 200000) {
		const entries = Object.entries(parts || {}).filter(([, v]) => num(v) > 0)
			.map(([key, tokens]) => ({ key, tokens: Math.min(tokens, 1e9) }));
		const used = entries.reduce((a, e) => a + e.tokens, 0);
		const limit = num(limitTokens) > 0 ? Math.min(limitTokens, 1e9) : 200000;
		return {
			parts: entries.map((e) => ({ ...e, pctOfWindow: (e.tokens / limit) * 100, pctOfUsed: used ? (e.tokens / used) * 100 : 0 })),
			used, free: Math.max(0, limit - used), limit,
			pct: clamp100((used / limit) * 100),
			level: used / limit >= 0.8 ? 'red' : used / limit >= 0.5 ? 'amber' : 'ok'
		};
	}
	function turnsToFull({ used, limit = 200000, growthPerTurn = [] } = {}) {
		const growths = (growthPerTurn || []).filter((g) => num(g) > 0);
		if (num(used) === null || growths.length < 2) return null;
		const remaining = Math.max(0, limit - used);
		const p50 = median(growths), p90 = quantile(growths, 0.9);
		return { turnsP50: Math.floor(remaining / p50), turnsP90: Math.floor(remaining / p90), medianGrowth: p50, p90Growth: p90 };
	}
	/** Detect a compaction summary block in trunk messages (defensive). */
	function detectCompaction(messages) {
		const list = Array.isArray(messages) ? messages : [];
		for (let i = list.length - 1; i >= 0; i--) {
			const m = list[i];
			const text = (Array.isArray(m?.content) ? m.content : [])
				.map((c) => (typeof c?.text === 'string' ? c.text.slice(0, 600) : '')).join('\n');
			if (m?.is_compaction_summary || m?.type === 'compaction_summary' ||
				/this session is being continued from a previous conversation|conversation summary|compacted context/i.test(text.slice(0, 500))) {
				return { compacted: true, summaryIndex: i, summaryChars: text.length };
			}
		}
		return { compacted: false, summaryIndex: null, summaryChars: 0 };
	}
	function inferContextTier(maxObservedTokens) {
		return num(maxObservedTokens) > 200000 ? 1000000 : 200000;
	}

	// ---------- 4 + 11. API-equivalent pricing / cache economics ----------
	// Versioned planning table, USD per million tokens. Labelled
	// API-equivalent, never "what you're billed" on a subscription.
	const PRICING_VERSION = '2026-12-planning';
	const PRICING = Object.freeze({
		opus: { input: 15, output: 75 }, sonnet: { input: 3, output: 15 },
		haiku: { input: 0.8, output: 4 }, fable: { input: 15, output: 75 },
		default: { input: 3, output: 15 }
	});
	function apiEquivalentCost({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, model = null } = {}) {
		inputTokens = Math.max(0, num(inputTokens) || 0);
		outputTokens = Math.max(0, num(outputTokens) || 0);
		cacheReadTokens = Math.max(0, num(cacheReadTokens) || 0);
		cacheWriteTokens = Math.max(0, num(cacheWriteTokens) || 0);
		const p = PRICING[modelFamily(model)];
		const longTier = inputTokens + cacheReadTokens + cacheWriteTokens > 200000 ? 2 : 1; // >200k tier approx
		const usd = ((inputTokens * p.input + cacheWriteTokens * p.input * 1.25 + cacheReadTokens * p.input * 0.1) * longTier +
			outputTokens * p.output) / 1e6;
		return { usd, pricingVersion: PRICING_VERSION, longContextTier: longTier > 1, label: `≈$${usd.toFixed(2)} API-equivalent (not billed)` };
	}
	/**
	 * Cold-return penalty: resuming after cache expiry rewrites context
	 * at 1.25x instead of reading at 0.1x. TTL is an estimate on claude.ai.
	 */
	function cacheEconomics({ contextTokens, model = null, cachedUntilMs = null, nowMs = Date.now(), warnThresholdUsd = 0.05 } = {}) {
		if (!(num(contextTokens) > 0)) return null;
		const p = PRICING[modelFamily(model)];
		const warmUsd = (contextTokens * p.input * 0.1) / 1e6;
		const coldUsd = (contextTokens * p.input * 1.25) / 1e6;
		const penaltyUsd = coldUsd - warmUsd;
		const msLeft = cachedUntilMs ? cachedUntilMs - nowMs : null;
		return {
			warmUsd, coldUsd, penaltyUsd, msLeft,
			hitRateNote: 'scenario math; claude.ai does not expose cache token classes',
			warn: penaltyUsd >= warnThresholdUsd && msLeft !== null && msLeft > 0 && msLeft <= 60000,
			expired: msLeft !== null && msLeft <= 0,
			label: `cold return ≈$${penaltyUsd.toFixed(2)} more (API-equivalent)`
		};
	}

	// ---------- 5. Split forecasting ----------
	function historyPoints(history, key) {
		return (base.normalizeHistory ? base.normalizeHistory(history) : history || [])
			.filter((pt) => pt[key] !== null && pt[key] !== undefined);
	}
	/** Session: EWMA slope over recent snapshots, damped early. */
	function sessionForecast(history, usage, nowMs = Date.now()) {
		const pct = num(usage?.five_hour?.utilization);
		if (pct === null) return null;
		const pts = historyPoints(history, 'session').slice(-20);
		const slopes = [];
		for (let i = 1; i < pts.length; i++) {
			const dtH = (pts[i].t - pts[i - 1].t) / 3600000;
			const d = pts[i].session - pts[i - 1].session;
			if (dtH > 0.01 && dtH < 6 && d >= 0) slopes.push(d / dtH); // pts/hour, ignore resets
		}
		if (slopes.length < 2) return { pct, slopePerHour: null, projectedFinishPct: null, etaToLimitMs: null, confidence: 'low' };
		let ewma = slopes[0];
		for (const s of slopes.slice(1)) ewma = 0.4 * s + 0.6 * ewma;
		const resetMs = base.parseResetMs?.(usage.five_hour.resets_at);
		const remainingH = resetMs ? Math.max(0, (resetMs - nowMs) / 3600000) : null;
		const elapsedH = resetMs ? Math.max(0, 5 - remainingH) : null;
		const damping = elapsedH === null ? 1 : Math.min(1, elapsedH / 1); // thin early slice damped
		const projected = remainingH === null ? null : Math.min(999, pct + ewma * damping * remainingH);
		const eta = pct >= 100 ? nowMs : ewma > 0 ? nowMs + ((100 - pct) / ewma) * 3600000 : null;
		return {
			pct, slopePerHour: ewma, projectedFinishPct: projected, etaToLimitMs: eta,
			willHitLimit: !!(eta && resetMs && eta < resetMs),
			range: projected === null ? null : { low: Math.min(999, pct + ewma * 0.6 * remainingH), high: Math.min(999, pct + ewma * 1.4 * remainingH) },
			confidence: slopes.length >= 6 ? 'medium' : 'low',
			label: projected === null ? '' : `${Math.round(pct)}% → ~${Math.round(projected)}% by reset`
		};
	}
	/** Weekday/hour activity weights from positive weekly deltas. */
	function activityWeights(history) {
		const pts = historyPoints(history, 'weekly');
		const byWeekday = Array(7).fill(0), byHour = Array(24).fill(0);
		let total = 0, spanDays = 0;
		if (pts.length >= 2) spanDays = (pts[pts.length - 1].t - pts[0].t) / 86400000;
		for (let i = 1; i < pts.length; i++) {
			const d = pts[i].weekly - pts[i - 1].weekly;
			if (d <= 0 || d > 50) continue;
			const date = new Date(pts[i].t);
			byWeekday[date.getDay()] += d; byHour[date.getHours()] += d; total += d;
		}
		if (!total) return null;
		const norm = (arr) => { const avg = arr.reduce((a, b) => a + b, 0) / arr.length; return arr.map((v) => (avg ? v / avg : 1)); };
		return { weekday: norm(byWeekday), hour: norm(byHour), spanDays, totalDelta: total };
	}
	/**
	 * Weekly: proportional pace + activity-shaped exhaustion (falls back
	 * to straight-line under ~3 weeks of history), required rate,
	 * resume-at advice, range.
	 */
	function weeklyForecast(history, usage, nowMs = Date.now()) {
		const pct = num(usage?.seven_day?.utilization);
		if (pct === null) return null;
		const resetMs = base.parseResetMs?.(usage.seven_day.resets_at);
		if (!resetMs) return { pct, status: 'unknown' };
		const totalMs = 7 * 86400000, startMs = resetMs - totalMs;
		const elapsedMs = Math.max(0, Math.min(totalMs, nowMs - startMs));
		const remainingMs = Math.max(0, resetMs - nowMs);
		const expectedPct = (elapsedMs / totalMs) * 100;
		const straightEta = pct > 0 && pct < 100 ? startMs + elapsedMs * (100 / pct) : pct >= 100 ? nowMs : null;
		const weights = activityWeights(history);
		const useActivity = !!(weights && weights.spanDays >= 21);
		let etaMs = straightEta, projectedFinishPct = elapsedMs > 0 ? Math.min(999, pct * (totalMs / elapsedMs)) : null;
		if (useActivity && pct > 0 && pct < 100) {
			// Spend remaining quota along learned weekday/hour shape.
			const ratePerWeightedHour = pct / Math.max(1, elapsedMs / 3600000); // approx base
			let remaining = 100 - pct, t = nowMs, guard = 0;
			while (remaining > 0 && t < resetMs && guard++ < 24 * 31) {
				const d = new Date(t);
				const w = (weights.weekday[d.getDay()] + weights.hour[d.getHours()]) / 2;
				remaining -= ratePerWeightedHour * Math.max(0.05, w);
				t += 3600000;
			}
			etaMs = remaining <= 0 ? t : null;
			projectedFinishPct = remaining <= 0 ? 100 : pct + ((100 - pct) - remaining);
		}
		const requiredPerDay = remainingMs > 0 ? (100 - pct) / (remainingMs / 86400000) : null;
		// Resume-at: pause until X so straight-line burn finishes <=100.
		let resumeAtMs = null;
		if (straightEta && straightEta < resetMs && pct > 0) {
			const burnPerMs = pct / Math.max(1, elapsedMs);
			const activeMsNeeded = (100 - pct) / burnPerMs;
			resumeAtMs = resetMs - activeMsNeeded;
			if (resumeAtMs <= nowMs) resumeAtMs = null;
		}
		return {
			pct, expectedPct, deltaPct: pct - expectedPct, projectedFinishPct,
			etaToLimitMs: etaMs, willHitLimit: !!(etaMs && etaMs < resetMs),
			method: useActivity ? 'activity-shaped' : 'straight-line',
			requiredPerDay, resumeAtMs,
			range: projectedFinishPct === null ? null : { low: projectedFinishPct * 0.8, high: projectedFinishPct * 1.2 },
			status: pct - expectedPct > 2 ? 'over' : pct - expectedPct < -2 ? 'under' : 'on'
		};
	}

	// ---------- 6. Waste / plan fit ----------
	function wasteMath(usage, settings, forecast = null) {
		const pct = num(usage?.seven_day?.utilization);
		if (pct === null) return null;
		const projected = num(forecast?.projectedFinishPct) ?? pct;
		const unusedPct = Math.max(0, 100 - Math.min(100, projected));
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings || {};
		const price = num(s.planPrice);
		return {
			projectedFinishPct: projected, unusedPct,
			monthlyWaste: price ? price * (unusedPct / 100) : null,
			yearlyWaste: price ? price * 12 * (unusedPct / 100) : null,
			currency: s.planCurrency || 'USD',
			underUseAlert: unusedPct >= 40,
			label: price && unusedPct > 0
				? `~${Math.round(unusedPct)}% projected unused ≈ ${s.planCurrency || 'USD'} ${(price * 12 * unusedPct / 100).toFixed(0)}/yr at your entered price`
				: `~${Math.round(unusedPct)}% projected unused (enter plan price for $ math)`
		};
	}
	function planFit(history) {
		const pts = historyPoints(history, 'weekly');
		if (pts.length < 10) return null;
		const maxWeekly = Math.max(...pts.map((p) => p.weekly));
		const hits = pts.filter((p) => p.weekly >= 99).length;
		if (maxWeekly < 50) return { advice: 'downgrade-candidate', maxWeekly, label: `weekly peak ${Math.round(maxWeekly)}% in local history — a cheaper plan may fit` };
		if (hits >= 3) return { advice: 'upgrade-or-credits', maxWeekly, label: 'repeatedly hitting weekly cap in local history — compare upgrade vs credit spend' };
		return { advice: 'fits', maxWeekly, label: 'usage fits current plan in local history' };
	}

	// ---------- 7. Messages-left v2 ----------
	function sessionJumps(history, model = null) {
		const pts = historyPoints(history, 'session');
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i].session - pts[i - 1].session;
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600000) {
				jumps.push({ jump, model: pts[i].model || null, contextTokens: pts[i].contextTokens || null });
			}
		}
		return model ? jumps.filter((j) => !j.model || modelFamily(j.model) === modelFamily(model)) : jumps;
	}
	function messagesLeftV2(history, usage, { model = null, contextTokens = null } = {}) {
		const useWeekly = num(usage?.five_hour?.utilization) === null;
		const pct = useWeekly ? num(usage?.seven_day?.utilization) : num(usage?.five_hour?.utilization);
		if (pct === null) return null;
		if (pct >= 100) return { fresh: 0, thisChat: 0 };
		// No-5h plans: weekly jumps, not session jumps at weekly scale.
		const jumps = useWeekly
			? (() => { const pts = historyPoints(history, 'weekly'); const out = [];
				for (let i = 1; i < pts.length; i++) { const j = pts[i].weekly - pts[i - 1].weekly;
					if (j > 0.01 && j < 50 && pts[i].t - pts[i - 1].t < 6 * 3600000) out.push({ jump: j, model: pts[i].model || null, contextTokens: pts[i].contextTokens || null }); }
				return model ? out.filter((j) => !j.model || modelFamily(j.model) === modelFamily(model)) : out; })()
			: sessionJumps(history, model);
		if (jumps.length < 3) return null;
		const values = jumps.map((j) => j.jump);
		const p50 = median(values), p90 = quantile(values, 0.9);
		const fresh = Math.floor((100 - pct) / p50);
		// This-chat messages scale with context size vs typical jump context.
		let thisChat = fresh;
		const contexts = jumps.map((j) => j.contextTokens).filter((c) => num(c) > 0);
		if (num(contextTokens) > 0 && contexts.length >= 3) {
			const typical = median(contexts);
			const scale = Math.max(0.5, Math.min(4, contextTokens / Math.max(1000, typical)));
			thisChat = Math.floor((100 - pct) / (p50 * scale));
		} else if (num(contextTokens) > 100000) {
			thisChat = Math.floor(fresh / 2); // large-context heuristic, labelled estimate
		}
		return { fresh, thisChat, range: { low: Math.floor((100 - pct) / p90), high: fresh }, medianJump: p50, samples: jumps.length };
	}

	// ---------- 8. Credits burn-down ----------
	function creditsBurn(history, credits, nowMs = Date.now()) {
		if (!credits) return null;
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => num(p.creditsBalance) !== null || num(p.creditsSpent) !== null);
		let perDay = null;
		if (pts.length >= 2) {
			const rates = [];
			for (let i = 1; i < pts.length; i++) {
				const days = (pts[i].t - pts[i - 1].t) / 86400000;
				if (days < 0.04) continue;
				const spentDelta = num(pts[i].creditsSpent) !== null && num(pts[i - 1].creditsSpent) !== null
					? pts[i].creditsSpent - pts[i - 1].creditsSpent
					: num(pts[i - 1].creditsBalance) !== null && num(pts[i].creditsBalance) !== null
						? pts[i - 1].creditsBalance - pts[i].creditsBalance : null;
				if (spentDelta !== null && spentDelta >= 0) rates.push(spentDelta / days);
			}
			if (rates.length) { perDay = rates[0]; for (const r of rates.slice(1)) perDay = 0.4 * r + 0.6 * perDay; }
		}
		const balance = num(credits.balance);
		const daysLeft = perDay > 0 && balance !== null ? balance / perDay : null;
		const monthEnd = new Date(nowMs); monthEnd.setMonth(monthEnd.getMonth() + 1, 0);
		const daysToMonthEnd = Math.max(0, (monthEnd - nowMs) / 86400000);
		const projectedMonthSpend = perDay !== null && num(credits.spent) !== null ? credits.spent + perDay * daysToMonthEnd : null;
		return {
			perDay, daysLeft, projectedMonthSpend,
			breachProjected: !!(projectedMonthSpend !== null && num(credits.limit) > 0 && projectedMonthSpend > credits.limit),
			currency: credits.currency || 'USD'
		};
	}

	// ---------- 9. Drain / anomaly ----------
	function drainAnomaly(history, nowMs = Date.now()) {
		const pts = historyPoints(history, 'session');
		if (pts.length < 8) return null;
		const recent = pts.filter((p) => p.t >= nowMs - 3600000);
		const recentDelta = recent.length >= 2 ? recent[recent.length - 1].session - recent[0].session : 0;
		const hourly = [];
		for (let i = 1; i < pts.length; i++) {
			const dtH = (pts[i].t - pts[i - 1].t) / 3600000;
			const d = pts[i].session - pts[i - 1].session;
			if (dtH > 0.05 && dtH < 6 && d >= 0) hourly.push(d / dtH);
		}
		const baseline = median(hourly);
		if (!baseline || baseline <= 0) return null;
		const ratio = recentDelta / baseline; // last hour vs typical pts/hour
		return {
			recentDelta, baselinePerHour: baseline, ratio,
			alert: recentDelta >= 10 && ratio >= 3,
			label: recentDelta >= 10 && ratio >= 3
				? `this hour burned ~${ratio.toFixed(1)}× your normal rate — check for a runaway chat/tool loop` : ''
		};
	}

	// ---------- 10. Advisor tips, non-double-counted ----------
	function advisorTips({ composition = null, cache = null, usage = null, messages = null } = {}) {
		const tips = [];
		let remainingFraction = 1; // savings apply to what previous tips leave
		const add = (id, text, savingPct) => {
			const effective = Math.max(0, Math.min(90, savingPct)) * remainingFraction;
			remainingFraction *= 1 - effective / 100;
			tips.push({ id, text, savingPct: Math.round(effective * 10) / 10 });
		};
		if (composition && composition.pct >= 80) {
			add('fresh-chat', `This chat is ${Math.round(composition.pct)}% of context — a fresh chat for the next task avoids re-reading it.`, 30);
		} else if (composition && composition.pct >= 50) {
			add('compact', `Context ${Math.round(composition.pct)}% full — compacting/summarizing soon is cheaper than late.`, 15);
		}
		if (cache && cache.penaltyUsd >= 0.05 && !cache.expired) {
			add('cache', `Send before cache expiry or this chat costs ${cache.label}.`, 10);
		}
		if (messages && messages.fresh > 0 && messages.thisChat < messages.fresh * 0.6) {
			add('smaller-model', `~${messages.thisChat} messages left in this chat vs ~${messages.fresh} fresh — smaller model or fresh chat stretches it.`, 20);
		}
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		if (binding && binding.pct >= 90 && binding.pct < 100) {
			add('pace', `${binding.label || binding.key} at ${Math.round(binding.pct)}% — short messages / smaller model until reset.`, 10);
		}
		return tips.sort((a, b) => b.savingPct - a.savingPct);
	}

	// ---------- 11. Heatmap, reset detection, history import ----------
	function usageHeatmap(history) {
		const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
		const pts = historyPoints(history, 'weekly');
		for (let i = 1; i < pts.length; i++) {
			const d = pts[i].weekly - pts[i - 1].weekly;
			if (d <= 0 || d > 50) continue;
			const date = new Date(pts[i].t);
			grid[date.getDay()][date.getHours()] += d;
		}
		const max = Math.max(0, ...grid.flat());
		return { grid, max, hasData: max > 0 };
	}
	/** Reset happened: pct dropped sharply or reset time moved forward. */
	function detectResets(prevUsage, nextUsage) {
		const resets = [];
		for (const key of ['five_hour', 'seven_day']) {
			const prev = num(prevUsage?.[key]?.utilization), next = num(nextUsage?.[key]?.utilization);
			if (prev !== null && next !== null && prev >= 50 && next < prev - 30) resets.push({ key, prev, next });
		}
		for (const b of Array.isArray(nextUsage?.buckets) ? nextUsage.buckets : []) {
			const prevB = (Array.isArray(prevUsage?.buckets) ? prevUsage.buckets : []).find((x) => x.key === b.key);
			if (prevB && prevB.pct >= 50 && b.pct < prevB.pct - 30) resets.push({ key: b.key, prev: prevB.pct, next: b.pct });
		}
		return resets;
	}
	/** Parse exported history JSON (our format or raw points) for import. */
	function parseHistoryImport(text) {
		let data;
		try { data = JSON.parse(text); } catch { return null; }
		const rawPoints = Array.isArray(data) ? data : Array.isArray(data?.points) ? data.points : null;
		if (!rawPoints) return null;
		const points = rawPoints.filter((p) => p && typeof p === 'object').map((p) => ({
			t: num(p.t) ?? (p.timestamp ? Date.parse(p.timestamp) : null),
			session: num(p.session) ?? num(p.session_pct),
			weekly: num(p.weekly) ?? num(p.weekly_pct),
			...(typeof p.model === 'string' ? { model: p.model } : {}),
			...(num(p.creditsBalance) !== null ? { creditsBalance: p.creditsBalance } : {}),
			...(num(p.creditsSpent) !== null ? { creditsSpent: p.creditsSpent } : {})
		})).filter((p) => num(p.t) > 0 && (p.session !== null || p.weekly !== null));
		return base.normalizeHistory ? base.normalizeHistory(points) : points;
	}
	function mergeHistory(existing, imported) {
		// Union by full point identity, not timestamp alone: two tabs /
		// two accounts can record different points in the same ms, and
		// keying by t silently dropped one. Both sides normalized so
		// imported junk cannot bypass clamping/field allowlists.
		const norm = base.normalizeHistory ? base.normalizeHistory : (x) => (Array.isArray(x) ? x : []);
		const byKey = new Map();
		for (const p of [...norm(existing), ...norm(imported)]) {
			if (!p || !(num(p.t) > 0)) continue;
			const key = [p.t, p.accountId || '', p.session, p.weekly, p.conversationId || ''].join('|');
			byKey.set(key, p);
		}
		const merged = [...byKey.values()].sort((a, b) => a.t - b.t);
		return base.compactHistory ? base.compactHistory(merged) : merged.slice(-2000);
	}
	const moneyFormatters = new Map();
	function formatMoney(amount, currency = 'USD') {
		if (num(amount) === null) return '';
		try {
			let fmt = moneyFormatters.get(currency);
			if (!fmt) {
				if (moneyFormatters.size >= 16) moneyFormatters.clear();
				fmt = new Intl.NumberFormat('en', { style: 'currency', currency });
				moneyFormatters.set(currency, fmt);
			}
			return fmt.format(amount);
		} catch { return `${currency} ${amount.toFixed(2)}`; }
	}

	Object.assign(base, {
		parseUsageBuckets, parseOrganizations, pollIntervalMs, shouldPoll, backoffDelayMs,
		shouldClearOnAccountChange, CALIBRATION, modelFamily, calibrateTokens, measuredInputTokens,
		contextComposition, turnsToFull, detectCompaction, inferContextTier,
		PRICING, PRICING_VERSION, apiEquivalentCost, cacheEconomics,
		sessionForecast, activityWeights, weeklyForecast, wasteMath, planFit,
		sessionJumps, messagesLeftV2, creditsBurn, drainAnomaly, advisorTips,
		usageHeatmap, detectResets, parseHistoryImport, mergeHistory, formatMoney
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
