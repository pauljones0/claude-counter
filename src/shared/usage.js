/**
 * @file usage.js — Pure helpers shared by content script, popup, background.
 *
 * No DOM, no extension APIs, no network. Loaded as a plain script in the
 * extension (globalThis.ClaudeCounter.shared) and required by Node tests.
 */
(() => {
	'use strict';

	const STALE_AFTER_MS = 20 * 60 * 1000;
	const ALERT_THRESHOLDS = Object.freeze([80, 95]);

	const DEFAULT_SETTINGS = Object.freeze({
		showTokens: true,
		showCacheTimer: true,
		showUsageBars: true,
		showBadge: true,
		alerts: false,
		showPace: true,
		showExport: true,
		recordHistory: true,
		welcomeDismissed: false,
		showSponsored: true,
		sponsoredDismissed: false,
		showAdvisor: true,
		showHeatmap: true,
		resetAlerts: false,
		showPreSendForecast: true,
		showAttribution: true,
		weeklyDigest: false, // opt-in: a Monday notification nobody asked for is spam; explicit true is preserved
		keepAccountProfiles: true,
		usageDisplay: 'remaining', // remaining (% left leads) | used
		effortLevel: 'auto', // auto | low | medium | high | max
		peakStartHour: 9,
		peakEndHour: 17,
		peakMultiplier: 1.25,
		peakMode: 'pacific', // pacific (weekday 5-11 America/Los_Angeles) | local | off
		showPeak: true,
		workStartHour: 9,
		workEndHour: 17,
		workWeekends: false,
		queueReminder: false, // local notify-at-reset only, never auto-sends
		badgeMode: 'binding', // binding | session | weekly | rotating
		planPrice: null, // user-entered monthly price, for waste math only
		planCurrency: 'USD',
		alertThresholds: [80, 95],
		theme: 'auto', // auto (follow system) | light | dark — popup only
		language: 'auto' // auto | en | de | fr | es | pt | ja
	});

	/**
	 * Sponsored slot configuration. Disabled until a sponsor is signed,
	 * paid, and tested. Hardcoded on purpose: nothing is fetched remotely,
	 * no tracking pixel, no user data leaves the browser. When enabling,
	 * set enabled/text/url here and disclose it in the store listing,
	 * README, and changelog before shipping that build.
	 */
	const SPONSORED = Object.freeze({
		enabled: false,
		text: '',
		url: null
	});

	function normalizeSettings(raw) {
		const out = { ...DEFAULT_SETTINGS, alertThresholds: [...DEFAULT_SETTINGS.alertThresholds] };
		if (raw && typeof raw === 'object') {
			for (const key of Object.keys(DEFAULT_SETTINGS)) {
				if (typeof DEFAULT_SETTINGS[key] === 'boolean' && typeof raw[key] === 'boolean') out[key] = raw[key];
			}
			if (['binding', 'session', 'weekly', 'rotating'].includes(raw.badgeMode)) out.badgeMode = raw.badgeMode;
			if (['used', 'remaining'].includes(raw.usageDisplay)) out.usageDisplay = raw.usageDisplay;
			if (['auto', 'low', 'medium', 'high', 'max'].includes(raw.effortLevel)) out.effortLevel = raw.effortLevel;
			if (['pacific', 'local', 'off'].includes(raw.peakMode)) out.peakMode = raw.peakMode;
			if (['auto','en','de','fr','es','pt','ja'].includes(raw.language)) out.language = raw.language;
			if (['auto', 'light', 'dark'].includes(raw.theme)) out.theme = raw.theme;
			for (const k of ['peakStartHour', 'peakEndHour', 'workStartHour', 'workEndHour']) {
				if (typeof raw[k] === 'number' && raw[k] >= 0 && raw[k] <= 24) out[k] = raw[k];
			}
			if (typeof raw.peakMultiplier === 'number' && raw.peakMultiplier >= 1 && raw.peakMultiplier <= 3) out.peakMultiplier = raw.peakMultiplier;
			if (typeof raw.planPrice === 'number' && Number.isFinite(raw.planPrice) && raw.planPrice > 0) out.planPrice = raw.planPrice;
			if (typeof raw.planCurrency === 'string' && /^[A-Za-z]{3}$/.test(raw.planCurrency)) out.planCurrency = raw.planCurrency.toUpperCase();
			if (Array.isArray(raw.alertThresholds)) {
				const th = [...new Set(raw.alertThresholds.filter((n) => typeof n === 'number' && n > 0 && n <= 100))].sort((a, b) => a - b);
				if (th.length) out.alertThresholds = th;
			}
		}
		return out;
	}

	function windowPct(w) {
		return w && typeof w.utilization === 'number' && Number.isFinite(w.utilization)
			? Math.max(0, Math.min(100, w.utilization))
			: null;
	}

	/** The window closest to its cap: {key, pct, label?} or null.
	 * Considers per-model/extra buckets when present (usage.buckets). */
	function bindingUsage(usage) {
		let best = null;
		const consider = (key, pct, label) => {
			if (pct === null || pct === undefined) return;
			if (!best || pct > best.pct) best = { key, pct, label: label || key };
		};
		consider('five_hour', windowPct(usage?.five_hour), 'session');
		consider('seven_day', windowPct(usage?.seven_day), 'weekly');
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (b && typeof b.pct === 'number' && Number.isFinite(b.pct)) consider(b.key, Math.max(0, Math.min(100, b.pct)), b.label);
		}
		return best;
	}

	/**
	 * The per-model bucket that runs out before the session/weekly
	 * windows, or null. Null when a main window binds — its own bar
	 * already says so. Strictly greater: a bucket tied with a main
	 * window is not the binding constraint on its own. Returns the
	 * bucket with a sanitized label and its window word, so the
	 * popup can give it a bar + reset instead of a text-only line.
	 */
	function bindingBucket(usage) {
		const mains = [windowPct(usage?.five_hour), windowPct(usage?.seven_day)]
			.filter((p) => p !== null);
		if (!mains.length) return null;
		const mainMax = Math.max(...mains);
		let best = null;
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number' || !Number.isFinite(b.pct)) continue;
			const pct = Math.max(0, Math.min(100, b.pct));
			if (pct > mainMax && (!best || pct > best.pct)) best = { ...b, pct };
		}
		if (!best) return null;
		const label = String(best.label || best.key || 'Model')
			.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'Model';
		const sessionish = /five|5h|session/i.test(String(best.key || ''))
			|| (typeof best.window_hours === 'number' && best.window_hours > 0 && best.window_hours <= 6);
		return { ...best, label, window: sessionish ? 'session' : 'weekly' };
	}

	/** Text form of bindingBucket, for the copied summary. */
	function bindingCallout(usage) {
		const best = bindingBucket(usage);
		if (!best) return null;
		return `${best.label} ${best.window} runs out first, ${Math.round(100 - best.pct)}% left.`;
	}

	/**
	 * Severity state for a window: colour encodes state, not brand.
	 * ok <70% used and not over pace; watch >=70% or burning faster
	 * than the clock; risk >=90% (or >=80% and projected to hit the
	 * cap before reset); limit at 100%.
	 */
	function severityFor(pct, pace) {
		if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
		if (pct >= 100) return 'limit';
		if (pct >= 90 || (pct >= 80 && pace?.willHitLimit)) return 'risk';
		if (pct >= 70 || pace?.status === 'over' || pace?.willHitLimit) return 'watch';
		return 'ok';
	}

	/**
	 * Plain verdict + shape (never colour alone), quantified in time:
	 * "On track · 16m to spare" / "Burning too fast · runs out in ~40m".
	 * "Ahead" said neither good nor bad; these say both, with the number
	 * that matters (spare time, or time until the limit) up front.
	 */
	function paceVerdict(pace, nowMs = Date.now()) {
		if (!pace || pace.status === 'unknown' || pace.expectedPct === null || pace.expectedPct === undefined) return null;
		if (pace.pct >= 100) return { key: 'limit', label: 'Limit reached', shape: '▲' };
		if (pace.status === 'over') {
			const eta = pace.etaToLimitMs ? formatDurationMs(Math.max(0, pace.etaToLimitMs - nowMs)) : '';
			return { key: 'burning', label: eta ? `Burning too fast · runs out in ~${eta}` : 'Burning too fast', shape: '▲' };
		}
		if (pace.status === 'under') {
			const spare = formatDurationMs(Math.abs(pace.timeOverMs || 0));
			return { key: 'on-track', label: spare && spare !== '0s' ? `On track · ${spare} to spare` : 'On track', shape: '●' };
		}
		return { key: 'on-track', label: 'On track', shape: '●' };
	}

	/**
	 * Short verdict for the popup reset line, integrated there rather
	 * than as its own row: "On pace · Resets …" / "Burning too fast ·
	 * Resets …". Null when pace is unknown, so the line is reset only.
	 */
	function paceVerdictShort(pace) {
		if (!pace || pace.status === 'unknown' || pace.expectedPct === null || pace.expectedPct === undefined) return null;
		if (pace.pct >= 100) return 'Limit reached';
		return pace.status === 'over' ? 'Burning too fast' : 'On pace';
	}

	/** Toolbar badge text: % left ("27"), or "W5" when weekly binds.
	 * Follows usageDisplay so badge and popup lead with the same number. */
	function badgeText(usage, settings, nowMs = Date.now()) {
		const s = normalizeSettings(settings);
		if (!s.showBadge) return '';
		let binding = bindingUsage(usage);
		if (s.badgeMode === 'session' || s.badgeMode === 'weekly') {
			let key = s.badgeMode === 'session' ? 'five_hour' : 'seven_day';
			let pct = windowPct(usage?.[key]);
			if (pct === null) { key = key === 'five_hour' ? 'seven_day' : 'five_hour'; pct = windowPct(usage?.[key]); }
			binding = pct === null ? null : { key, pct };
		} else if (s.badgeMode === 'rotating') {
			const options = [
				{ key: 'five_hour', pct: windowPct(usage?.five_hour) },
				{ key: 'seven_day', pct: windowPct(usage?.seven_day) },
				...(Array.isArray(usage?.buckets) ? usage.buckets.filter((b) => b?.key).map((b) => ({ key: b.key, pct: b.pct, label: b.label })) : [])
			].filter((o) => typeof o.pct === 'number' && Number.isFinite(o.pct)).map((o) => ({ ...o, pct: Math.max(0, Math.min(100, o.pct)) }));
			if (!options.length) return '';
			binding = options[Math.floor(nowMs / 60000) % options.length];
		}
		if (!binding) return '';
		const shown = s.usageDisplay === 'used' ? binding.pct : Math.max(0, 100 - binding.pct);
		const rounded = Math.round(shown);
		if (binding.key === 'seven_day') return `W${rounded}`;
		if (binding.key === 'five_hour') return `${rounded}`;
		const initial = String(binding.label || String(binding.key).replace(/^(seven_day|five_hour)_/, '')).replace(/[^a-z]/gi, '').charAt(0).toUpperCase();
		return initial ? `${initial}${rounded}` : `${rounded}`;
	}

	/** Badge colour: the one accent, red only under 10% left. */
	function badgeColor(usage) {
		const binding = bindingUsage(usage);
		if (!binding) return '#6b7280';
		return 100 - binding.pct < 10 ? '#b3261e' : '#a34a2c';
	}

	function isStale(updatedAtMs, nowMs = Date.now()) {
		if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) return true;
		return nowMs - updatedAtMs > STALE_AFTER_MS;
	}

	function formatAge(updatedAtMs, nowMs = Date.now()) {
		if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) return 'never';
		const diffMs = Math.max(0, nowMs - updatedAtMs);
		const seconds = Math.floor(diffMs / 1000);
		if (seconds < 60) return 'just now';
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours}h ago`;
		return `${Math.floor(hours / 24)}d ago`;
	}

	/**
	 * Sponsored line shows only when a sponsor is configured, the user has
	 * not turned it off or dismissed it, and a limit is actually reached.
	 */
	function shouldShowSponsored(usage, settings, sponsored = SPONSORED) {
		if (!sponsored?.enabled || !sponsored.text) return false;
		const s = normalizeSettings(settings);
		if (!s.showSponsored || s.sponsoredDismissed) return false;
		const binding = bindingUsage(usage);
		return !!binding && binding.pct >= 100;
	}

	/** Thresholds crossed moving prev -> next, per window. */
	function crossedThresholds(prevUsage, nextUsage, thresholds = ALERT_THRESHOLDS) {
		const crossed = [];
		const pctOf = (usage, key) => {
			if (key === 'five_hour' || key === 'seven_day') return windowPct(usage?.[key]);
			const b = (Array.isArray(usage?.buckets) ? usage.buckets : []).find((x) => x?.key === key);
			return b && typeof b.pct === 'number' && Number.isFinite(b.pct) ? b.pct : null;
		};
		const keys = ['five_hour', 'seven_day',
			...(Array.isArray(nextUsage?.buckets) ? nextUsage.buckets.filter((b) => b?.key).map((b) => b.key) : [])];
		for (const key of keys) {
			const prev = pctOf(prevUsage, key);
			const next = pctOf(nextUsage, key);
			if (next === null) continue;
			for (const threshold of thresholds) {
				if (next >= threshold && prev !== null && prev < threshold) { // no prev = first sighting, don't spam
					crossed.push({ key, threshold, pct: next });
				}
			}
		}
		return crossed;
	}

	const HISTORY_MAX_POINTS = 2000;
	const HISTORY_MAX_AGE_MS = 90 * 24 * 3600 * 1000;
	const HISTORY_MIN_INTERVAL_MS = 5 * 60 * 1000;
	const HISTORY_BYTE_CAP = 200 * 1024; // ~200KB stored-history budget

	/** "1d 5h", "3h 20m", "45m", "30s" for a signed/unsigned duration. */
	function formatDurationMs(ms) {
		if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
		const sign = ms < 0 ? '-' : '';
		let seconds = Math.round(Math.abs(ms) / 1000);
		if (seconds < 60) return `${sign}${seconds}s`;
		let minutes = Math.round(seconds / 60);
		if (minutes < 60) return `${sign}${minutes}m`;
		const hours = Math.floor(minutes / 60);
		minutes %= 60;
		if (hours < 24) return minutes ? `${sign}${hours}h ${minutes}m` : `${sign}${hours}h`;
		const days = Math.floor(hours / 24);
		const remHours = hours % 24;
		return remHours ? `${sign}${days}d ${remHours}h` : `${sign}${days}d`;
	}

	/** Precise relative duration: "1h 04m", "3d 02h", "45m", "30s". */
	function formatDurationPrecise(ms) {
		if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
		const totalMinutes = Math.round(Math.abs(ms) / 60000);
		if (totalMinutes < 1) return `${Math.round(Math.abs(ms) / 1000)}s`;
		if (totalMinutes < 60) return `${totalMinutes}m`;
		const pad = (n) => String(n).padStart(2, '0');
		const hours = Math.floor(totalMinutes / 60);
		if (hours < 24) return `${hours}h ${pad(totalMinutes % 60)}m`;
		return `${Math.floor(hours / 24)}d ${pad(hours % 24)}h`;
	}

	/**
	 * Reset, relative first, clock always: "Resets in 1h 04m
	 * (2:33 AM)" within a day, "Resets Sun in 3d (3:29 AM)" beyond
	 * it — the weekly reset needs its time of day too, not just
	 * the weekday. Accepts a window object or a reset timestamp (ms).
	 */
	function resetLabel(windowOrMs, nowMs = Date.now()) {
		const ms = typeof windowOrMs === 'number' ? windowOrMs : parseResetMs(windowOrMs?.resets_at);
		if (!ms) return '';
		if (ms <= nowMs) return 'Reset due · refresh';
		const d = new Date(ms);
		const now = new Date(nowMs);
		const diffMs = ms - nowMs;
		const hour12 = d.getHours() % 12 || 12;
		const time = `${hour12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
		if (diffMs >= 86400000) {
			return `Resets ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} in ${Math.floor(diffMs / 86400000)}d (${time})`;
		}
		const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
		const tomorrow = Math.round((startOf(d) - startOf(now)) / 86400000) === 1;
		return `Resets in ${formatDurationPrecise(diffMs)} (${tomorrow ? 'tomorrow ' : ''}${time})`;
	}

	const MAX_DATE_MS = 8.64e15; // largest representable Date
	function parseResetMs(value) {
		let ms = null;
		if (typeof value === 'number' && Number.isFinite(value)) {
			// Seconds vs milliseconds vs microseconds, by magnitude.
			if (value > 1e15) ms = value / 1000;
			else if (value > 1e12) ms = value;
			else ms = value * 1000;
		} else if (typeof value === 'string') {
			ms = Date.parse(value);
		}
		// Finite-but-huge values used to throw RangeError in
		// toISOString() downstream; reject anything unrepresentable
		// or absurdly far out (reset horizons are days, not millennia).
		if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) return null;
		if (ms > Date.now() + 366 * 86400000) return null;
		return ms;
	}

	function normalizeWindow(w, hours, scale) {
		if (!w || typeof w !== 'object') return null;
		const raw = typeof w.utilization === 'number' ? w.utilization
			: typeof w.pct === 'number' ? w.pct
			: typeof w.percent === 'number' ? w.percent : null;
		if (raw === null || !Number.isFinite(raw)) return null;
		const utilization = Math.max(0, Math.min(100, raw * scale));
		const resetMs = parseResetMs(w.resets_at ?? w.reset_at ?? w.resetsAt);
		return {
			utilization,
			resets_at: resetMs ? new Date(resetMs).toISOString() : null,
			window_hours: typeof w.window_hours === 'number' && Number.isFinite(w.window_hours) && w.window_hours > 0 ? Math.min(w.window_hours, 24 * 31) : hours
		};
	}

	/**
	 * Parse the /usage endpoint shape. Percentages are 0-100 there.
	 * Free plans / no-limit accounts return null windows: that is a
	 * valid state, reported via classifyUsage, not an error or zeros.
	 */
	function parseUsageEndpoint(raw) {
		if (!raw || typeof raw !== 'object') return null;
		// Modern limits[] array wins when present; legacy fields are the
		// fallback (and fill any window limits[] omitted).
		const shared = globalThis.ClaudeCounter?.shared;
		const fromLimits = shared?.parseLimitsArray?.(raw, 1) || null;
		const five = fromLimits?.five_hour || normalizeWindow(raw.five_hour ?? raw['5h'] ?? raw.session, 5, 1);
		const seven = fromLimits?.seven_day || normalizeWindow(raw.seven_day ?? raw['7d'] ?? raw.weekly, 24 * 7, 1);
		const extraEarly = shared?.parseUsageBuckets?.(raw, 1);
		if (!five && !seven && !(fromLimits?.buckets?.length) && !(extraEarly?.buckets?.length)) return null;
		const out = { five_hour: five, seven_day: seven };
		if (fromLimits) {
			out.limits = fromLimits.limits;
			if (fromLimits.buckets) out.buckets = fromLimits.buckets;
			out.hasFiveHour = !!five;
		}
		const extra = extraEarly;
		if (extra) {
			const mergedBuckets = [...(out.buckets || [])];
			for (const b of extra.buckets || []) {
				if (!mergedBuckets.some((x) => x.key === b.key)) mergedBuckets.push(b);
			}
			Object.assign(out, extra);
			if (mergedBuckets.length) out.buckets = mergedBuckets;
			if (fromLimits) out.limits = fromLimits.limits;
		}
		const spend = shared?.parseSpendBuckets?.(raw);
		if (spend) Object.assign(out, spend);
		return out;
	}

	/** Parse SSE message_limit. Utilization there is a 0-1 fraction. */
	function parseMessageLimit(raw) {
		if (!raw || typeof raw !== 'object') return null;
		const shared = globalThis.ClaudeCounter?.shared;
		// SSE limits[] utilization is a 0-1 fraction, like windows.
		const fromLimits = shared?.parseLimitsArray?.(raw, 100) || null;
		const windows = raw.windows;
		const five = fromLimits?.five_hour || (windows && typeof windows === 'object'
			? normalizeWindow(windows['5h'] ?? windows.five_hour ?? windows.session, 5, 100) : null);
		const seven = fromLimits?.seven_day || (windows && typeof windows === 'object'
			? normalizeWindow(windows['7d'] ?? windows.seven_day ?? windows.weekly, 24 * 7, 100) : null);
		const extraEarly = shared?.parseUsageBuckets?.(raw, 100);
		if (!five && !seven && !(fromLimits?.buckets?.length) && !(extraEarly?.buckets?.length)) return null;
		const out = { five_hour: five, seven_day: seven };
		if (fromLimits) {
			out.limits = fromLimits.limits;
			if (fromLimits.buckets) out.buckets = fromLimits.buckets;
			out.hasFiveHour = !!five;
		}
		const extra = shared?.parseUsageBuckets?.(raw, 100) ||
			(windows ? shared?.parseUsageBuckets?.(windows, 100) : null);
		if (extra) {
			const mergedBuckets = [...(out.buckets || [])];
			for (const b of extra.buckets || []) {
				if (!mergedBuckets.some((x) => x.key === b.key)) mergedBuckets.push(b);
			}
			Object.assign(out, extra);
			if (mergedBuckets.length) out.buckets = mergedBuckets;
			if (fromLimits) out.limits = fromLimits.limits;
		}
		const spend = shared?.parseSpendBuckets?.(raw);
		if (spend) Object.assign(out, spend);
		return out;
	}

	/** 'ok' | 'no-limits' (free plan shape) | 'unknown' (no usable payload). */
	function classifyUsage(raw, parsed) {
		if (parsed && (parsed.five_hour || parsed.seven_day || parsed.buckets?.length)) return 'ok';
		if (raw && typeof raw === 'object' && ('five_hour' in raw || 'seven_day' in raw || 'windows' in raw || 'limits' in raw)) {
			return 'no-limits';
		}
		return 'unknown';
	}

	/**
	 * Pace forecast for one window: are you burning faster than the
	 * clock? expectedPct is where even usage would be by now;
	 * timeOverMs expresses the gap as time ("1d 5h over pace" on the
	 * weekly window). projectedPct extrapolates the average burn rate
	 * to reset; etaToLimitMs is when 100% arrives at that rate.
	 */
	function paceForWindow(w, nowMs = Date.now()) {
		const pct = windowPct(w);
		if (pct === null) return null;
		const resetMs = parseResetMs(w.resets_at);
		const totalMs = (typeof w.window_hours === 'number' && w.window_hours > 0 ? w.window_hours : 5) * 3600 * 1000;
		if (!resetMs) return { pct, expectedPct: null, deltaPct: null, status: 'unknown' };
		const startMs = resetMs - totalMs;
		const elapsedMs = Math.max(0, Math.min(totalMs, nowMs - startMs));
		const remainingMs = Math.max(0, resetMs - nowMs);
		const expectedPct = totalMs > 0 ? (elapsedMs / totalMs) * 100 : null;
		const deltaPct = expectedPct === null ? null : pct - expectedPct;
		const ratePerHour = elapsedMs > 60 * 1000 ? pct / (elapsedMs / 3600000) : null;
		const projectedPct = ratePerHour === null ? null
			: Math.min(999, pct + ratePerHour * (remainingMs / 3600000));
		const etaToLimitMs = pct >= 100 ? nowMs
			: ratePerHour && ratePerHour > 0 ? nowMs + ((100 - pct) / ratePerHour) * 3600000
			: null;
		return {
			pct,
			resetMs,
			elapsedMs,
			remainingMs,
			expectedPct,
			deltaPct,
			timeOverMs: deltaPct === null ? null : (deltaPct / 100) * totalMs,
			ratePerHour,
			projectedPct,
			etaToLimitMs,
			willHitLimit: etaToLimitMs !== null && etaToLimitMs < resetMs,
			status: deltaPct === null ? 'unknown'
				: deltaPct > 2 ? 'over' : deltaPct < -2 ? 'under' : 'on'
		};
	}

	function paceForecast(usage, nowMs = Date.now()) {
		return {
			five_hour: paceForWindow(usage?.five_hour, nowMs),
			seven_day: paceForWindow(usage?.seven_day, nowMs)
		};
	}

	function paceText(pace, nowMs = Date.now()) {
		if (!pace || pace.status === 'unknown') return '';
		if (pace.pct >= 100) return 'Limit reached';
		const gap = formatDurationMs(Math.abs(pace.timeOverMs || 0));
		if (pace.status === 'over') {
			return pace.willHitLimit && pace.etaToLimitMs
				? `Burning too fast — runs out in ~${formatDurationMs(Math.max(0, pace.etaToLimitMs - nowMs))} at this rate, before the reset`
				: `Burning too fast — ${gap} more used than the clock allows`;
		}
		if (pace.status === 'under') return `On track — ${gap} to spare against the clock`;
		return 'On track with the clock';
	}

	// --- Local usage history (storage.local only, never leaves device) ---

	// Memoized by array identity: internal callers treat history as
	// immutable (append/compact return new arrays), and popup/forecast
	// paths normalize the same array many times per render. Validation
	// by length + endpoint identity catches in-place pushes/replaces.
	const normalizeCache = new WeakMap();
	const historyBytes = new WeakMap(); // normalized array -> exact JSON length
	function normalizeHistory(raw, nowMs = Date.now()) {
		if (!Array.isArray(raw)) return [];
		nowMs = Math.floor(nowMs / 86400000) * 86400000; // day-bucket for memo cache
		const hit = normalizeCache.get(raw);
		if (hit && hit.nowMs === nowMs && hit.length === raw.length && hit.first === raw[0] && hit.last === raw[raw.length - 1] && hit.mid === raw[Math.floor(raw.length / 2)]) {
			return hit.out;
		}
		const out = raw
			.filter((pt) => pt && typeof pt.t === 'number' && Number.isFinite(pt.t) && pt.t > 0 && pt.t <= nowMs + 86400000)
			.map((pt) => ({
				t: pt.t,
				session: typeof pt.session === 'number' && Number.isFinite(pt.session) ? Math.min(100, Math.max(0, pt.session)) : null,
				weekly: typeof pt.weekly === 'number' && Number.isFinite(pt.weekly) ? Math.min(100, Math.max(0, pt.weekly)) : null,
				...(typeof pt.model === 'string' && pt.model ? { model: pt.model.slice(0, 80) } : {}),
				...(typeof pt.creditsBalance === 'number' && Number.isFinite(pt.creditsBalance) ? { creditsBalance: pt.creditsBalance } : {}),
				...(typeof pt.creditsSpent === 'number' && Number.isFinite(pt.creditsSpent) ? { creditsSpent: pt.creditsSpent } : {}),
				...(typeof pt.contextTokens === 'number' && Number.isFinite(pt.contextTokens) ? { contextTokens: pt.contextTokens } : {}),
				...(typeof pt.weightedTokens === 'number' && Number.isFinite(pt.weightedTokens) ? { weightedTokens: pt.weightedTokens } : {}),
				...(typeof pt.accountId === 'string' && pt.accountId ? { accountId: pt.accountId.slice(0, 80) } : {}),
				...(typeof pt.conversationId === 'string' && pt.conversationId ? { conversationId: pt.conversationId.slice(0, 80) } : {}),
				...(typeof pt.project === 'string' && pt.project ? { project: pt.project.slice(0, 80) } : {}),
				...(typeof pt.cacheWarm === 'boolean' ? { cacheWarm: pt.cacheWarm } : {}),
				...(typeof pt.effort === 'string' && pt.effort ? { effort: pt.effort.slice(0, 20) } : {})
			}))
			.filter((pt) => pt.session !== null || pt.weekly !== null)
			.sort((a, b) => a.t - b.t);
		normalizeCache.set(raw, { nowMs, length: raw.length, first: raw[0], last: raw[raw.length - 1], mid: raw[Math.floor(raw.length / 2)], out });
		// Already-normalized arrays are a fixed point: seed their entry
		// so appendHistory's compact(normalized) path stays O(1) here.
		normalizeCache.set(out, { nowMs, length: out.length, first: out[0], last: out[out.length - 1], mid: out[Math.floor(out.length / 2)], out });
		return out;
	}

	/**
	 * Compact history: keep only material changes (>=0.5pt move, a
	 * reset drop, or a >=6h gap so gaps stay visible as gaps),
	 * downsample points older than 7d to one per hour and older than
	 * 30d to one per day (last point in each bucket wins), then prune
	 * oldest until the JSON fits the byte cap. Pure; newest point is
	 * always kept.
	 */
	function compactHistory(rawHistory, nowMs = Date.now(), byteCap = HISTORY_BYTE_CAP) {
		const pts = normalizeHistory(rawHistory, nowMs).filter((pt) => pt.t >= nowMs - HISTORY_MAX_AGE_MS);
		const material = [];
		for (const pt of pts) {
			const last = material[material.length - 1];
			if (!last) { material.push(pt); continue; }
			const moved = Math.max(
				Math.abs((pt.session ?? last.session ?? 0) - (last.session ?? pt.session ?? 0)),
				Math.abs((pt.weekly ?? last.weekly ?? 0) - (last.weekly ?? pt.weekly ?? 0)));
			if (moved >= 0.5 || pt.t - last.t >= 6 * 3600 * 1000) material.push(pt);
		}
		if (pts.length && material[material.length - 1] !== pts[pts.length - 1]) {
			material.push(pts[pts.length - 1]);
		}
		const bucketed = [];
		for (const pt of material) {
			const age = nowMs - pt.t;
			const bucketMs = age > 30 * 86400000 ? 86400000 : age > 7 * 86400000 ? 3600000 : 0;
			const last = bucketed[bucketed.length - 1];
			if (bucketMs && last && Math.floor(pt.t / bucketMs) === Math.floor(last.t / bucketMs)
				&& pt !== material[material.length - 1]) {
				bucketed[bucketed.length - 1] = pt; // last in bucket wins
			} else {
				bucketed.push(pt);
			}
		}
		let out = bucketed.slice(-HISTORY_MAX_POINTS);
		// Byte cap without re-stringifying the whole array per prune
		// round (was O(n^2) on 200KB histories): per-point JSON lengths
		// summed once, then drop oldest until under cap. Exact: array
		// JSON is '[' + points joined by ',' + ']'.
		if (out.length > 1) {
			const sizes = out.map((pt) => JSON.stringify(pt).length + 1);
			let total = sizes.reduce((a, b) => a + b, 1);
			let drop = 0;
			while (out.length - drop > 1 && total > byteCap) { total -= sizes[drop]; drop++; }
			if (drop) out = out.slice(drop);
			historyBytes.set(out, total);
		}
		normalizeCache.set(out, { nowMs, length: out.length, first: out[0], last: out[out.length - 1], mid: out[Math.floor(out.length / 2)], out });
		return out;
	}

	/**
	 * Append a point, throttled: skip if <5 min since last point and
	 * nothing moved >=0.5pt. Result is compacted (material changes
	 * only, age downsampling, byte cap). Returns a new array, or the
	 * normalized input if skipped.
	 */
	function appendHistory(rawHistory, usage, nowMs = Date.now(), meta = {}) {
		const history = normalizeHistory(rawHistory, nowMs);
		const point = {
			t: nowMs,
			session: windowPct(usage?.five_hour),
			weekly: windowPct(usage?.seven_day),
			...(typeof meta.model === 'string' && meta.model ? { model: meta.model.slice(0, 80) } : {}),
			...(typeof usage?.credits?.balance === 'number' ? { creditsBalance: usage.credits.balance } : {}),
			...(typeof usage?.credits?.spent === 'number' ? { creditsSpent: usage.credits.spent } : {}),
			...(typeof meta.contextTokens === 'number' ? { contextTokens: meta.contextTokens } : {}),
			...(typeof meta.weightedTokens === 'number' ? { weightedTokens: meta.weightedTokens } : {}),
			...(typeof meta.accountId === 'string' && meta.accountId ? { accountId: meta.accountId.slice(0, 80) } : {}),
			...(typeof meta.conversationId === 'string' && meta.conversationId ? { conversationId: meta.conversationId.slice(0, 80) } : {}),
			...(typeof meta.project === 'string' && meta.project ? { project: meta.project.slice(0, 80) } : {}),
			...(typeof meta.cacheWarm === 'boolean' ? { cacheWarm: meta.cacheWarm } : {}),
			...(typeof meta.effort === 'string' && meta.effort ? { effort: meta.effort.slice(0, 20) } : {})
		};
		if (point.session === null && point.weekly === null) return history;
		const last = history[history.length - 1];
		if (last && nowMs - last.t < HISTORY_MIN_INTERVAL_MS) {
			const moved = Math.max(
				Math.abs((point.session ?? last.session ?? 0) - (last.session ?? point.session ?? 0)),
				Math.abs((point.weekly ?? last.weekly ?? 0) - (last.weekly ?? point.weekly ?? 0))
			);
			if (moved < 0.5) return history;
		}
		// Fast path: input already normalized+compacted (the live
		// historyState always is) — appending one material point needs
		// only age/count pruning, not a full 2000-point re-compaction
		// on every usage update. Age-bucket merging is deferred to the
		// next full compact (import/merge paths); byte cap is checked
		// with a conservative per-point bound, falling back if close.
		if (rawHistory === history && (!last || nowMs >= last.t)) {
			let out = [...history, point];
			const cutoff = nowMs - HISTORY_MAX_AGE_MS;
			let start = 0;
			while (start < out.length - 1 && out[start].t < cutoff) start++;
			if (start) out = out.slice(start);
			if (out.length > HISTORY_MAX_POINTS) out = out.slice(-HISTORY_MAX_POINTS);
			let bytes = historyBytes.get(history);
			if (bytes === undefined) bytes = JSON.stringify(history).length;
			bytes += JSON.stringify(point).length + 1;
			for (let i = 0; i < start; i++) bytes -= JSON.stringify(history[i]).length + 1;
			if (bytes <= HISTORY_BYTE_CAP) {
				historyBytes.set(out, bytes);
				normalizeCache.set(out, { nowMs, length: out.length, first: out[0], last: out[out.length - 1], mid: out[Math.floor(out.length / 2)], out });
				return out;
			}
		}
		return compactHistory([...history, point], nowMs);
	}

	function historyToCsv(rawHistory) {
		const rows = ['timestamp_iso,session_pct,weekly_pct'];
		for (const pt of normalizeHistory(rawHistory)) {
			rows.push([
				new Date(pt.t).toISOString(),
				pt.session === null ? '' : pt.session.toFixed(2),
				pt.weekly === null ? '' : pt.weekly.toFixed(2)
			].join(','));
		}
		return rows.join('\n') + '\n';
	}

	function historyToJson(rawHistory) {
		return JSON.stringify({
			exported_by: 'Claude Counter',
			points: normalizeHistory(rawHistory).map((pt) => ({
				timestamp: new Date(pt.t).toISOString(),
				session_pct: pt.session,
				weekly_pct: pt.weekly
			}))
		}, null, 2) + '\n';
	}

	/** Sparkline-ready summary: normalized 0-100 series + 24h delta. */
	function trendSummary(rawHistory, nowMs = Date.now()) {
		const history = normalizeHistory(rawHistory, nowMs);
		const series = (key) => history.filter((pt) => pt[key] !== null).map((pt) => ({ t: pt.t, pct: pt[key] }));
		const delta = (key) => {
			const pts = series(key);
			if (pts.length < 2) return null;
			const dayAgo = pts.filter((pt) => pt.t <= nowMs - 20 * 3600 * 1000).pop();
			if (!dayAgo) return null; // not enough history for a 24h delta
			return pts[pts.length - 1].pct - dayAgo.pct;
		};
		return {
			points: history.length,
			session: series('session'),
			weekly: series('weekly'),
			sessionDelta24h: delta('session'),
			weeklyDelta24h: delta('weekly'),
			latest: history[history.length - 1] || null
		};
	}

	/**
	 * Rough messages-left from your own history: median positive
	 * session jump between recorded points is a typical message's
	 * cost. Needs >=3 jumps; returns null rather than guessing.
	 */
	function estimateMessagesLeft(rawHistory, usage) {
		const useWeekly = windowPct(usage?.five_hour) === null;
		const pct = useWeekly ? windowPct(usage?.seven_day) : windowPct(usage?.five_hour);
		if (pct === null || pct >= 100) return pct >= 100 ? 0 : null;
		const field = useWeekly ? 'weekly' : 'session';
		const pts = normalizeHistory(rawHistory).filter((pt) => pt[field] !== null);
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][field] - pts[i - 1][field];
			// Ignore window resets (big drops) and multi-hour gaps.
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600 * 1000) jumps.push(jump);
		}
		if (jumps.length < 3) return null;
		const sorted = [...jumps].sort((a, b) => a - b);
		const median = sorted[Math.floor(sorted.length / 2)];
		if (!median || median <= 0) return null;
		return Math.max(0, Math.floor((100 - pct) / median));
	}

	/**
	 * Messages-left as a range, not a point: high uses the median
	 * message cost, low the 90th-percentile cost. A single "~8" claims
	 * precision the jumps don't support. Null when history is too thin.
	 */
	function estimateMessagesRange(rawHistory, usage) {
		const useWeekly = windowPct(usage?.five_hour) === null;
		const pct = useWeekly ? windowPct(usage?.seven_day) : windowPct(usage?.five_hour);
		if (pct === null) return null;
		if (pct >= 100) return { low: 0, high: 0 };
		const field = useWeekly ? 'weekly' : 'session';
		const pts = normalizeHistory(rawHistory).filter((pt) => pt[field] !== null);
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][field] - pts[i - 1][field];
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600 * 1000) jumps.push(jump);
		}
		if (jumps.length < 3) return null;
		const sorted = [...jumps].sort((a, b) => a - b);
		const median = sorted[Math.floor(sorted.length / 2)];
		const p90 = sorted[Math.min(sorted.length - 1, Math.floor(0.9 * sorted.length))];
		if (!median || median <= 0) return null;
		const left = 100 - pct;
		return {
			low: Math.max(0, Math.floor(left / p90)),
			high: Math.max(0, Math.floor(left / median))
		};
	}

	// --- Conversation export (Markdown, generated locally) ---

	function messageTextForExport(message) {
		const parts = [];
		for (const item of Array.isArray(message?.content) ? message.content : []) {
			if (!item || typeof item !== 'object') continue;
			if (item.type === 'thinking' || item.type === 'redacted_thinking') continue;
			if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
			else if (item.type === 'tool_use') {
				parts.push('```json\n' + JSON.stringify({ tool: item.name, input: item.input }, null, 2) + '\n```');
			} else if (item.type === 'tool_result') {
				const body = typeof item.content === 'string' ? item.content
					: Array.isArray(item.content)
						? item.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
						: '';
				if (body) parts.push('> Tool result:\n> ' + body.replace(/\n/g, '\n> '));
			} else if (item.type === 'image' || item.type === 'document') {
				parts.push(`_[${item.type} attachment omitted]_`);
			}
		}
		for (const a of Array.isArray(message?.attachments) ? message.attachments : []) {
			if (a?.file_name) parts.push(`_[attachment: ${a.file_name}]_`);
			if (typeof a?.extracted_content === 'string' && a.extracted_content) {
				parts.push(a.extracted_content);
			}
		}
		if (!parts.length && typeof message?.text === 'string') parts.push(message.text);
		return parts.join('\n\n').trim();
	}

	/** Current-branch (leaf-to-root) messages, oldest first. */
	function conversationTrunk(conversation) {
		const messages = Array.isArray(conversation?.chat_messages) ? conversation.chat_messages
			: Array.isArray(conversation) ? conversation : [];
		const byId = new Map(messages.filter((m) => m?.uuid).map((m) => [m.uuid, m]));
		const leaf = conversation?.current_leaf_message_uuid;
		if (!leaf || !byId.has(leaf)) return messages;
		const trunk = [];
		let id = leaf;
		const seen = new Set();
		while (id && byId.has(id) && !seen.has(id)) {
			seen.add(id);
			const msg = byId.get(id);
			trunk.push(msg);
			id = msg.parent_message_uuid;
		}
		return trunk.reverse();
	}

	function conversationToMarkdown(conversation, { exportedAt = new Date() } = {}) {
		const title = typeof conversation?.name === 'string' && conversation.name.trim()
			? conversation.name.trim() : 'Claude conversation';
		const lines = [`# ${title}`, '', `_Exported ${exportedAt.toISOString()} with Claude Counter (local export, thinking blocks omitted)._`, ''];
		for (const msg of conversationTrunk(conversation)) {
			const body = messageTextForExport(msg);
			if (!body) continue;
			const who = msg.sender === 'human' ? 'Human' : msg.sender === 'assistant' ? 'Claude' : (msg.sender || 'Message');
			lines.push(`## ${who}`, '', body, '');
		}
		return lines.join('\n');
	}

	function exportFilename(title, ext) {
		const slug = String(title || 'claude-conversation').toLowerCase()
			.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'claude-conversation';
		return `${slug}.${ext}`;
	}

	// --- i18n scaffold: add locales here; popup uses data-i18n keys. ---
	const STRINGS = Object.freeze({
		en: Object.freeze({
			session: 'Session (5h)',
			weekly: 'Weekly (7d)',
			settings: 'Settings',
			history: 'History',
			exportCsv: 'Export CSV',
			exportJson: 'Export JSON',
			noUsage: 'No usage yet. Open claude.ai and it will load here.',
			noLimits: 'No session/weekly limits reported for this account (free plan?). Token counter still works on claude.ai.',
			welcomeTitle: 'Welcome to Claude Counter',
			welcomeBody: 'Usage bars and pace live in the composer on claude.ai; this popup shows the same numbers anywhere. Everything is local: no tracking, no external servers.',
			welcomeDismiss: 'Got it',
			localOnly: 'Local only. No tracking, no external servers.',
			events: 'Events'
		}),
		de: Object.freeze({
			session: "Sitzung (5h)",
			weekly: "Wöchentlich (7d)",
			settings: "Einstellungen",
			history: "Verlauf (nur lokal)",
			exportCsv: "CSV exportieren",
			exportJson: "JSON exportieren",
			noUsage: "Noch keine Nutzung. Öffne claude.ai.",
			noLimits: "Keine Sitzungs-/Wochenlimits für dieses Konto gemeldet (Free-Plan?). Der Tokenzähler funktioniert weiter.",
			welcomeTitle: "Willkommen bei Claude Counter",
			welcomeBody: "Nutzungsbalken und Tempo leben im Composer auf claude.ai; dieses Popup zeigt dieselben Zahlen überall. Alles lokal: kein Tracking, keine externen Server.",
			welcomeDismiss: "Verstanden",
			localOnly: "Nur lokal. Kein Tracking, keine externen Server.",
			events: "Ereignisse"
		}),
		fr: Object.freeze({
			session: "Session (5h)",
			weekly: "Hebdomadaire (7d)",
			settings: "Paramètres",
			history: "Historique (local uniquement)",
			exportCsv: "Exporter CSV",
			exportJson: "Exporter JSON",
			noUsage: "Aucune utilisation. Ouvrez claude.ai.",
			noLimits: "Aucune limite session/hebdo signalée pour ce compte (offre gratuite ?). Le compteur de tokens fonctionne toujours.",
			welcomeTitle: "Bienvenue dans Claude Counter",
			welcomeBody: "Les barres et le rythme vivent dans le compositeur sur claude.ai ; cette fenêtre affiche les mêmes chiffres partout. Tout est local : aucun suivi, aucun serveur externe.",
			welcomeDismiss: "Compris",
			localOnly: "Local uniquement. Aucun suivi, aucun serveur externe.",
			events: "Événements"
		}),
		es: Object.freeze({
			session: "Sesión (5h)",
			weekly: "Semanal (7d)",
			settings: "Ajustes",
			history: "Historial (solo local)",
			exportCsv: "Exportar CSV",
			exportJson: "Exportar JSON",
			noUsage: "Sin uso aún. Abre claude.ai.",
			noLimits: "Sin límites de sesión/semana para esta cuenta (¿plan gratuito?). El contador de tokens sigue funcionando.",
			welcomeTitle: "Bienvenido a Claude Counter",
			welcomeBody: "Las barras y el ritmo viven en el compositor de claude.ai; esta ventana muestra las mismas cifras en todas partes. Todo local: sin rastreo ni servidores externos.",
			welcomeDismiss: "Entendido",
			localOnly: "Solo local. Sin rastreo ni servidores externos.",
			events: "Eventos"
		}),
		pt: Object.freeze({
			session: "Sessão (5h)",
			weekly: "Semanal (7d)",
			settings: "Configurações",
			history: "Histórico (apenas local)",
			exportCsv: "Exportar CSV",
			exportJson: "Exportar JSON",
			noUsage: "Sem uso ainda. Abra claude.ai.",
			noLimits: "Sem limites de sessão/semana nesta conta (plano gratuito?). O contador de tokens continua a funcionar.",
			welcomeTitle: "Bem-vindo ao Claude Counter",
			welcomeBody: "As barras e o ritmo vivem no compositor do claude.ai; esta janela mostra os mesmos números em qualquer lugar. Tudo local: sem rastreamento, sem servidores externos.",
			welcomeDismiss: "Entendi",
			localOnly: "Apenas local. Sem rastreamento, sem servidores externos.",
			events: "Eventos"
		}),
		ja: Object.freeze({
			session: "セッション",
			weekly: "週間",
			settings: "設定",
			history: "履歴（ローカルのみ）",
			exportCsv: "CSVを書き出す",
			exportJson: "JSONを書き出す",
			noUsage: "まだ使用量がありません。claude.ai を開いてください。",
			noLimits: "このアカウントのセッション/週間上限は報告されていません（無料プラン？）。トークンカウンターは動作します。",
			welcomeTitle: "Claude Counter へようこそ",
			welcomeBody: "使用量バーとペースは claude.ai の入力欄に表示され、このポップアップでも同じ数値を確認できます。すべてローカル：追跡なし、外部サーバーなし。",
			welcomeDismiss: "了解",
			localOnly: "ローカルのみ。追跡なし、外部サーバーなし。",
			events: "イベント"
		})
	});

	function t(key, locale = 'en') {
		return STRINGS[locale]?.[key] ?? STRINGS.en[key] ?? key;
	}


	const api = {
		STALE_AFTER_MS,
		ALERT_THRESHOLDS,
		DEFAULT_SETTINGS,
		SPONSORED,
		normalizeSettings,
		bindingUsage,
		bindingBucket,
		bindingCallout,
		severityFor,
		paceVerdict,
		paceVerdictShort,
		badgeText,
		badgeColor,
		isStale,
		formatAge,
		shouldShowSponsored,
		crossedThresholds,
		HISTORY_MAX_POINTS,
		formatDurationMs,
		formatDurationPrecise,
		resetLabel,
		parseResetMs,
		parseUsageEndpoint,
		parseMessageLimit,
		classifyUsage,
		paceForWindow,
		paceForecast,
		paceText,
		normalizeHistory,
		appendHistory,
		compactHistory,
		HISTORY_BYTE_CAP,
		historyToCsv,
		historyToJson,
		trendSummary,
		estimateMessagesLeft,
		estimateMessagesRange,
		conversationTrunk,
		conversationToMarkdown,
		exportFilename,
		STRINGS,
		t
	};

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	// Merge, never overwrite: core.js loaded first and owns CC.shared.core.
	CC.shared = Object.assign(CC.shared || {}, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
