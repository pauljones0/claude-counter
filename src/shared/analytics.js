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
		const usage = [obj, obj.usage, obj.token_usage].find((u) => num(u?.input_tokens) !== null);
		if (!usage) return null;
		const total = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]
			.reduce((sum, v) => sum + Math.max(0, num(v) ?? 0), 0);
		return total > 0 ? total : null;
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
			{ from: 3.05, input: 0.8, output: 4, cacheRead: 0.1 },
			{ from: 0, input: 0.25, output: 1.25, cacheRead: 0.12 }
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
	const Z80 = 1.2816; // two-sided 80% normal quantile

	// ---------- 7. Messages-left v2 ----------
	/**
	 * Rises between snapshots, as message costs. Only the week before the
	 * newest point: older history is thinned to hourly, which merges
	 * messages. When enough points are stamped as one send from this
	 * browser, only those count: other rises may hold several messages.
	 * A stamped send that moved nothing counts as 0. claude.ai may report
	 * whole percents, and keeping only the sends that ticked over would
	 * overstate the mean cost.
	 */
	function costJumps(history, key, model = null) {
		const pts = historyPoints(history, key);
		const since = pts.length ? pts[pts.length - 1].t - 7 * 86400000 : 0;
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][key] - pts[i - 1][key];
			const sent = pts[i].weightedTokens > 0;
			if ((sent ? jump >= 0 : jump > (key === 'weekly' ? 0.01 : 0.05)) && jump < 50 && pts[i].t >= since && pts[i].t - pts[i - 1].t < 6 * 3600000
				&& (!model || !pts[i].model || modelFamily(pts[i].model) === modelFamily(model))) {
				jumps.push({ jump, model: pts[i].model || null, contextTokens: pts[i].contextTokens || null, cacheWarm: pts[i].cacheWarm, sent });
			}
		}
		const sent = jumps.filter((j) => j.sent);
		return sent.length >= 5 ? sent : jumps;
	}
	function sessionJumps(history, model = null) { return costJumps(history, 'session', model); }
	const MIN_VISIBLE_RISES = 3;
	/** Enough sends that visibly moved the reading to have a mean cost. */
	function hasCost(costs) { return costs.filter((c) => c > 0).length >= MIN_VISIBLE_RISES; }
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
	/** Weekly points burned per session point over the last week, or null.
	 * A ratio of sums, so weekly readings rounded to whole percents,
	 * which often do not move for one message, still average out. */
	function weeklyPerSession(history) {
		const pts = historyPoints(history, 'session').filter((pt) => num(pt.weekly) !== null);
		const since = pts.length ? pts[pts.length - 1].t - 7 * 86400000 : 0;
		let session = 0, weekly = 0;
		for (let i = 1; i < pts.length; i++) {
			const dSession = pts[i].session - pts[i - 1].session, dWeekly = pts[i].weekly - pts[i - 1].weekly;
			if (pts[i].t < since || pts[i].t - pts[i - 1].t >= 6 * 3600000
				|| dSession < 0 || dSession >= 50 || dWeekly < 0 || dWeekly >= 50) continue;
			session += dSession;
			weekly += dWeekly;
		}
		return session > 0 && weekly > 0 ? weekly / session : null;
	}
	/**
	 * Messages left before the first of the session and weekly limits
	 * runs out; `window` names it. `fresh`/`range` are for a chat of your
	 * usual size, `thisChat`/`chatRange` for one holding contextTokens.
	 * Null when a needed window has ended or there is too little history.
	 */
	function messagesLeftV2(history, usage, { model = null, contextTokens = null, nowMs = Date.now() } = {}) {
		const live = base.liveUsage(usage, nowMs);
		const session = num(live?.five_hour?.utilization), weekly = num(live?.seven_day?.utilization);
		const spent = weekly >= 100 ? 'weekly' : session >= 100 ? 'session' : null;
		if (spent) return { window: spent, fresh: 0, thisChat: 0, range: { low: 0, high: 0 }, chatRange: { low: 0, high: 0 } };
		if (live?.five_hour?.ended || (session === null && weekly === null)) return null;
		// No-5h plans: weekly jumps, not session jumps at weekly scale.
		let window = session === null ? 'weekly' : 'session';
		const jumps = costJumps(history, window, model);
		const values = jumps.map((j) => j.jump);
		// Sends that moved nothing count, but two visible rises are not a cost.
		if (jumps.length < 3 || !hasCost(values)) return null;
		let costs = values, remaining = 100 - (session ?? weekly);
		let left = countLeft(remaining, costs);
		const ratio = session !== null && weekly !== null ? weeklyPerSession(history) : null;
		// A nearly spent week whose cost per message is unknown: no promise.
		if (!ratio && session !== null && weekly !== null && weekly >= 90 && weekly > session) return null;
		if (ratio) {
			const weeklyCosts = values.map((v) => v * ratio);
			const weeklyLeft = countLeft(100 - weekly, weeklyCosts);
			if (weeklyLeft.mid < left.mid) {
				window = 'weekly';
				costs = weeklyCosts;
				remaining = 100 - weekly;
				left = weeklyLeft;
			}
		}
		// This-chat messages scale with context size vs typical jump context.
		let factor = 1;
		const contexts = jumps.map((j) => j.contextTokens).filter((c) => num(c) > 0);
		if (num(contextTokens) > 0 && contexts.length >= 3) {
			factor = Math.max(0.5, Math.min(4, contextTokens / Math.max(1000, median(contexts))));
		} else if (num(contextTokens) > 100000) {
			factor = 2; // large-context heuristic, labelled estimate
		}
		const chat = factor === 1 ? left : countLeft(remaining, costs.map((c) => c * factor));
		return {
			window, fresh: Math.floor(left.mid + 1e-9), thisChat: Math.floor(chat.mid + 1e-9),
			range: { low: left.low, high: left.high }, chatRange: { low: chat.low, high: chat.high },
			medianJump: median(values), samples: jumps.length
		};
	}

	// ---------- History import / merge ----------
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
		historyPoints, Z80,
		parseUsageBuckets, pollIntervalMs, shouldPoll, backoffDelayMs,
		shouldClearOnAccountChange, CALIBRATION, modelFamily, calibrateTokens, measuredInputTokens,
		contextComposition, turnsToFull, detectCompaction, inferContextTier,
		PRICING, PRICING_VERSION, pricingFor, cacheEconomics,
		sessionJumps, hasCost, countLeft, messagesLeftV2, mergeHistory, formatMoney
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
