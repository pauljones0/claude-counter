/**
 * @file reliability.js — Pure helpers: stale/error snapshot contract,
 * retry backoff with jitter, free-plan / limit-refused defensive
 * parsing, Pacific peak-hours model, working-hours pace, local
 * queue-at-reset reminder state, and postMessage boundary validation.
 *
 * No DOM, no extension APIs, no network. Loaded after advanced.js;
 * merges into globalThis.ClaudeCounter.shared. Everything modelled
 * here is labelled heuristic/estimated at the call site; absent
 * payload fields stay absent (hidden, never shown as zero).
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	base.core.assertDeps('reliability.js', ['normalizeSettings', 'parseResetMs', 'formatDurationMs']);
	const { num } = base.core;

	/**
	 * @typedef {Object} UsageWindow
	 * @property {number} utilization - 0-100 percent used.
	 * @property {string|null} resets_at - ISO timestamp or null.
	 * @property {number} [window_hours]
	 * @typedef {Object} UsageSnapshot
	 * @property {UsageWindow|null} five_hour
	 * @property {UsageWindow|null} seven_day
	 * @property {Array<Object>} [buckets]
	 * @property {string} [plan]
	 * @typedef {Object} StoredSnapshot
	 * @property {UsageSnapshot|null} usage
	 * @property {string} state - 'ok' | 'no-limits' | 'limit-refused' | 'error'
	 * @property {number} updatedAt - epoch ms of last good fetch.
	 * @property {number} fetchedAt - epoch ms of last fetch attempt that produced this.
	 * @property {string} source - 'usage' | 'sse' | 'profile' | 'cache'
	 * @property {string|null} orgId
	 */

	// ---------- Stale / error contract ----------
	/** Build a stored snapshot with provenance. */
	function makeSnapshot({ usage = null, state = 'ok', source = 'usage', orgId = null, nowMs = Date.now() } = {}) {
		return { usage, state, updatedAt: nowMs, fetchedAt: nowMs, source, orgId: typeof orgId === 'string' ? orgId.slice(0, 128) : null };
	}

	function hasUsableUsage(usage) {
		if (!usage || typeof usage !== 'object') return false;
		if (num(usage.five_hour?.utilization) !== null) return true;
		if (num(usage.seven_day?.utilization) !== null) return true;
		return Array.isArray(usage.buckets) && usage.buckets.some((b) => num(b?.pct) !== null);
	}

	function isAllZeroUsage(usage) {
		if (!hasUsableUsage(usage)) return false;
		const pcts = [num(usage.five_hour?.utilization), num(usage.seven_day?.utilization),
			...(Array.isArray(usage.buckets) ? usage.buckets.map((b) => num(b?.pct)) : [])]
			.filter((p) => p !== null);
		return pcts.length > 0 && pcts.every((p) => p === 0);
	}

	/**
	 * Could every window that had usage have reset by now? Judged per
	 * window: a 5h reset must not wait for the weekly one, and windows
	 * already at zero have nothing to reset. Without a reset time, a
	 * reading older than the window's own length is evidence enough.
	 */
	function usedWindowsHaveReset(prev, nowMs) {
		const { usage } = prev;
		const windows = [
			{ pct: usage.five_hour?.utilization, w: usage.five_hour, hours: 5 },
			{ pct: usage.seven_day?.utilization, w: usage.seven_day, hours: 168 },
			...(Array.isArray(usage.buckets) ? usage.buckets : []).map((b) => ({ pct: b?.pct, w: b, hours: 168 }))
		].filter(({ pct }) => num(pct) > 0);
		return windows.every(({ w, hours }) => {
			const resetMs = base.parseResetMs(w.resets_at);
			if (resetMs) return nowMs >= resetMs;
			const lengthMs = (num(w.window_hours) > 0 ? w.window_hours : hours) * 3600000;
			return num(prev.updatedAt) !== null && nowMs - prev.updatedAt >= lengthMs;
		});
	}

	/**
	 * Merge a freshly fetched snapshot over the stored one. A failed,
	 * empty, or implausible all-zero refresh never overwrites a good
	 * reading: the previous usage is kept and only fetchedAt advances,
	 * so the UI can show "stale". Gaps stay gaps — no synthetic points
	 * are invented. A genuine reset is accepted: zero after the used
	 * windows' reset times, or (an early reset) zero that the caller
	 * saw confirmed by a later reading.
	 * @param {StoredSnapshot|null} prev
	 * @param {StoredSnapshot|null} next
	 * @returns {StoredSnapshot|null}
	 */
	function mergeSnapshot(prev, next, nowMs = Date.now(), { zeroConfirmed = false } = {}) {
		if (!next) return prev || null;
		if (!prev || !hasUsableUsage(prev.usage)) return next;
		if (next.orgId && prev.orgId && next.orgId !== prev.orgId) return next;
		const nextGood = hasUsableUsage(next.usage) && next.state === 'ok';
		if (!nextGood) {
			// Free-plan / no-limits is a real state, not a failure: accept
			// it only when it is explicit, keep the old numbers otherwise.
			if (next.state === 'no-limits') return next;
			return { ...prev, fetchedAt: next.fetchedAt || nowMs };
		}
		if (!zeroConfirmed && isAllZeroUsage(next.usage) && !isAllZeroUsage(prev.usage)
			&& !usedWindowsHaveReset(prev, nowMs)) {
			return { ...prev, fetchedAt: next.fetchedAt || nowMs };
		}
		return next;
	}

	/** Staleness description for UI: {stale, ageMs, label} or null. */
	function snapshotStaleInfo(snapshot, nowMs = Date.now()) {
		if (!snapshot || !num(snapshot.updatedAt)) return null;
		const ageMs = Math.max(0, nowMs - snapshot.updatedAt);
		const stale = base.isStale ? base.isStale(snapshot.updatedAt, nowMs) : ageMs > 20 * 60000;
		return {
			stale, ageMs,
			source: snapshot.source || null, orgId: snapshot.orgId || null,
			label: stale
				? `stale · updated ${base.formatAge ? base.formatAge(snapshot.updatedAt, nowMs) : ''}${snapshot.source ? ` via ${snapshot.source}` : ''}`
				: `updated ${base.formatAge ? base.formatAge(snapshot.updatedAt, nowMs) : 'recently'}`
		};
	}

	// ---------- Retry backoff (429 / 5xx, jittered) ----------
	function isRetryableStatus(status) {
		return status === 429 || status === 408 || (typeof status === 'number' && status >= 500 && status < 600);
	}
	/**
	 * Exponential backoff with full jitter: base 30s doubling to a
	 * 30min cap, actual delay uniform in [base/2, base]. `rand` is
	 * injectable for tests. Retry-After (seconds) wins when larger.
	 */
	function retryDelayMs(failures, { status = null, retryAfterSec = null, rand = Math.random } = {}) {
		if (!failures || failures < 1) return 0;
		if (status !== null && !isRetryableStatus(status)) return 0;
		const cap = Math.min(30 * 60000, 30000 * 2 ** (failures - 1));
		let delay = cap / 2 + rand() * (cap / 2);
		if (num(retryAfterSec) > 0) delay = Math.max(delay, Math.min(retryAfterSec * 1000, 60 * 60000));
		return Math.round(delay);
	}

	// ---------- Free-plan / limit-refused defensive parsing ----------
	/**
	 * Recognize a limit-refused error body in the shapes Claude has
	 * used defensively (we only parse what a payload carries; absent
	 * fields stay absent). Returns {refused, resetsAtMs, message} .
	 */
	function parseLimitRefused(body, status = null) {
		const none = { refused: false, resetsAtMs: null, message: null };
		if (!body || typeof body !== 'object') {
			return status === 429 ? { refused: true, resetsAtMs: null, message: null } : none;
		}
		const err = (body.error && typeof body.error === 'object') ? body.error : body;
		const rawType = err.type ?? err.code ?? body.type;
		const type = typeof rawType === 'string' ? rawType.toLowerCase() : '';
		const message = typeof err.message === 'string' ? err.message.slice(0, 300)
			: typeof body.message === 'string' ? body.message.slice(0, 300) : null;
		const looksRefused = /rate_?limit|limit_?refused|usage_?limit|too_many|quota/.test(type)
			|| (message !== null && /limit (reached|exceeded)|out of (messages|usage)|try again (at|after|in)/i.test(message))
			|| status === 429
			|| !!base.parseResetMs(err.resets_at); // only limits carry a reset time
		if (!looksRefused) return none;
		const resetRaw = err.resets_at ?? err.reset_at ?? err.retry_at ?? body.resets_at ?? body.reset_at;
		let resetsAtMs = base.parseResetMs(resetRaw);
		if (!resetsAtMs && num(err.retry_after) > 0) resetsAtMs = Date.now() + err.retry_after * 1000;
		if (!resetsAtMs && message) {
			const m = message.match(/try again in (\d+)\s*(minute|hour)s?/i);
			if (m) resetsAtMs = Date.now() + parseInt(m[1], 10) * (m[2].toLowerCase().startsWith('hour') ? 3600000 : 60000);
		}
		// Derived times get the same sanity horizon as parsed ones.
		if (resetsAtMs) resetsAtMs = base.parseResetMs(resetsAtMs);
		return { refused: true, resetsAtMs, message };
	}

	/**
	 * Extract a message_limit payload from a stream frame, tolerating
	 * compressed/abbreviated frames: {type:'message_limit',
	 * message_limit:{...}}, {t:'ml', ml:{...}}, {type:'limit',
	 * limit:{...}}, or a bare windows/limits object. Returns the raw
	 * limit object for parseMessageLimit, or null.
	 */
	function extractStreamLimit(frame) {
		if (!frame || typeof frame !== 'object') return null;
		const candidates = [frame.message_limit, frame.ml, frame.limit, frame.usage_limit];
		for (const c of candidates) {
			if (c && typeof c === 'object' && (c.windows || c.limits || c.five_hour || c.seven_day)) return c;
		}
		if ((frame.windows && typeof frame.windows === 'object') || Array.isArray(frame.limits)) return frame;
		// Compressed single-letter window keys: {w:{'5h':{u:0.5,r:...}}}
		const w = frame.w || frame.windows;
		if (w && typeof w === 'object' && (w['5h'] || w['7d'])) {
			const expand = (x) => (x && typeof x === 'object'
				? { utilization: num(x.utilization) ?? num(x.u) ?? num(x.pct), resets_at: x.resets_at ?? x.r ?? x.reset_at ?? null }
				: null);
			return { windows: { '5h': expand(w['5h']), '7d': expand(w['7d']) } };
		}
		return null;
	}

	/**
	 * Stored-reading floor: within the same window (same resets_at,
	 * reset not yet passed) a free-plan reading that drops is treated
	 * as a partial/empty payload, not a refund — keep the higher
	 * stored value until reset. Only applied when `apply` is true
	 * (free/no-5h plans); paid plans keep exact official numbers.
	 */
	function applyUsageFloor(prevUsage, nextUsage, { apply = false, nowMs = Date.now() } = {}) {
		if (!apply || !prevUsage || !nextUsage) return nextUsage;
		const out = { ...nextUsage };
		for (const key of ['five_hour', 'seven_day']) {
			const prev = prevUsage[key];
			const next = nextUsage[key];
			if (num(prev?.utilization) === null || num(next?.utilization) === null) continue;
			const prevReset = base.parseResetMs(prev.resets_at);
			const nextReset = base.parseResetMs(next.resets_at);
			const sameWindow = prevReset && nextReset && Math.abs(prevReset - nextReset) < 60000;
			if (sameWindow && nowMs < prevReset && next.utilization < prev.utilization) {
				out[key] = { ...next, utilization: prev.utilization, floored: true };
			}
		}
		return out;
	}

	// ---------- Pacific peak-hours model ----------
	const PEAK_TZ = 'America/Los_Angeles';
	const zonedFormatters = new Map();
	/** Wall-clock parts in a timezone via Intl (no tz database of our own). */
	function zonedParts(nowMs, timeZone) {
		try {
			let fmt = zonedFormatters.get(timeZone);
			if (!fmt) {
				if (zonedFormatters.size >= 8) zonedFormatters.clear();
				fmt = new Intl.DateTimeFormat('en-US', {
					timeZone, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
				});
				zonedFormatters.set(timeZone, fmt);
			}
			const parts = fmt.formatToParts(new Date(nowMs));
			const get = (t) => parts.find((p) => p.type === t)?.value;
			const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
			return { weekday, hour: parseInt(get('hour'), 10) % 24, minute: parseInt(get('minute'), 10) };
		} catch {
			return null;
		}
	}

	/** Busy hours really in force. Pacific defaults to 5-11; local mode
	 * uses the configured hours as-is. Explicit non-default hours
	 * override either zone. */
	function peakWindow(settings = {}) {
		const s = base.normalizeSettings(settings);
		const pacific = s.peakMode !== 'local';
		return {
			start: pacific && s.peakStartHour === 9 ? 5 : (num(s.peakStartHour) ?? 5),
			end: pacific && s.peakEndHour === 17 ? 11 : (num(s.peakEndHour) ?? 11)
		};
	}

	/**
	 * Peak model: weekday 05:00-11:00 America/Los_Angeles by default
	 * (settings peakMode 'pacific' | 'local' | 'off'; peakStartHour /
	 * peakEndHour override the window in the chosen zone; multiplier
	 * is a user heuristic, NOT an Anthropic-published rule — labelled
	 * as such everywhere it renders). Hidden (null) for plans with no
	 * 5h window / Ultra, where peak weighting does not apply.
	 * Returns {isPeak, warnBeforePeak, multiplier, changesInMs,
	 * deferAdvice, label, zone} or null.
	 */
	function pacificPeakInfo(nowMs = Date.now(), settings = {}, usage = null) {
		const s = base.normalizeSettings(settings);
		if (s.showPeak === false || s.peakMode === 'off') return null;
		if (usage && base.isNoFiveHourPlan && base.isNoFiveHourPlan(usage)) return null;
		if (usage && typeof usage.plan === 'string' && /ultra/i.test(usage.plan)) return null;
		const pacific = s.peakMode !== 'local';
		const { start, end } = peakWindow(s);
		const multiplier = num(s.peakMultiplier) ?? 1.25;
		let weekday, hourFloat;
		if (pacific) {
			const zp = zonedParts(nowMs, PEAK_TZ);
			if (!zp) return null;
			weekday = zp.weekday;
			hourFloat = zp.hour + zp.minute / 60;
		} else {
			const d = new Date(nowMs);
			weekday = d.getDay();
			hourFloat = d.getHours() + d.getMinutes() / 60;
		}
		const isWeekday = weekday >= 1 && weekday <= 5;
		const isPeak = isWeekday && hourFloat >= start && hourFloat < end;
		const warnBeforePeak = isWeekday && !isPeak && hourFloat < start && (start - hourFloat) <= 1;
		const changesInMs = isPeak ? Math.round((end - hourFloat) * 3600000)
			: warnBeforePeak ? Math.round((start - hourFloat) * 3600000) : null;
		const zoneLabel = pacific ? 'Pacific' : 'local';
		const fmtH = (h) => { const mins = Math.round(h * 60) % (24 * 60); return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`; };
		return {
			isPeak, warnBeforePeak,
			multiplier: isPeak ? multiplier : 1, peakMultiplier: multiplier,
			startHour: start, endHour: end, zone: pacific ? PEAK_TZ : 'local',
			changesInMs,
			deferAdvice: isPeak
				? `peak window (heuristic) ends in ~${base.formatDurationMs(changesInMs)} — deferring heavy work may stretch quota`
				: warnBeforePeak
					? `peak window (heuristic) starts in ~${base.formatDurationMs(changesInMs)} ${zoneLabel} — front-load heavy work`
					: null,
			label: isPeak
				? `peak hours ${fmtH(start)}–${fmtH(end)} ${zoneLabel} (heuristic ×${multiplier}, not an official rule)`
				: warnBeforePeak
					? `peak starts ${fmtH(start)} ${zoneLabel} (heuristic)`
					: `off-peak (heuristic, ${fmtH(start)}–${fmtH(end)} ${zoneLabel} weekdays)`
		};
	}

	// ---------- Working-hours pace ----------
	/**
	 * Pace measured in working time only: weekends excluded unless
	 * settings.workWeekends, hours outside [workStartHour,
	 * workEndHour) local excluded. Returns time ahead/behind in
	 * working ms plus the catch-up multiplier (burn rate needed from
	 * now to finish exactly at cap, relative to even working pace;
	 * >1 means you must burn faster than even to use it all, <1
	 * means slow down). Null when the window has no working time.
	 */
	function workingPace(w, nowMs = Date.now(), settings = {}) {
		const s = base.normalizeSettings(settings);
		const pct = num(w?.utilization);
		const resetMs = base.parseResetMs(w?.resets_at);
		if (pct === null || !resetMs) return null;
		const totalMs = Math.min(num(w.window_hours) > 0 ? w.window_hours : 168, 24 * 31) * 3600000;
		const startMs = resetMs - totalMs;
		const workStart = num(s.workStartHour) ?? 9;
		const workEnd = num(s.workEndHour) ?? 17;
		if (workEnd <= workStart) return null;
		// Integrate working ms in [from,to] in 15-min steps (max 672
		// steps for a 7d window — cheap, no tz math beyond local).
		const workingMsBetween = (from, to) => {
			if (to <= from) return 0;
			const step = 15 * 60000;
			let sum = 0;
			for (let t = from; t < to; t += step) {
				const mid = new Date(Math.min(t + step / 2, to));
				const day = mid.getDay();
				if (!s.workWeekends && (day === 0 || day === 6)) continue;
				const h = mid.getHours() + mid.getMinutes() / 60;
				if (h >= workStart && h < workEnd) sum += Math.min(step, to - t);
			}
			return sum;
		};
		const totalWorkingMs = workingMsBetween(startMs, resetMs);
		if (totalWorkingMs <= 0) return null;
		const elapsedWorkingMs = workingMsBetween(startMs, Math.min(nowMs, resetMs));
		const remainingWorkingMs = Math.max(0, totalWorkingMs - elapsedWorkingMs);
		const expectedPct = (elapsedWorkingMs / totalWorkingMs) * 100;
		const deltaPct = pct - expectedPct;
		const timeAheadMs = (deltaPct / 100) * totalWorkingMs; // + = ahead of pace (burned early)
		const remainingPct = Math.max(0, 100 - pct);
		const evenRatePerWorkingHour = 100 / (totalWorkingMs / 3600000);
		const requiredRate = remainingWorkingMs > 0 ? remainingPct / (remainingWorkingMs / 3600000) : null;
		const catchUpMultiplier = requiredRate !== null && evenRatePerWorkingHour > 0
			? requiredRate / evenRatePerWorkingHour : null;
		const fmt = base.formatDurationMs(Math.abs(timeAheadMs));
		return {
			pct, expectedPct, deltaPct, timeAheadMs,
			totalWorkingMs, elapsedWorkingMs, remainingWorkingMs,
			catchUpMultiplier,
			status: deltaPct > 2 ? 'over' : deltaPct < -2 ? 'under' : 'on',
			label: Math.abs(deltaPct) <= 2
				? 'on working-hours pace'
				: `${fmt} ${deltaPct > 0 ? 'ahead of' : 'behind'} working-hours pace${catchUpMultiplier !== null ? ` · burn ×${catchUpMultiplier.toFixed(2)} even pace to finish at cap` : ''}`
		};
	}

	// ---------- Queue-at-reset reminder (local only, no auto-send) ----------
	const REMINDER_LATE_MS = 24 * 3600000;

	/** Every window with a known percentage, main windows first. */
	function limitWindows(usage) {
		const resetOf = (w) => (base.parseResetMs(w?.resets_at));
		const out = [];
		for (const [key, name] of [['five_hour', 'session'], ['seven_day', 'weekly']]) {
			const pct = num(usage?.[key]?.utilization);
			if (pct !== null) out.push({ window: name, pct, resetMs: resetOf(usage[key]), main: true });
		}
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			const pct = num(b?.pct);
			if (pct === null) continue;
			const label = String(b.label || b.key || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
			if (label) out.push({ window: label, pct, resetMs: resetOf(b), main: false });
		}
		return out;
	}

	/** The reset that ends a full stop: with the session and the week
	 * both used up, only the later one lets work continue. */
	function blockingReset(windows, nowMs) {
		const blocked = windows.filter((w) => w.main && w.pct >= 100 && w.resetMs > nowMs);
		return blocked.length ? blocked.reduce((a, b) => (b.resetMs > a.resetMs ? b : a)) : null;
	}

	/**
	 * The reset worth waiting for: the last exhausted main window, or
	 * else the tightest limit (a model cap included). Null when that
	 * limit has no known future reset; naming another one would mislead.
	 * @returns {{resetMs: number, window: string}|null} window is
	 *   'session', 'weekly', or a model label.
	 */
	function reminderTarget(usage, nowMs = Date.now()) {
		const windows = limitWindows(usage);
		const target = blockingReset(windows, nowMs)
			|| windows.reduce((best, w) => (!best || w.pct > best.pct ? w : best), null);
		return target?.resetMs > nowMs ? { resetMs: target.resetMs, window: target.window } : null;
	}

	/**
	 * Pure state for the one-shot "remind me at the reset". `armed` is
	 * {resetMs, window, notifiedForMs}, persisted by the caller, which
	 * turns the setting off once the reminder has fired. An armed reset
	 * is kept even if another limit becomes tighter, and moves only
	 * when work would still be blocked at that time. A reset missed
	 * while nothing was running is announced late, up to a day.
	 */
	function queueReminderState(usage, settings = {}, armed = null, nowMs = Date.now(), orgId = null) {
		const s = base.normalizeSettings(settings);
		if (!s.queueReminder) return { nextResetMs: null, shouldNotify: false, armed: null };
		const windows = limitWindows(usage);
		// A reminder armed for another account says nothing about this
		// one. Arms carry their org; untagged ones predate the tag.
		const foreign = !!(armed?.orgId && orgId && armed.orgId !== orgId);
		const prev = !foreign && armed && num(armed.resetMs) ? armed : null;
		const owner = orgId || prev?.orgId;
		const tag = owner ? { orgId: owner } : {};
		const wait = (target, notifiedForMs = null) => ({
			nextResetMs: target?.resetMs ?? null, shouldNotify: false,
			armed: target ? { resetMs: target.resetMs, window: target.window ?? null, notifiedForMs, ...tag } : null
		});
		const pending = prev && prev.notifiedForMs !== prev.resetMs;
		if (pending) {
			const blocking = blockingReset(windows, nowMs);
			if (blocking && blocking.resetMs > prev.resetMs + 60000) return wait(blocking);
			if (nowMs >= prev.resetMs && nowMs <= prev.resetMs + REMINDER_LATE_MS) {
				return { nextResetMs: null, shouldNotify: true, armed: { ...prev, notifiedForMs: prev.resetMs, ...tag } };
			}
			// Reported reset times wobble slightly; same window, same reset.
			if (nowMs < prev.resetMs && (!windows.length
				|| windows.some((w) => w.resetMs && Math.abs(w.resetMs - prev.resetMs) < 60000))) return wait(prev);
		}
		const target = reminderTarget(usage, nowMs);
		return target ? wait(target, prev?.notifiedForMs ?? null)
			: { nextResetMs: null, shouldNotify: false, armed: foreign ? null : prev };
	}

	// ---------- Tick scheduling (event-driven timers) ----------
	/**
	 * Delay until the next UI tick: align to the next second boundary
	 * while a per-second countdown is live (cache timer, reset <60s),
	 * otherwise wake at the next minute boundary (pace/markers are
	 * minute-granular) — and never tick while hidden (caller pauses
	 * and re-arms on visibilitychange), except once at an armed
	 * reminder's reset. Returns ms or null = pause.
	 */
	function nextTickDelayMs({ nowMs = Date.now(), hidden = false, cacheUntilMs = null, resetMsList = [], reminderMs = null } = {}) {
		// setTimeout overflows past 2^31 ms and would fire at once.
		if (hidden) return reminderMs > nowMs ? Math.min(reminderMs - nowMs + 1000, 2 ** 31 - 1) : null;
		const perSecond = (cacheUntilMs && cacheUntilMs > nowMs)
			|| resetMsList.some((ms) => ms && ms > nowMs && ms - nowMs < 60000);
		const period = perSecond ? 1000 : 60000;
		return period - (nowMs % period);
	}

	// ---------- postMessage boundary validation ----------
	/**
	 * @typedef {Object} BridgeRequest
	 * @property {'ClaudeCounter'} cc
	 * @property {'cc:request'} type
	 * @property {string} requestId
	 * @property {'usage'|'conversation'|'ping'} kind
	 * @property {Object} payload
	 * @typedef {Object} BridgeMessage
	 * @property {'ClaudeCounter'} cc
	 * @property {string} type
	 * @property {Object} [payload]
	 */
	const BRIDGE_KINDS = Object.freeze(['usage', 'conversation', 'ping']);
	const BRIDGE_EVENT_TYPES = Object.freeze([
		'cc:response', 'cc:generation_start', 'cc:conversation',
		'cc:message_limit', 'cc:measured_usage', 'cc:limit_refused'
	]);
	const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
	// No String() coercion: ['a'] would pass, {toString: 1} would throw.
	const isId = (v) => typeof v === 'string' && ID_RE.test(v);

	/** Validate an inbound bridge request (page side). */
	function validateBridgeRequest(data) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'not an object' };
		if (data.cc !== 'ClaudeCounter' || data.type !== 'cc:request') return { ok: false, error: 'bad marker/type' };
		if (typeof data.requestId !== 'string' || data.requestId.length > 128) return { ok: false, error: 'bad requestId' };
		if (!BRIDGE_KINDS.includes(data.kind)) return { ok: false, error: 'bad kind' };
		const payload = data.payload;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, error: 'bad payload' };
		if (data.kind === 'usage' && !isId(payload.orgId)) return { ok: false, error: 'bad orgId' };
		if (data.kind === 'conversation'
			&& (!isId(payload.orgId) || !isId(payload.conversationId))) {
			return { ok: false, error: 'bad orgId/conversationId' };
		}
		return { ok: true, requestId: data.requestId, kind: data.kind, payload };
	}

	/** Iterative node/depth/text budget for untrusted payloads. Chats
	 * get the same 16 MiB the bridge reads (bridge.js), others 1 MiB. */
	function withinBudget(root, isChat = false) {
		const maxNodes = isChat ? 1000000 : 200000;
		const maxDepth = 64;
		let nodes = 0;
		let charsLeft = isChat ? 16777216 : 1048576;
		const stack = [[root, 0]];
		while (stack.length) {
			const [value, depth] = stack.pop();
			if (++nodes > maxNodes || depth > maxDepth) return false;
			if (value && typeof value === 'object') {
				for (const child of Object.values(value)) stack.push([child, depth + 1]);
			} else if (typeof value === 'string' && (charsLeft -= value.length) < 0) {
				return false;
			}
		}
		return true;
	}

	/** Validate an inbound bridge event/response (content-script side).
	 * Page-world events cannot be authenticated, so each type gets a
	 * strict shape + size check and consumers treat them as untrusted
	 * (parsers clamp; snapshot merge rejects implausible readings).
	 * requestKind: what a response answers, known only to the client. */
	function validateBridgeEvent(data, requestKind = null) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'not an object' };
		if (data.cc !== 'ClaudeCounter') return { ok: false, error: 'bad marker' };
		if (!BRIDGE_EVENT_TYPES.includes(data.type)) return { ok: false, error: 'bad type' };
		if (data.type === 'cc:response') {
			if (typeof data.requestId !== 'string' || data.requestId.length > 128) return { ok: false, error: 'bad requestId' };
			if (typeof data.ok !== 'boolean') return { ok: false, error: 'bad ok flag' };
			if (!withinBudget(data.payload ?? null, requestKind === 'conversation')) return { ok: false, error: 'response over budget' };
			return { ok: true, type: data.type, payload: data.payload ?? null };
		}
		const payload = data.payload;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return { ok: false, error: 'bad payload' };
		}
		if (!withinBudget(payload, data.type === 'cc:conversation')) return { ok: false, error: 'payload over budget' };
		if (data.type === 'cc:conversation') {
			if (!isId(payload.orgId) || !isId(payload.conversationId)) {
				return { ok: false, error: 'bad conversation ids' };
			}
			if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
				return { ok: false, error: 'bad conversation data' };
			}
		}
		// Named by the bridge from the request URL; null when unknown.
		if ((data.type === 'cc:message_limit' || data.type === 'cc:limit_refused')
			&& (payload.orgId ?? null) !== null && !isId(payload.orgId)) {
			return { ok: false, error: 'bad event orgId' };
		}
		if (data.type === 'cc:generation_start' && Object.keys(payload).length) {
			return { ok: false, error: 'unexpected generation_start fields' };
		}
		if (data.type === 'cc:limit_refused') {
			const { error, status } = payload;
			// Reset times are only read from the error, range-checked.
			if (Object.keys(payload).some((k) => !['error', 'status', 'orgId'].includes(k))) {
				return { ok: false, error: 'unexpected refusal fields' };
			}
			const errorOk = typeof error === 'string' ? error.length <= 2000
				: !!error && typeof error === 'object' && !Array.isArray(error);
			if (!errorOk) return { ok: false, error: 'bad refusal error' };
			if ((status ?? null) !== null && !(Number.isInteger(status) && status >= 100 && status <= 599)) {
				return { ok: false, error: 'bad refusal status' };
			}
		}
		if (data.type === 'cc:message_limit') {
			const keys = Object.keys(payload);
			if (keys.length > 64) return { ok: false, error: 'limit payload too wide' };
			const shaped = payload.windows || payload.limits || payload.five_hour || payload.seven_day
				|| payload.ml || payload.limit;
			if (!shaped || typeof shaped !== 'object') return { ok: false, error: 'unshaped limit payload' };
		}
		if (data.type === 'cc:measured_usage') {
			if ([payload.orgId, payload.conversationId].some((v) => (v ?? null) !== null && !isId(v))) {
				return { ok: false, error: 'bad measured ids' };
			}
			const tokens = payload.input_tokens;
			if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0 || tokens > 10000000) {
				return { ok: false, error: 'bad measured tokens' };
			}
		}
		return { ok: true, type: data.type, payload };
	}

	Object.assign(base, {
		makeSnapshot, mergeSnapshot, snapshotStaleInfo, hasUsableUsage, isAllZeroUsage,
		isRetryableStatus, retryDelayMs,
		parseLimitRefused, extractStreamLimit, applyUsageFloor,
		pacificPeakInfo, peakWindow, workingPace, reminderTarget, queueReminderState, nextTickDelayMs,
		validateBridgeRequest, validateBridgeEvent, BRIDGE_KINDS, BRIDGE_EVENT_TYPES,
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
