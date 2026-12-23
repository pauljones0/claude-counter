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
		sponsoredDismissed: false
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
		const out = { ...DEFAULT_SETTINGS };
		if (raw && typeof raw === 'object') {
			for (const key of Object.keys(DEFAULT_SETTINGS)) {
				if (typeof raw[key] === 'boolean') out[key] = raw[key];
			}
		}
		return out;
	}

	function windowPct(w) {
		return w && typeof w.utilization === 'number' && Number.isFinite(w.utilization)
			? Math.max(0, Math.min(100, w.utilization))
			: null;
	}

	/** The window closest to its cap: {key, pct} or null. */
	function bindingUsage(usage) {
		const session = windowPct(usage?.five_hour);
		const weekly = windowPct(usage?.seven_day);
		if (session === null && weekly === null) return null;
		if (weekly !== null && (session === null || weekly > session)) {
			return { key: 'seven_day', pct: weekly };
		}
		return { key: 'five_hour', pct: session };
	}

	/** Toolbar badge text: "73", or "W95" when the weekly cap binds. */
	function badgeText(usage, settings) {
		if (settings && !normalizeSettings(settings).showBadge) return '';
		const binding = bindingUsage(usage);
		if (!binding) return '';
		const rounded = Math.round(binding.pct);
		return binding.key === 'seven_day' ? `W${rounded}` : `${rounded}`;
	}

	function badgeColor(usage) {
		const binding = bindingUsage(usage);
		if (!binding) return '#5aa6ff';
		if (binding.pct >= 95) return '#ce2029';
		if (binding.pct >= 80) return '#d97706';
		return '#2c84db';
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
	function crossedThresholds(prevUsage, nextUsage) {
		const crossed = [];
		for (const key of ['five_hour', 'seven_day']) {
			const prev = windowPct(prevUsage?.[key]);
			const next = windowPct(nextUsage?.[key]);
			if (next === null) continue;
			for (const threshold of ALERT_THRESHOLDS) {
				if (next >= threshold && (prev === null || prev < threshold)) {
					crossed.push({ key, threshold, pct: next });
				}
			}
		}
		return crossed;
	}

	const HISTORY_MAX_POINTS = 1000;
	const HISTORY_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
	const HISTORY_MIN_INTERVAL_MS = 5 * 60 * 1000;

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

	function parseResetMs(value) {
		if (typeof value === 'number' && Number.isFinite(value)) {
			// Seconds vs milliseconds vs microseconds, by magnitude.
			if (value > 1e15) return value / 1000;
			if (value > 1e12) return value;
			return value * 1000;
		}
		if (typeof value === 'string') {
			const ms = Date.parse(value);
			return Number.isFinite(ms) ? ms : null;
		}
		return null;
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
			window_hours: typeof w.window_hours === 'number' && w.window_hours > 0 ? w.window_hours : hours
		};
	}

	/**
	 * Parse the /usage endpoint shape. Percentages are 0-100 there.
	 * Free plans / no-limit accounts return null windows: that is a
	 * valid state, reported via classifyUsage, not an error or zeros.
	 */
	function parseUsageEndpoint(raw) {
		if (!raw || typeof raw !== 'object') return null;
		const five = normalizeWindow(raw.five_hour ?? raw['5h'] ?? raw.session, 5, 1);
		const seven = normalizeWindow(raw.seven_day ?? raw['7d'] ?? raw.weekly, 24 * 7, 1);
		if (!five && !seven) return null;
		return { five_hour: five, seven_day: seven };
	}

	/** Parse SSE message_limit. Utilization there is a 0-1 fraction. */
	function parseMessageLimit(raw) {
		const windows = raw?.windows;
		if (!windows || typeof windows !== 'object') return null;
		const five = normalizeWindow(windows['5h'] ?? windows.five_hour ?? windows.session, 5, 100);
		const seven = normalizeWindow(windows['7d'] ?? windows.seven_day ?? windows.weekly, 24 * 7, 100);
		if (!five && !seven) return null;
		return { five_hour: five, seven_day: seven };
	}

	/** 'ok' | 'no-limits' (free plan shape) | 'unknown' (no usable payload). */
	function classifyUsage(raw, parsed) {
		if (parsed && (parsed.five_hour || parsed.seven_day)) return 'ok';
		if (raw && typeof raw === 'object' && ('five_hour' in raw || 'seven_day' in raw || 'windows' in raw)) {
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

	function paceText(pace) {
		if (!pace || pace.status === 'unknown') return '';
		if (pace.pct >= 100) return 'limit reached';
		const over = formatDurationMs(Math.abs(pace.timeOverMs || 0));
		if (pace.status === 'over') {
			return pace.willHitLimit
				? `${over} over pace · limit in ~${formatDurationMs(pace.etaToLimitMs - Date.now())} at this rate`
				: `${over} over pace`;
		}
		if (pace.status === 'under') return `${over} under pace`;
		return 'on pace';
	}

	// --- Local usage history (storage.local only, never leaves device) ---

	function normalizeHistory(raw) {
		if (!Array.isArray(raw)) return [];
		return raw
			.filter((pt) => pt && typeof pt.t === 'number' && Number.isFinite(pt.t))
			.map((pt) => ({
				t: pt.t,
				session: typeof pt.session === 'number' && Number.isFinite(pt.session) ? pt.session : null,
				weekly: typeof pt.weekly === 'number' && Number.isFinite(pt.weekly) ? pt.weekly : null
			}))
			.filter((pt) => pt.session !== null || pt.weekly !== null)
			.sort((a, b) => a.t - b.t);
	}

	/**
	 * Append a point, throttled: skip if <5 min since last point and
	 * nothing moved >=0.5pt. Caps age (30d) and count (1000).
	 * Returns a new array, or the normalized input if skipped.
	 */
	function appendHistory(rawHistory, usage, nowMs = Date.now()) {
		const history = normalizeHistory(rawHistory);
		const point = {
			t: nowMs,
			session: windowPct(usage?.five_hour),
			weekly: windowPct(usage?.seven_day)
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
		const cutoff = nowMs - HISTORY_MAX_AGE_MS;
		return [...history.filter((pt) => pt.t >= cutoff), point].slice(-HISTORY_MAX_POINTS);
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
		const history = normalizeHistory(rawHistory);
		const series = (key) => history.filter((pt) => pt[key] !== null).map((pt) => ({ t: pt.t, pct: pt[key] }));
		const delta = (key) => {
			const pts = series(key);
			if (pts.length < 2) return null;
			const dayAgo = pts.filter((pt) => pt.t <= nowMs - 24 * 3600 * 1000).pop() || pts[0];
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
		const pct = windowPct(usage?.five_hour);
		if (pct === null || pct >= 100) return pct >= 100 ? 0 : null;
		const pts = normalizeHistory(rawHistory).filter((pt) => pt.session !== null);
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i].session - pts[i - 1].session;
			// Ignore window resets (big drops) and multi-hour gaps.
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600 * 1000) jumps.push(jump);
		}
		if (jumps.length < 3) return null;
		const sorted = [...jumps].sort((a, b) => a - b);
		const median = sorted[Math.floor(sorted.length / 2)];
		if (!median || median <= 0) return null;
		return Math.max(0, Math.floor((100 - pct) / median));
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
			history: 'History (local only)',
			exportCsv: 'Export CSV',
			exportJson: 'Export JSON',
			noUsage: 'No usage yet. Open claude.ai and it will load here.',
			noLimits: 'No session/weekly limits reported for this account (free plan?). Token counter still works on claude.ai.',
			welcomeTitle: 'Welcome to Claude Counter',
			welcomeBody: 'Usage bars and pace live in the composer on claude.ai; this popup shows the same numbers anywhere. Everything is local: no tracking, no external servers.',
			welcomeDismiss: 'Got it',
			localOnly: 'Local only. No tracking, no external servers.'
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
		badgeText,
		badgeColor,
		isStale,
		formatAge,
		shouldShowSponsored,
		crossedThresholds,
		HISTORY_MAX_POINTS,
		formatDurationMs,
		parseResetMs,
		parseUsageEndpoint,
		parseMessageLimit,
		classifyUsage,
		paceForWindow,
		paceForecast,
		paceText,
		normalizeHistory,
		appendHistory,
		historyToCsv,
		historyToJson,
		trendSummary,
		estimateMessagesLeft,
		conversationTrunk,
		conversationToMarkdown,
		exportFilename,
		STRINGS,
		t
	};

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	CC.shared = api;
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
