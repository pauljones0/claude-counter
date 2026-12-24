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
	base.core.assertDeps('analytics.js', ['normalizeSettings']);
	const { num, clamp100, quantile } = base.core;
	const median = base.medianOf;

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
			window_hours: num(w.window_hours) > 0 ? Math.min(w.window_hours, 24 * 31) : (/five|5h|session/i.test(key) ? 5 : 168)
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
		// raw.organization's name is ignored: it is often an email address.
		return Object.keys(out).length ? out : null;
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
	// Published first-party API rates, USD per million tokens, checked
	// against platform.claude.com/docs/en/about-claude/pricing. Labelled
	// API-equivalent, never "what you're billed" on a subscription.
	// Per family, newest first: a model uses the first row whose `from`
	// version it reaches; no version in the name means the newest row.
	// cacheRead is a multiple of the input rate.
	const PRICING_VERSION = '2026-12-24';
	const CACHE_WRITE_5M = 1.25;
	const PRICING = Object.freeze({
		opus: [
			{ from: 5.05, input: 4, output: 20, cacheRead: 0.05 },
			{ from: 4.05, input: 5, output: 25, cacheRead: 0.1 },
			{ from: 0, input: 15, output: 75, cacheRead: 0.1 }
		],
		sonnet: [
			{ from: 5.05, input: 2, output: 10, cacheRead: 0.05 },
			{ from: 5, input: 2, output: 10, cacheRead: 0.1 },
			{ from: 0, input: 3, output: 15, cacheRead: 0.1 }
		],
		haiku: [
			// The only current model priced by prompt length.
			{ from: 5.05, input: 0.1, output: 0.5, cacheRead: 0.1, long: { over: 100000, input: 0.5, output: 2.5 } },
			{ from: 4, input: 1, output: 5, cacheRead: 0.1 },
			{ from: 0, input: 0.8, output: 4, cacheRead: 0.1 }
		],
		fable: [
			{ from: 5.02, input: 8, output: 40, cacheRead: 0.025 },
			{ from: 5.01, input: 10, output: 50, cacheRead: 0.025 },
			{ from: 0, input: 10, output: 50, cacheRead: 0.1 }
		]
	});
	/** "claude-opus-4-5-20251101" / "Opus 4.5" -> 4.05; null if unversioned. */
	function modelVersion(model) {
		const digits = String(model || '').replace(/\[.*?\]/g, '').replace(/\d{6,}/g, '').match(/\d+/g);
		return digits ? Number(digits[0]) + (Number(digits[1]) || 0) / 100 : null;
	}
	/** Rates for a model at a prompt size. Unknown family: Sonnet, flagged. */
	function pricingFor(model, promptTokens = 0) {
		const family = modelFamily(model);
		const known = !!PRICING[family];
		const rows = PRICING[known ? family : 'sonnet'];
		const version = known ? modelVersion(model) : null;
		const row = version === null ? rows[0] : rows.find((r) => version >= r.from);
		const long = !!row.long && promptTokens > row.long.over;
		const { input, output } = long ? row.long : row;
		return { input, output, cacheRead: input * row.cacheRead, cacheWrite: input * CACHE_WRITE_5M, long, known };
	}
	function apiEquivalentCost({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, model = null } = {}) {
		inputTokens = Math.max(0, num(inputTokens) || 0);
		outputTokens = Math.max(0, num(outputTokens) || 0);
		cacheReadTokens = Math.max(0, num(cacheReadTokens) || 0);
		cacheWriteTokens = Math.max(0, num(cacheWriteTokens) || 0);
		const p = pricingFor(model, inputTokens + cacheReadTokens + cacheWriteTokens);
		const usd = (inputTokens * p.input + cacheWriteTokens * p.cacheWrite + cacheReadTokens * p.cacheRead +
			outputTokens * p.output) / 1e6;
		return {
			usd, pricingVersion: PRICING_VERSION, longContextTier: p.long, modelKnown: p.known,
			label: `≈$${usd.toFixed(2)} API-equivalent (not billed${p.known ? '' : '; model unknown, Sonnet rates'})`
		};
	}
	/**
	 * Cold-return penalty: resuming after cache expiry rewrites context
	 * at the 5-minute write rate instead of the model's cache-read rate.
	 * TTL is an estimate on claude.ai.
	 */
	function cacheEconomics({ contextTokens, model = null, cachedUntilMs = null, nowMs = Date.now(), warnThresholdUsd = 0.05 } = {}) {
		if (!(num(contextTokens) > 0)) return null;
		const p = pricingFor(model, contextTokens);
		const warmUsd = (contextTokens * p.cacheRead) / 1e6;
		const coldUsd = (contextTokens * p.cacheWrite) / 1e6;
		const penaltyUsd = coldUsd - warmUsd;
		const msLeft = cachedUntilMs ? cachedUntilMs - nowMs : null;
		return {
			warmUsd, coldUsd, penaltyUsd, msLeft, modelKnown: p.known,
			hitRateNote: 'scenario math; claude.ai does not expose cache token classes',
			warn: penaltyUsd >= warnThresholdUsd && msLeft !== null && msLeft > 0 && msLeft <= 60000,
			expired: msLeft !== null && msLeft <= 0,
			label: `cold return ≈$${penaltyUsd.toFixed(2)} more (API-equivalent${p.known ? '' : '; model unknown, Sonnet rates'})`
		};
	}

	// ---------- 5. Split forecasting ----------
	function historyPoints(history, key) {
		return (base.normalizeHistory ? base.normalizeHistory(history) : history || [])
			.filter((pt) => pt[key] !== null && pt[key] !== undefined);
	}
	/**
	 * Recency-weighted burn rate: decayed total burn over decayed total
	 * time, so a 1-minute gap cannot outvote an idle hour the way an
	 * average of per-gap slopes lets it. Segments are aged at
	 * their midpoint; those across a reset are dropped. Returns null under two segments.
	 * rateVar / burstVar: variance of the rate itself, and of burn per
	 * hour around it (messages arrive in lumps).
	 */
	function decayedRate(points, nowMs, halfLifeH) {
		const segs = [];
		for (let i = 1; i < points.length; i++) {
			const dt = (points[i].t - points[i - 1].t) / 3600000;
			const d = points[i].v - points[i - 1].v;
			if (dt <= 0 || d < 0) continue;
			segs.push({ dt, d, w: 2 ** (-Math.max(0, (nowMs - points[i].t) / 3600000 + dt / 2) / halfLifeH) });
		}
		const time = segs.reduce((a, s) => a + s.w * s.dt, 0);
		if (segs.length < 2 || !(time > 0)) return null;
		const perHour = segs.reduce((a, s) => a + s.w * s.d, 0) / time;
		const small = segs.length / (segs.length - 1);
		const sq = (s) => (s.d - perHour * s.dt) ** 2;
		return {
			perHour, segments: segs.length, hours: segs.reduce((a, s) => a + s.dt, 0),
			rateVar: small * segs.reduce((a, s) => a + s.w * s.w * sq(s), 0) / (time * time),
			burstVar: small * segs.reduce((a, s) => a + s.w * sq(s), 0) / time
		};
	}
	const SESSION_MIN_OBSERVED_H = 1 / 6;
	const Z80 = 1.2816; // two-sided 80% normal quantile
	/**
	 * Session: decayed burn rate within the current window, including
	 * idle time since the last snapshot. Refuses (nulls) under two
	 * intervals or 10 observed minutes. `range` is a nominal 80% band
	 * from the observed burstiness; scripts/calibrate.mjs measures its
	 * real coverage. Early in the window the point and ETA use a damped
	 * rate and the high end the undamped one, so the band is lopsided.
	 */
	function sessionForecast(history, usage, nowMs = Date.now()) {
		const pct = num(usage?.five_hour?.utilization);
		if (pct === null) return null;
		const windowH = num(usage.five_hour.window_hours) > 0 ? usage.five_hour.window_hours : 5;
		const resetMs = base.parseResetMs?.(usage.five_hour.resets_at) || null;
		const refuse = { pct, slopePerHour: null, projectedFinishPct: null, etaToLimitMs: pct >= 100 ? nowMs : null, confidence: 'low' };
		if (resetMs && resetMs <= nowMs) return { ...refuse, etaToLimitMs: null }; // snapshot of an ended window
		const startMs = (resetMs ?? nowMs) - (resetMs ? windowH * 3600000 : 5 * 3600000);
		const pts = historyPoints(history, 'session').filter((p) => p.t >= startMs && p.t <= nowMs)
			.map((p) => ({ t: p.t, v: p.session }));
		if (pts.length && pts[pts.length - 1].t < nowMs) pts.push({ t: nowMs, v: pct });
		const rate = decayedRate(pts, nowMs, 2);
		if (!rate || rate.hours < SESSION_MIN_OBSERVED_H) return refuse;
		const remainingH = resetMs ? (resetMs - nowMs) / 3600000 : null;
		// The first hour over-represents the burst that opened the window.
		const damping = remainingH === null ? 1 : Math.min(1, Math.max(0, windowH - remainingH));
		const slope = rate.perHour * damping;
		const projected = remainingH === null ? null : Math.min(999, pct + slope * remainingH);
		const eta = pct >= 100 ? nowMs : slope > 0 ? nowMs + ((100 - pct) / slope) * 3600000 : null;
		// Floors: neither a steady nor a flat past promises the same
		// future, so allow for at least one typical message of variance.
		const costs = sessionJumps(history).map((j) => j.jump);
		const unit = (costs.length >= 3 ? median(costs) : 1) ** 2;
		const half = remainingH === null ? null
			: Math.max(0.15 * rate.perHour * remainingH, Z80 * Math.sqrt(
				Math.max(rate.rateVar, unit / rate.hours ** 2) * remainingH ** 2
				+ Math.max(rate.burstVar, unit / rate.hours) * remainingH));
		return {
			pct, slopePerHour: slope, projectedFinishPct: projected, etaToLimitMs: eta,
			willHitLimit: !!(eta && resetMs && eta < resetMs),
			range: projected === null ? null : {
				low: Math.max(pct, Math.min(999, projected - half)),
				high: Math.min(999, pct + rate.perHour * remainingH + half)
			},
			confidence: rate.segments >= 6 ? 'medium' : 'low',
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
			byWeekday[date.getDay()] += d; total += d;
			// Old history is thinned to daily points; a day's burn does
			// not belong to the hour its last snapshot happened to land in.
			if (pts[i].t - pts[i - 1].t <= 6 * 3600000) byHour[date.getHours()] += d;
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
		if (!resetMs || resetMs <= nowMs) return { pct, status: 'unknown' };
		const totalMs = (num(usage.seven_day.window_hours) > 0 ? usage.seven_day.window_hours : 168) * 3600000, startMs = resetMs - totalMs;
		const elapsedMs = Math.max(0, Math.min(totalMs, nowMs - startMs));
		const remainingMs = Math.max(0, resetMs - nowMs);
		const expectedPct = (elapsedMs / totalMs) * 100;
		// Too early in the window to have a rate: report pace, not a guess.
		// Nor is there one at 0%: "0% by reset" would be a guess too.
		const enough = pct > 0 && elapsedMs >= totalMs * base.MIN_PROJECTION_FRACTION;
		const straightEta = enough && pct < 100 ? startMs + elapsedMs * (100 / pct) : pct >= 100 ? nowMs : null;
		const weights = activityWeights(history);
		const useActivity = !!(enough && weights && weights.spanDays >= 21);
		let etaMs = straightEta, projectedFinishPct = enough ? pct * (totalMs / elapsedMs) : null;
		// Pausing from now until X skips the burn due before X; the excess
		// over 100% is what must be skipped, on whichever shape is used.
		let resumeAtMs = null;
		if (straightEta && straightEta < resetMs) {
			resumeAtMs = nowMs + (projectedFinishPct - 100) * elapsedMs / pct;
		}
		if (enough) projectedFinishPct = Math.min(999, projectedFinishPct);
		if (useActivity && pct < 100) {
			// Burn follows the learned weekday/hour shape. The base rate is
			// burn per *weighted* hour elapsed, so a busy week so far does
			// not count its own busyness twice. Walks to the reset, noting
			// where 100% is crossed.
			const weightAt = (t) => {
				const d = new Date(t);
				return Math.max(0.05, (weights.weekday[d.getDay()] + weights.hour[d.getHours()]) / 2);
			};
			const walk = (from, to, visit) => {
				for (let t = from; t < to; t += 3600000) {
					const hours = Math.min(3600000, to - t) / 3600000;
					visit(weightAt(t) * hours, t, hours);
				}
			};
			let weighted = 0;
			walk(startMs, nowMs, (w) => { weighted += w; });
			const perWeightedHour = pct / weighted;
			/** Burn from now to the reset; when it first adds up to `target`. */
			const burnAhead = (target) => {
				let sum = 0, at = null;
				walk(nowMs, resetMs, (w, t, hours) => {
					const next = sum + perWeightedHour * w;
					if (at === null && next >= target) at = t + ((target - sum) / (next - sum)) * hours * 3600000;
					sum = next;
				});
				return { sum, at };
			};
			const ahead = burnAhead(100 - pct);
			etaMs = ahead.at;
			resumeAtMs = etaMs === null ? null : burnAhead(pct + ahead.sum - 100).at;
			projectedFinishPct = Math.min(999, pct + ahead.sum);
		}
		const requiredPerDay = remainingMs > 0 ? (100 - pct) / Math.max(1, remainingMs / 86400000) : null;
		// Nominal 80% band, as a share of the burn still to come (spent
		// quota is certain): daily burn varies, over the days left and in
		// the days the rate was read from. 0.9 is fitted to the simulated
		// weeks in scripts/calibrate.mjs, not to real accounts.
		const band = 0.9 * Math.sqrt(86400000 / remainingMs + 86400000 / Math.max(1, elapsedMs));
		return {
			pct, expectedPct, deltaPct: pct - expectedPct, projectedFinishPct,
			etaToLimitMs: etaMs, willHitLimit: !!(etaMs && etaMs < resetMs),
			method: useActivity ? 'activity-shaped' : 'straight-line',
			requiredPerDay, resumeAtMs,
			range: projectedFinishPct === null ? null : {
				low: pct + (projectedFinishPct - pct) * Math.max(0, 1 - band),
				high: Math.min(999, pct + (projectedFinishPct - pct) * (1 + band))
			},
			status: pct - expectedPct > 2 ? 'over' : pct - expectedPct < -2 ? 'under' : 'on'
		};
	}

	// ---------- 6. Waste / plan fit ----------
	function wasteMath(usage, settings, forecast = null) {
		const pct = num(usage?.seven_day?.utilization);
		if (pct === null) return null;
		// A forecast that declined to project leaves nothing to call waste.
		if (forecast && num(forecast.projectedFinishPct) === null) return null;
		// Nor does the first half of a week support a yearly figure.
		if (num(forecast?.expectedPct) !== null && forecast.expectedPct < 50) return null;
		const projected = num(forecast?.projectedFinishPct) ?? pct;
		const unused = (finish) => Math.max(0, 100 - finish);
		const unusedPct = unused(projected);
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings || {};
		const price = num(s.planPrice);
		return {
			projectedFinishPct: projected, unusedPct,
			unusedRange: forecast?.range ? { low: unused(forecast.range.high), high: unused(forecast.range.low) } : null,
			monthlyWaste: price ? price * (unusedPct / 100) : null,
			yearlyWaste: price ? price * 12 * (unusedPct / 100) : null,
			currency: s.planCurrency || 'USD',
			underUseAlert: unusedPct >= 40
		};
	}
	function planFit(history) {
		const pts = historyPoints(history, 'weekly');
		// Advice about a weekly plan needs at least one full week.
		if (pts.length < 10 || pts[pts.length - 1].t - pts[0].t < 7 * 86400000) return null;
		const maxWeekly = Math.max(...pts.map((p) => p.weekly));
		// Separate arrivals at the cap, not snapshots taken while capped.
		const hits = pts.filter((p, i) => p.weekly >= 99 && !(i > 0 && pts[i - 1].weekly >= 99)).length;
		if (maxWeekly < 50) return { advice: 'downgrade-candidate', maxWeekly };
		if (hits >= 2) return { advice: 'upgrade-or-credits', maxWeekly };
		return { advice: 'fits', maxWeekly };
	}

	// ---------- 7. Messages-left v2 ----------
	/**
	 * Rises between snapshots, as message costs. Only the week before the
	 * newest point: older history is thinned to hourly, which merges
	 * messages. When enough points are stamped as one send from this
	 * browser, only those count: other rises may hold several messages.
	 */
	function costJumps(history, key, model = null) {
		const pts = historyPoints(history, key);
		const since = pts.length ? pts[pts.length - 1].t - 7 * 86400000 : 0;
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][key] - pts[i - 1][key];
			if (jump > (key === 'weekly' ? 0.01 : 0.05) && jump < 50 && pts[i].t >= since && pts[i].t - pts[i - 1].t < 6 * 3600000
				&& (!model || !pts[i].model || modelFamily(pts[i].model) === modelFamily(model))) {
				jumps.push({ jump, model: pts[i].model || null, contextTokens: pts[i].contextTokens || null, sent: pts[i].weightedTokens > 0 });
			}
		}
		const sent = jumps.filter((j) => j.sent);
		return sent.length >= 5 ? sent : jumps;
	}
	function sessionJumps(history, model = null) { return costJumps(history, 'session', model); }
	/**
	 * How many more messages fit in `remaining`, from 3+ past costs. The
	 * point divides by the mean: costs are right-skewed, so the median
	 * overstates the count. Nominal 80% range: cost noise over that many
	 * messages plus how loosely n samples pin the mean (wider for small
	 * n), and never under 15%. Assumes future costs resemble past ones.
	 */
	function countLeft(remaining, costs) {
		const n = costs.length;
		const mean = costs.reduce((a, c) => a + c, 0) / n;
		const mid = remaining / mean;
		const cv2 = costs.reduce((a, c) => a + (c - mean) ** 2, 0) / (n - 1) / mean ** 2;
		const half = Math.max(0.15 * mid, Z80 * (1 + 0.95 / (n - 1)) * Math.sqrt(cv2 * (mid + mid * mid / n)));
		return { mid, low: Math.max(0, Math.floor(mid - half)), high: Math.floor(mid + half) };
	}
	function messagesLeftV2(history, usage, { model = null, contextTokens = null } = {}) {
		// No-5h plans: weekly jumps, not session jumps at weekly scale.
		const useWeekly = num(usage?.five_hour?.utilization) === null;
		const pct = useWeekly ? num(usage?.seven_day?.utilization) : num(usage?.five_hour?.utilization);
		if (pct === null) return null;
		if (pct >= 100) return { fresh: 0, thisChat: 0, range: { low: 0, high: 0 } };
		const jumps = costJumps(history, useWeekly ? 'weekly' : 'session', model);
		if (jumps.length < 3) return null;
		const values = jumps.map((j) => j.jump);
		const { mid, low, high } = countLeft(100 - pct, values);
		const fresh = Math.floor(mid);
		// This-chat messages scale with context size vs typical jump context.
		let thisChat = fresh;
		const contexts = jumps.map((j) => j.contextTokens).filter((c) => num(c) > 0);
		if (num(contextTokens) > 0 && contexts.length >= 3) {
			const typical = median(contexts);
			thisChat = Math.floor(mid / Math.max(0.5, Math.min(4, contextTokens / Math.max(1000, typical))));
		} else if (num(contextTokens) > 100000) {
			thisChat = Math.floor(fresh / 2); // large-context heuristic, labelled estimate
		}
		return { fresh, thisChat, range: { low, high }, medianJump: median(values), samples: jumps.length };
	}

	// ---------- 8. Credits burn-down ----------
	function creditsBurn(history, credits, nowMs = Date.now()) {
		if (!credits) return null;
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => num(p.creditsBalance) !== null || num(p.creditsSpent) !== null);
		// Prefer the spend counter; fall back to balance drawdown. Resets
		// and top-ups show as negative burn and are dropped.
		const series = (key, sign) => pts.filter((p) => num(p[key]) !== null).map((p) => ({ t: p.t, v: sign * p[key] }));
		// Every gap counts, short busy ones too, but under a day of
		// watching is not a daily rate.
		const rateOf = (points) => {
			const r = decayedRate(points, nowMs, 72);
			return r && r.hours >= 24 ? r : null;
		};
		const rate = rateOf(series('creditsSpent', 1)) || rateOf(series('creditsBalance', -1));
		const perDay = rate ? rate.perHour * 24 : null;
		const balance = num(credits.balance);
		const daysLeft = perDay > 0 && balance !== null ? balance / perDay : null;
		const monthEnd = new Date(nowMs); monthEnd.setMonth(monthEnd.getMonth() + 1, 1); monthEnd.setHours(0, 0, 0, 0);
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
		// Last hour against the burn per hour of earlier *active* hours:
		// idle time would make any busy hour look like a drain. After a
		// reset the new level is itself burn, so a reset hides nothing.
		const since = nowMs - 3600000;
		let recentDelta = 0, burned = 0, activeH = 0, rises = 0;
		for (let i = 1; i < pts.length; i++) {
			const from = pts[i - 1].t, to = pts[i].t, dtH = (to - from) / 3600000;
			if (dtH <= 0 || dtH >= 6 || to > nowMs) continue;
			const d = pts[i].session - pts[i - 1].session;
			const burn = d < 0 ? pts[i].session : d;
			if (to > since) recentDelta += burn * Math.min(1, (to - since) / (to - from));
			else if (burn > 0) { burned += burn; activeH += Math.min(1, dtH); rises++; }
		}
		if (rises < 3) return null;
		const baseline = burned / Math.max(1, activeH);
		const ratio = recentDelta / baseline; // last hour vs a typical active hour
		return {
			recentDelta, baselinePerHour: baseline, ratio,
			alert: recentDelta >= 10 && ratio >= 3
		};
	}

	// ---------- 10. Advisor tips, non-double-counted ----------
	function advisorTips({ composition = null, cache = null, usage = null, messages = null } = {}) {
		const tips = [];
		// Savings are rules of thumb, not measurements, and are labelled so.
		let remainingFraction = 1; // each applies to what previous tips leave
		const add = (id, text, savingPct, vars) => { // vars: the numbers, for translations
			const effective = Math.max(0, Math.min(90, savingPct)) * remainingFraction;
			remainingFraction *= 1 - Math.max(0, Math.min(90, savingPct)) / 100;
			tips.push({ id, text, savingPct: Math.round(effective * 10) / 10, vars });
		};
		if (composition && composition.pct >= 80) {
			add('fresh-chat', `This chat is ${Math.round(composition.pct)}% of context — a fresh chat for the next task avoids re-reading it.`, 30, { pct: composition.pct });
		} else if (composition && composition.pct >= 50) {
			add('compact', `Context ${Math.round(composition.pct)}% full — compacting/summarizing soon is cheaper than late.`, 15, { pct: composition.pct });
		}
		if (cache && cache.penaltyUsd >= 0.05 && !cache.expired) {
			add('cache', `Send before cache expiry or this chat costs ${cache.label}.`, 10, { usd: cache.penaltyUsd });
		}
		if (messages && messages.fresh > 0 && messages.thisChat < messages.fresh * 0.6) {
			add('smaller-model', `~${messages.thisChat} messages left in this chat vs ~${messages.fresh} fresh — smaller model or fresh chat stretches it.`, 20, { here: messages.thisChat, fresh: messages.fresh });
		}
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		if (binding && binding.pct >= 90 && binding.pct < 100) {
			add('pace', `${binding.label || binding.key} at ${Math.round(binding.pct)}% — short messages / smaller model until reset.`, 10, binding);
		}
		return tips.sort((a, b) => b.savingPct - a.savingPct);
	}

	// ---------- 11. Heatmap, reset detection, history import ----------
	function usageHeatmap(history) {
		const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
		const pts = historyPoints(history, 'weekly');
		for (let i = 1; i < pts.length; i++) {
			const d = pts[i].weekly - pts[i - 1].weekly;
			// Over a long gap the burn's hour is unknown (see activityWeights).
			if (d <= 0 || d > 50 || pts[i].t - pts[i - 1].t > 6 * 3600000) continue;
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
			// normalizeHistory below type-checks and drops absent fields.
			model: p.model,
			effort: p.effort,
			cacheWarm: p.cacheWarm ?? p.cache_warm,
			contextTokens: p.contextTokens ?? p.context_tokens,
			weightedTokens: p.weightedTokens ?? p.weighted_tokens,
			creditsBalance: p.creditsBalance ?? p.credits_balance,
			creditsSpent: p.creditsSpent ?? p.credits_spent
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
	function formatMoney(amount, currency = 'USD', locale = 'en') {
		if (num(amount) === null) return '';
		const key = `${locale}|${currency}`;
		try {
			let fmt = moneyFormatters.get(key);
			if (!fmt) {
				if (moneyFormatters.size >= 16) moneyFormatters.clear();
				fmt = new Intl.NumberFormat(locale, { style: 'currency', currency });
				moneyFormatters.set(key, fmt);
			}
			return fmt.format(amount);
		} catch { return `${currency} ${amount.toFixed(2)}`; }
	}

	Object.assign(base, {
		parseUsageBuckets, pollIntervalMs, shouldPoll, backoffDelayMs,
		shouldClearOnAccountChange, CALIBRATION, modelFamily, calibrateTokens, measuredInputTokens,
		contextComposition, turnsToFull, detectCompaction, inferContextTier,
		PRICING, PRICING_VERSION, pricingFor, apiEquivalentCost, cacheEconomics,
		sessionForecast, activityWeights, weeklyForecast, wasteMath, planFit,
		sessionJumps, countLeft, messagesLeftV2, creditsBurn, drainAnomaly, advisorTips,
		usageHeatmap, detectResets, parseHistoryImport, mergeHistory, formatMoney
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
