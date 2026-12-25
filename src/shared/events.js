/**
 * @file events.js — Event detection, attribution polish, locale helpers.
 * Pure, no DOM/network. Original code.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	if (!base.core) throw new Error('ClaudeCounter events.js loaded before core.js');
	const { num } = base.core;
	const win = (u, k) => u?.[k] && typeof u[k] === 'object' ? u[k] : null;
	const pct = (u, k) => num(win(u, k)?.utilization);
	const resetMs = (u, k) => {
		const r = win(u, k)?.resets_at;
		if (typeof r === 'number') return r > 1e12 ? r : r * 1000;
		const t = Date.parse(r); return Number.isFinite(t) ? t : null;
	};
	const models = (u) => {
		const out = new Set();
		for (const b of (Array.isArray(u?.buckets) ? u.buckets : [])) { const m = b?.model || b?.label || b?.key; if (m) out.add(String(m)); }
		for (const l of (Array.isArray(u?.limits) ? u.limits : [])) if (l?.model) out.add(String(l.model));
		return out;
	};

	/**
	 * Detect notable transitions between two usage snapshots.
	 * Heuristic, labelled as such in UI: a large drop before the stated
	 * reset is a possible free-reset grant, not proof of one.
	 */
	function detectEvents(prev, curr, now = Date.now(), opts = {}) {
		const events = [];
		const t = (key, vars) => base.tf(key, opts.locale || 'en', vars);
		if (!prev || !curr) return events;
		// Staleness guard: a transition discovered from an old snapshot
		// (popup opened hours later, previousUsage from a prior session)
		// is not news. Suppress when the current reading is older than
		// maxAgeMs (default 30 min) or the two readings are too far
		// apart to attribute the change (default 6h).
		const currAt = num(opts.currAt), prevAt = num(opts.prevAt);
		const maxAgeMs = num(opts.maxAgeMs) ?? 30 * 60 * 1000;
		const maxGapMs = num(opts.maxGapMs) ?? 6 * 3600 * 1000;
		if (currAt !== null && now - currAt > maxAgeMs) return events;
		if (currAt !== null && prevAt !== null && currAt - prevAt > maxGapMs) return events;
		for (const [key, name] of [['five_hour', 'sessionShort'], ['seven_day', 'weeklyShort']]) {
			const a = pct(prev, key), b = pct(curr, key);
			if (a === null || b === null) continue;
			const window = t(name);
			const prevReset = resetMs(prev, key);
			if (b + 20 <= a && prevReset && now < prevReset - 5 * 60 * 1000) {
				events.push({ kind: 'possible-free-reset', window: key, severity: 'info',
					text: t('evFreeReset', { window, points: Math.round(a - b) }) });
			} else if (b < a - 1 && prevReset && now >= prevReset - 5 * 60 * 1000) {
				events.push({ kind: 'reset', window: key, severity: 'info', text: t('evReset', { window }) });
			}
			if (a < 100 && b >= 100) events.push({ kind: 'limit-hit', window: key, severity: 'warn', text: t('evLimitHit', { window }) });
			const ra = resetMs(prev, key), rb = resetMs(curr, key);
			if (ra && rb && rb - ra > 60 * 60 * 1000 && b >= a - 1) {
				events.push({ kind: 'reset-extended', window: key, severity: 'info',
					text: t('evResetMoved', { window }) });
			}
		}
		for (const m of models(curr)) if (!models(prev).has(m)) {
			events.push({ kind: 'new-model-bucket', severity: 'info', text: t('evNewBucket', { name: m }) });
		}
		if (curr?.error?.status === 429 || curr?.status === 429) {
			events.push({ kind: 'rate-limited', severity: 'warn', text: t('evRateLimited') });
		}
		if (typeof curr?.error?.status === 'number' && curr.error.status >= 500) {
			events.push({ kind: 'upstream-error', severity: 'warn', text: t('evUpstream', { status: curr.error.status }) });
		}
		return events;
	}

	/** Top contributors with share + concentration, from attribution rows. */
	function attributionSummary(rows, limit = 5, locale = 'en') {
		const clean = (Array.isArray(rows) ? rows : [])
			.map((r) => ({ label: String(r?.label ?? r?.name ?? 'unknown'), points: Math.max(0, num(r?.points ?? r?.burn ?? r?.value) || 0) }))
			.filter((r) => r.points > 0).sort((a, b) => b.points - a.points);
		const total = clean.reduce((s, r) => s + r.points, 0);
		if (!total) return { total: 0, top: [], concentration: null, text: '' };
		const top = clean.slice(0, Math.max(1, limit || 5)).map((r) => ({ ...r, share: r.points / total }));
		const topShare = top[0].share;
		return { total, top, concentration: topShare,
			text: [base.tf('attrTop', locale, { list: top.map((r) => `${r.label} ${Math.round(r.share * 100)}%`).join(', ') }),
				topShare >= 0.6 ? base.tf('attrDominant', locale) : ''].filter(Boolean).join(' · ') };
	}

	const SUPPORTED_LOCALES = Object.freeze(['en', 'de', 'fr', 'es', 'pt', 'ja']);
	function resolveLocale(input, setting) {
		if (setting && setting !== 'auto' && SUPPORTED_LOCALES.includes(setting)) return setting;
		const tag = String(input || 'en').toLowerCase().replace('_', '-');
		const language = tag.split('-')[0];
		return SUPPORTED_LOCALES.includes(language) ? language : 'en';
	}
	// Cached Intl formatters: constructing NumberFormat per call cost
	// ~22us vs ~0.5us cached (measured). Bounded: locales are a fixed
	// supported set, but arbitrary input is capped anyway.
	const pctFormatters = new Map();
	/** Intl number/percent formatting with fallback. */
	function formatPct(value, locale = 'en') {
		if (num(value) === null) return '—';
		try {
			let fmt = pctFormatters.get(locale);
			if (!fmt) {
				if (pctFormatters.size >= 16) pctFormatters.clear();
				fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
				pctFormatters.set(locale, fmt);
			}
			return fmt.format(value) + '%';
		} catch { return `${Math.round(value * 10) / 10}%`; }
	}

	/** Perf budget check over {name, bytes, ms} measurements. */
	function perfBudget(measurements, budgets = {}) {
		// Budget covers early injector + main bundle (core/storage added
		// for the storage contract); tokenizer stays lazy/excluded.
		const limits = { pageBytes: 320000, helperMs: 50, ...budgets };
		const rows = (Array.isArray(measurements) ? measurements : []).map((m) => ({
			name: String(m?.name || 'unnamed'), bytes: num(m?.bytes) || 0, ms: num(m?.ms) || 0 }));
		const pageBytes = rows.reduce((s, r) => s + r.bytes, 0);
		const slowest = rows.reduce((a, r) => (r.ms > (a?.ms || 0) ? r : a), null);
		return { pageBytes, slowest, ok: pageBytes <= limits.pageBytes && (!slowest || slowest.ms <= limits.helperMs),
			limits, text: `Page payload ${(pageBytes / 1024).toFixed(1)} KiB (budget ${(limits.pageBytes / 1024).toFixed(1)} KiB); slowest helper ${slowest ? `${slowest.name} ${slowest.ms.toFixed(2)}ms` : 'n/a'} (budget ${limits.helperMs}ms).` };
	}

	// Popup, welcome and background only; moved out of usage.js
	// so claude.ai pages do not download them.
	/** Quote per RFC 4180; defuse text a spreadsheet would run as a formula. */
	function csvCell(value) {
		if (value === null || value === undefined) return '';
		if (typeof value !== 'string') return String(value);
		const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
		return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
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
		const s = base.normalizeSettings(settings);
		if (!s.showBadge) return '';
		let binding = base.bindingUsage(usage);
		if (s.badgeMode === 'session' || s.badgeMode === 'weekly') {
			let key = s.badgeMode === 'session' ? 'five_hour' : 'seven_day';
			let pct = base.windowPct(usage?.[key]);
			if (pct === null) { key = key === 'five_hour' ? 'seven_day' : 'five_hour'; pct = base.windowPct(usage?.[key]); }
			binding = pct === null ? null : { key, pct };
		} else if (s.badgeMode === 'rotating') {
			const options = [
				{ key: 'five_hour', pct: base.windowPct(usage?.five_hour) },
				{ key: 'seven_day', pct: base.windowPct(usage?.seven_day) },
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
		const binding = base.bindingUsage(usage);
		if (!binding) return '#6b7280';
		return 100 - binding.pct < 10 ? '#b3261e' : '#a34a2c';
	}

	/** Thresholds crossed moving prev -> next, per window. */
	function crossedThresholds(prevUsage, nextUsage, thresholds = base.ALERT_THRESHOLDS) {
		const crossed = [];
		const pctOf = (usage, key) => {
			if (key === 'five_hour' || key === 'seven_day') return base.windowPct(usage?.[key]);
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

	// Exports carry the model/context fields but never account id,
	// conversation id, or project name: these files get shared.
	function historyToCsv(rawHistory) {
		const rows = ['timestamp_iso,session_pct,weekly_pct,model,context_tokens,cache_warm,effort'];
		for (const pt of base.normalizeHistory(rawHistory)) {
			rows.push([
				new Date(pt.t).toISOString(),
				pt.session === null ? '' : pt.session.toFixed(2),
				pt.weekly === null ? '' : pt.weekly.toFixed(2),
				csvCell(pt.model), csvCell(pt.contextTokens), csvCell(pt.cacheWarm), csvCell(pt.effort)
			].join(','));
		}
		return rows.join('\n') + '\n';
	}

	function historyToJson(rawHistory) {
		return JSON.stringify({
			exported_by: 'Claude Counter',
			points: base.normalizeHistory(rawHistory).map((pt) => ({
				timestamp: new Date(pt.t).toISOString(),
				session_pct: pt.session,
				weekly_pct: pt.weekly,
				// undefined fields are dropped by JSON.stringify
				model: pt.model,
				context_tokens: pt.contextTokens,
				weighted_tokens: pt.weightedTokens,
				cache_warm: pt.cacheWarm,
				effort: pt.effort,
				credits_balance: pt.creditsBalance,
				credits_spent: pt.creditsSpent
			}))
		}, null, 2) + '\n';
	}

	/** Sparkline-ready summary: normalized 0-100 series + 24h delta. */
	function trendSummary(rawHistory, nowMs = Date.now()) {
		const history = base.normalizeHistory(rawHistory, nowMs);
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

	/** Stored history, profile histories, and forecasts without points
	 * older than cutoffMs. Only the keys that change are returned. */
	function expiredHistoryPatch({ ccHistory, ccProfiles, ccForecastLog } = {}, cutoffMs = 0) {
		const old = (pt) => !(pt?.t >= cutoffMs);
		const expired = (list) => Array.isArray(list) && list.some(old);
		const keep = (list) => list.filter((pt) => !old(pt));
		const patch = {};
		if (expired(ccHistory)) patch.ccHistory = keep(ccHistory);
		if (expired(ccForecastLog)) patch.ccForecastLog = keep(ccForecastLog);
		const profiles = Object.entries(ccProfiles || {});
		if (profiles.some(([, p]) => expired(p?.history))) {
			patch.ccProfiles = Object.fromEntries(profiles.map(([id, p]) =>
				[id, expired(p?.history) ? { ...p, history: keep(p.history) } : p]));
		}
		return patch;
	}

	// ---------- One-file backup (settings + history + profiles) ----------
	// Continuity without sync: the user carries one JSON file between
	// browsers/devices. Import is validated and size-capped, then the
	// caller merges through mergeStorageWrite like every other write,
	// so the clear-history tombstone and sticky dismissal still hold.
	const BACKUP_KIND = 'claude-counter-backup';
	const BACKUP_MAX_BYTES = 2 * 1024 * 1024; // matches the background write cap

	const cleanText = (v, max) => (typeof v === 'string'
		? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) || null : null);
	const cleanWindow = (w) => {
		if (!w || typeof w !== 'object' || typeof w.utilization !== 'number'
			|| !Number.isFinite(w.utilization)) return null;
		return {
			utilization: Math.max(0, Math.min(100, w.utilization)),
			resets_at: cleanText(w.resets_at, 40),
			...(typeof w.window_hours === 'number' && w.window_hours > 0
				? { window_hours: Math.min(w.window_hours, 24 * 31) } : {})
		};
	};
	/** Shallow-allowlist a usage object from an untrusted backup file:
	 * windows, buckets, plan only. Org names/context never ride along. */
	function cleanUsage(usage) {
		if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
		const out = {
			five_hour: cleanWindow(usage.five_hour),
			seven_day: cleanWindow(usage.seven_day)
		};
		const buckets = (Array.isArray(usage.buckets) ? usage.buckets : []).slice(0, 32)
			.filter((b) => b && typeof b === 'object' && typeof b.pct === 'number' && Number.isFinite(b.pct))
			.map((b) => ({
				key: cleanText(b.key, 80) || 'limit',
				label: cleanText(b.label, 60) || 'Limit',
				pct: Math.max(0, Math.min(100, b.pct)),
				resets_at: cleanText(b.resets_at, 40),
				...(typeof b.window_hours === 'number' && b.window_hours > 0
					? { window_hours: Math.min(b.window_hours, 24 * 31) } : {})
			}));
		if (buckets.length) out.buckets = buckets;
		const plan = cleanText(usage.plan, 60);
		if (plan) out.plan = plan;
		return out.five_hour || out.seven_day || buckets.length ? out : null;
	}
	/** Profiles reduced to what continuity needs: identity key, last
	 * usage, history. Context (chat-derived) is dropped. */
	function cleanProfiles(raw) {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
		const out = {};
		for (const [id, p] of Object.entries(raw).slice(0, 50)) {
			if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
			if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
			out[id.slice(0, 128)] = {
				accountId: id.slice(0, 128),
				usage: cleanUsage(p.usage),
				history: base.normalizeHistory
					? base.normalizeHistory(Array.isArray(p.history) ? p.history.slice(-2000) : [])
					: [],
				updatedAt: typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt)
					? Math.min(p.updatedAt, Date.now() + 300000) : 0
			};
		}
		return base.mergeProfiles ? base.mergeProfiles({}, out) : out;
	}

	function buildBackup({ settings = null, history = [], profiles = null } = {}, nowMs = Date.now()) {
		return {
			kind: BACKUP_KIND,
			version: 1,
			exported_at: new Date(nowMs).toISOString(),
			settings: base.normalizeSettings ? base.normalizeSettings(settings) : {},
			history: base.normalizeHistory ? base.normalizeHistory(history) : [],
			profiles: cleanProfiles(profiles)
		};
	}

	/** Parse + validate a backup file's text. Null on anything off:
	 * wrong kind/version, oversize, wrong shapes. Absent sections
	 * stay absent (null) so import only touches what the file has. */
	function parseBackup(text) {
		if (typeof text !== 'string' || !text || text.length > BACKUP_MAX_BYTES) return null;
		let data;
		try { data = JSON.parse(text); } catch { return null; }
		if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
		if (data.kind !== BACKUP_KIND || data.version !== 1) return null;
		const has = (k) => Object.prototype.hasOwnProperty.call(data, k);
		if (!has('settings') && !has('history') && !has('profiles')) return null;
		if (has('settings') && (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings))) return null;
		if (has('history') && !Array.isArray(data.history)) return null;
		if (has('profiles') && (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles))) return null;
		if (Array.isArray(data.history) && data.history.length > 5000) return null;
		const exportedAt = typeof data.exported_at === 'string' ? Date.parse(data.exported_at) : NaN;
		return {
			exportedAtMs: Number.isFinite(exportedAt) ? exportedAt : null,
			settings: has('settings') && base.normalizeSettings ? base.normalizeSettings(data.settings) : null,
			history: has('history')
				? (base.compactHistory ? base.compactHistory(data.history) : base.normalizeHistory(data.history))
				: null,
			profiles: has('profiles') ? cleanProfiles(data.profiles) : null
		};
	}

	// ---------- Copyable summary + redacted diagnostics ----------
	/** Plain-text usage summary for pasting anywhere. Percentages
	 * lead the way the popup leads (settings.usageDisplay). */
	function summaryText({ snapshot = null, settings = null } = {}, nowMs = Date.now()) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : {};
		const usage = snapshot?.usage || null;
		if (!usage) return 'Claude Counter: no usage yet. Open claude.ai.';
		const leadLeft = s.usageDisplay !== 'used';
		const line = (label, pct, resetsAt) => {
			if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
			const shown = Math.round(leadLeft ? 100 - pct : pct);
			const reset = resetsAt && base.resetLabel ? base.resetLabel({ resets_at: resetsAt }, nowMs) : '';
			return `${label}: ${shown}% ${leadLeft ? 'left' : 'used'}${reset ? ` · ${reset}` : ''}`;
		};
		const lines = ['Claude Counter summary'];
		const session = line('Session (5h)', usage.five_hour?.utilization, usage.five_hour?.resets_at);
		const weekly = line('Weekly (7d)', usage.seven_day?.utilization, usage.seven_day?.resets_at);
		if (session) lines.push(session);
		if (weekly) lines.push(weekly);
		for (const b of Array.isArray(usage.buckets) ? usage.buckets : []) {
			const sessionish = /five|5h|session/i.test(String(b?.key || ''))
				|| (typeof b?.window_hours === 'number' && b.window_hours > 0 && b.window_hours <= 6);
			const bucketLine = line(`${cleanText(b?.label, 40) || 'Limit'} ${sessionish ? 'session' : 'weekly'}`, b?.pct, b?.resets_at);
			if (bucketLine) lines.push(bucketLine);
		}
		const callout = base.bindingCallout ? base.bindingCallout(usage) : null;
		if (callout) lines.push(callout);
		if (typeof snapshot.updatedAt === 'number' && base.formatAge) {
			lines.push(`Updated ${base.formatAge(snapshot.updatedAt, nowMs)}`);
		}
		return lines.join('\n');
	}

	/**
	 * Redacted diagnostics for a bug report: version, snapshot
	 * age/source/state, which windows/buckets/plan are present,
	 * counts, and settings toggles. Never org id, org name,
	 * percentages, plan price, or any conversation content.
	 */
	function diagnosticsText({ version = null, snapshot = null, settings = null, history = [], profiles = null } = {}, nowMs = Date.now()) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : {};
		const usage = snapshot?.usage || null;
		const buckets = Array.isArray(usage?.buckets) ? usage.buckets : [];
		const source = typeof snapshot?.source === 'string' && /^[a-z-]{1,20}$/.test(snapshot.source)
			? snapshot.source : 'unknown';
		const state = ['ok', 'no-limits', 'limit-refused', 'error'].includes(snapshot?.state)
			? snapshot.state : 'unknown';
		const toggles = Object.keys(base.DEFAULT_SETTINGS || {})
			.filter((k) => typeof s[k] === 'boolean')
			.map((k) => `${k}=${s[k] ? 'on' : 'off'}`);
		return [
			'Claude Counter diagnostics',
			`Version: ${cleanText(version, 20) || 'unknown'}`,
			`Snapshot: ${snapshot ? 'present' : 'absent'}`
				+ (snapshot ? `, age ${base.formatAge ? base.formatAge(snapshot.updatedAt, nowMs) : 'unknown'}`
					+ `, source ${source}, state ${state}` : ''),
			`Windows: session ${usage?.five_hour ? 'present' : 'absent'}, weekly ${usage?.seven_day ? 'present' : 'absent'}`,
			`Buckets: ${buckets.length} present; plan ${usage?.plan ? 'reported' : 'not reported'}`,
			`History points: ${Array.isArray(history) ? history.length : 0}; profiles: ${profiles && typeof profiles === 'object' ? Object.keys(profiles).length : 0}`,
			`Settings: ${toggles.join(', ')}`,
			`Display: usageDisplay=${s.usageDisplay}, badgeMode=${s.badgeMode}, theme=${s.theme}, language=${s.language}, effort=${s.effortLevel}, peakMode=${s.peakMode}, alertThresholds=${(s.alertThresholds || []).join('/')}`
		].join('\n');
	}



	// ---------- Weekly digest (local) ----------
	function weekKey(nowMs = Date.now()) {
		const d = new Date(nowMs);
		const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
		const pad = (n) => String(n).padStart(2, '0');
		return `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
	}
	function shouldSendWeeklyDigest(lastSentWeekKey, nowMs = Date.now(), settings = {}) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings;
		if (s.weeklyDigest !== true) return false; // opt-in only
		return new Date(nowMs).getDay() === 1 && lastSentWeekKey !== weekKey(nowMs);
	}
	function weeklyDigest(history, usageOrNow = null, nowMs = Date.now()) {
		const usage = typeof usageOrNow === 'number' ? null : usageOrNow;
		if (typeof usageOrNow === 'number') nowMs = usageOrNow;
		const D = 86400000;
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => p.t >= nowMs - 7 * D);
		const byModel = base.attributionBreakdown(pts, 'model');
		const byDay = base.attributionBreakdown(pts, 'day');
		const heat = base.usageHeatmap ? base.usageHeatmap(pts) : null;
		let busiest = null;
		if (heat?.hasData) {
			let best = 0;
			heat.grid.forEach((row, day) => row.forEach((v, hour) => {
				if (v > best) { best = v; busiest = { day, hour, points: v }; }
			}));
		}
		const comparison = base.periodComparison(history, nowMs).windows[0];
		const tips = base.advisorTips ? base.advisorTips({ usage }) : [];
		const lines = [
			'# Claude Counter weekly digest',
			`Week of ${weekKey(nowMs)} (local history only)`,
			'',
			`- Weekly quota burned (recorded): ${byModel.total.toFixed(1)}pt`,
			comparison.hasPrevious
				? `- vs previous 7 days: ${comparison.changePct >= 0 ? '+' : ''}${comparison.changePct.toFixed(0)}%`
				: '- vs previous 7 days: not enough history yet',
			...byModel.rows.slice(0, 5).map((r) => `- ${r.key}: ${r.points.toFixed(1)}pt (${Math.round(r.share * 100)}%)`),
			busiest ? `- Busiest: ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][busiest.day]} ${busiest.hour}:00` : '- Busiest: no recorded burn this week',
			...tips.map((t) => `- Tip: ${t.text}`),
			'',
			'Generated locally by Claude Counter. Percentages are official; attribution is modelled from local history.'
		];
		return {
			weekKey: weekKey(nowMs), totalPoints: byModel.total, byModel, byDay,
			busiest, comparison, markdown: lines.join('\n') + '\n'
		};
	}

	// ---------- Snapshot export for MCP / statusline companions ----------
	/** Only what the companions read. No account or chat ids, project or
	 * organization names, or settings: this file is meant for other tools. */
	function snapshotExport({ usage = null, history = [], context = null, updatedAt = Date.now() } = {}) {
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		return {
			exported_by: 'Claude Counter',
			exported_at: new Date(updatedAt).toISOString(),
			usage: usage && Object.fromEntries(['five_hour', 'seven_day', 'buckets', 'credits', 'plan']
				.filter((k) => usage[k]).map((k) => [k, usage[k]])),
			binding,
			history: base.normalizeHistory(history).map((pt) => ({
				...pt, accountId: undefined, conversationId: undefined, project: undefined
			})),
			context: context ? {
				planningTokens: context.planningTokens ?? null,
				model: context.model ?? null,
				contextLimit: context.contextLimit ?? null
			} : null
		};
	}


	// Popup-only analytics helpers moved from analytics.js for page payload.
	function apiEquivalentCost({ inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, model = null } = {}) {
		inputTokens = Math.max(0, num(inputTokens) || 0);
		outputTokens = Math.max(0, num(outputTokens) || 0);
		cacheReadTokens = Math.max(0, num(cacheReadTokens) || 0);
		cacheWriteTokens = Math.max(0, num(cacheWriteTokens) || 0);
		const p = base.pricingFor(model, inputTokens + cacheReadTokens + cacheWriteTokens);
		const usd = (inputTokens * p.input + cacheWriteTokens * p.cacheWrite + cacheReadTokens * p.cacheRead +
			outputTokens * p.output) / 1e6;
		return {
			usd, pricingVersion: base.PRICING_VERSION, longContextTier: p.long, modelKnown: p.known,
			label: `≈$${usd.toFixed(2)} API-equivalent (not billed${p.known ? '' : '; model unknown, Sonnet rates'})`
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
		const pts = base.normalizeHistory(history).filter((pt) => pt.weekly !== null && pt.weekly !== undefined);
		// Advice about a weekly plan needs at least one full week.
		if (pts.length < 10 || pts[pts.length - 1].t - pts[0].t < 7 * 86400000) return null;
		const maxWeekly = Math.max(...pts.map((p) => p.weekly));
		// Separate arrivals at the cap, not snapshots taken while capped.
		const hits = pts.filter((p, i) => p.weekly >= 99 && !(i > 0 && pts[i - 1].weekly >= 99)).length;
		if (maxWeekly < 50) return { advice: 'downgrade-candidate', maxWeekly };
		if (hits >= 2) return { advice: 'upgrade-or-credits', maxWeekly };
		return { advice: 'fits', maxWeekly };
	}

	// Popup-only analytics helpers moved from analytics.js for page payload.
	// ---------- 11. Heatmap, reset detection, history import ----------
	function usageHeatmap(history) {
		const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
		const pts = ((h, k) => base.normalizeHistory(h).filter((pt) => pt[k] !== null && pt[k] !== undefined))(history, 'weekly');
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

	// Popup-only advanced helpers moved from advanced.js for page payload.
	// ---------- 5. Burn split: new work vs cached re-reads ----------
	function burnRateSplit(history, { model = null } = {}) {
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => num(p.session) !== null);
		if (pts.length < 4) return null;
		let newWork = 0, reread = 0, hours = 0, jumps = 0;
		for (let i = 1; i < pts.length; i++) {
			const dtH = (pts[i].t - pts[i - 1].t) / 3600000;
			const d = pts[i].session - pts[i - 1].session;
			if (dtH <= 0 || dtH >= 6 || d < 0 || d >= 50) continue;
			hours += dtH; // idle time too: this is shown as points per hour
			if (d === 0) continue;
			const ctx = num(pts[i].contextTokens) || 0;
			// Share of a jump attributable to re-reading existing context:
			// grows with context size, discounted when cache was warm.
			let rereadShare = ctx > 0 ? ctx / (ctx + 20000) : 0.2;
			if (pts[i].cacheWarm) rereadShare *= 0.3;
			rereadShare = Math.min(0.9, rereadShare);
			reread += d * rereadShare;
			newWork += d * (1 - rereadShare);
			jumps++;
		}
		if (!jumps || hours <= 0) return null;
		const family = base.modelFamily ? base.modelFamily(model) : 'default';
		const routineAdvisor = (family === 'opus' || family === 'fable') && newWork / Math.max(1, jumps) < 2
			? 'routine turns on an expensive model — a smaller model may stretch quota (estimated)' : null;
		return {
			newWorkPerHour: newWork / hours, cachedRereadPerHour: reread / hours,
			totalPerHour: (newWork + reread) / hours,
			rereadShare: (newWork + reread) > 0 ? reread / (newWork + reread) : 0,
			jumps, routineAdvisor, provenance: 'modelled',
			label: `burn ≈${((newWork + reread) / hours).toFixed(1)}pt/h (${(newWork / hours).toFixed(1)} new work + ${(reread / hours).toFixed(1)} cached re-reads, modelled)`
		};
	}

	/**
	 * Measured per-reply cost from forecast observations (actual %
	 * jump after a send). Replies-left is an estimate from them, and an
	 * expensive-chat flag when this chat's median reply costs >1.8x
	 * the median elsewhere (>=3 samples each). Labelled measured
	 * local history; overlapping sends/other devices can inflate a
	 * delta, so this is attribution, not billing. Replies left uses the
	 * same model and the last week only, like messagesLeftV2.
	 */
	function replyCostStats(observations, usage = null, conversationId = null, model = null) {
		const obs = base.normalizeObservations(observations).filter((o) => o.window === 'session');
		if (obs.length < 3) return null;
		const deltas = obs.map((o) => o.actualPct);
		const med = base.medianOf(deltas);
		const pct = num(usage?.five_hour?.utilization);
		const remaining = pct === null ? null : Math.max(0, 100 - pct);
		const since = Math.max(...obs.map((o) => o.t)) - 7 * 86400000;
		const recent = obs.filter((o) => o.t >= since
			&& (!model || !o.model || base.modelFamily(o.model) === base.modelFamily(model))).map((o) => o.actualPct);
		const left = remaining === null || !base.hasCost(recent) ? null : base.countLeft(remaining, recent);
		const repliesLeft = left && {
			low: left.low, high: left.high, median: Math.floor(left.mid)
		};
		let expensiveChat = null;
		if (conversationId) {
			const here = obs.filter((o) => o.conversationId === conversationId).map((o) => o.actualPct);
			const elsewhere = obs.filter((o) => o.conversationId && o.conversationId !== conversationId).map((o) => o.actualPct);
			if (here.length >= 3 && elsewhere.length >= 3) {
				const hereMed = base.medianOf(here), elseMed = base.medianOf(elsewhere);
				if (elseMed > 0 && hereMed > 1.8 * elseMed) {
					expensiveChat = { hereMedianPct: hereMed, elsewhereMedianPct: elseMed, ratio: hereMed / elseMed,
						label: `this chat's replies cost ~${hereMed.toFixed(1)}% vs ~${elseMed.toFixed(1)}% elsewhere (${(hereMed / elseMed).toFixed(1)}x, measured) — a fresh chat may stretch quota` };
				}
			}
		}
		return {
			samples: obs.length, medianPct: med, lastPct: deltas[deltas.length - 1],
			repliesLeft, expensiveChat, provenance: 'measured',
			label: `last reply +${deltas[deltas.length - 1].toFixed(1)}% session · median +${med.toFixed(1)}% over ${obs.length} replies (measured, local)${repliesLeft ? ` · ~${repliesLeft.low}-${repliesLeft.high} replies left (estimated)` : ''}`
		};
	}

	// Popup/background-only helpers moved from analytics.js for page payload.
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
	// What a learned weekday/hour shape takes; else straight-line.
	const SHAPE_MIN_DAYS = 21, SHAPE_MIN_ACTIVE_DAYS = 10, SHAPE_MIN_RISES = 20;
	/**
	 * Session: decayed burn rate within the current window, from its
	 * known 0% start, including idle time since the last snapshot.
	 * Refuses (nulls) under two intervals or 10 observed minutes.
	 * etaRange is when the band's two ends reach 100%; `late` is null
	 * when the low end does not get there before the reset. `range` is a nominal 80% band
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
		const pts = base.historyPoints(history, 'session').filter((p) => p.t >= startMs && p.t <= nowMs)
			.map((p) => ({ t: p.t, v: p.session }));
		// Usage only rises within a window: a fall by more than half is
		// the reset itself (clocks differ a little), so start after it.
		for (let i = pts.length - 1; i > 0; i--) {
			if (pts[i].v < pts[i - 1].v / 2) { pts.splice(0, i); break; }
		}
		// Burn before the first reading counts: the window opened at 0%.
		if (resetMs && pts.length && pts[0].t > startMs) pts.unshift({ t: startMs, v: 0 });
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
		const costs = base.sessionJumps(history).map((j) => j.jump);
		const unit = (costs.length >= 3 ? base.medianOf(costs) : 1) ** 2;
		const half = remainingH === null ? null
			: Math.max(0.15 * rate.perHour * remainingH, base.Z80 * Math.sqrt(
				Math.max(rate.rateVar, unit / rate.hours ** 2) * remainingH ** 2
				+ Math.max(rate.burstVar, unit / rate.hours) * remainingH));
		const range = projected === null ? null : {
			low: Math.max(pct, Math.min(999, projected - half)),
			high: Math.min(999, pct + rate.perHour * remainingH + half)
		};
		const crossing = (finish) => (finish > 100 ? nowMs + ((100 - pct) / (finish - pct)) * remainingH * 3600000 : null);
		return {
			pct, slopePerHour: slope, projectedFinishPct: projected, etaToLimitMs: eta,
			willHitLimit: !!(eta && resetMs && eta < resetMs), range,
			etaRange: range && pct < 100 && range.high > 100 ? { early: crossing(range.high), late: crossing(range.low) } : null,
			confidence: rate.segments >= 6 ? 'medium' : 'low',
			label: projected === null ? '' : `${Math.round(pct)}% → ~${Math.round(projected)}% by reset`
		};
	}
	/**
	 * Weekday/hour activity weights (mean 1) from positive weekly deltas,
	 * per day of that weekday watched: 25 days hold four Mondays but
	 * only three Fridays.
	 */
	function activityWeights(history) {
		const pts = base.historyPoints(history, 'weekly');
		const byWeekday = Array(7).fill(0), byHour = Array(24).fill(0);
		let total = 0, spanDays = 0, rises = 0;
		const active = new Set();
		if (pts.length >= 2) spanDays = (pts[pts.length - 1].t - pts[0].t) / 86400000;
		for (let i = 1; i < pts.length; i++) {
			const d = pts[i].weekly - pts[i - 1].weekly;
			if (d <= 0 || d > 50) continue;
			const date = new Date((pts[i - 1].t + pts[i].t) / 2); // burned before it was read
			byWeekday[date.getDay()] += d; total += d;
			rises++; active.add(date.toDateString());
			// Old history is thinned to daily points; a day's burn does
			// not belong to the hour its last snapshot happened to land in.
			if (pts[i].t - pts[i - 1].t <= 6 * 3600000) byHour[date.getHours()] += d;
		}
		if (!total) return null;
		const norm = (arr) => { const avg = arr.reduce((a, b) => a + b, 0) / arr.length; return arr.map((v) => (avg ? v / avg : 1)); };
		const watched = Array(7).fill(0);
		for (let t = pts[0].t; t < pts[pts.length - 1].t; t += 3600000) watched[new Date(t).getDay()]++;
		return {
			weekday: norm(byWeekday.map((v, i) => (watched[i] ? v / watched[i] : 0))), hour: norm(byHour),
			spanDays, activeDays: active.size, rises, totalDelta: total
		};
	}
	/**
	 * Weekly: proportional pace + activity-shaped exhaustion (falls back
	 * to straight-line under 3 weeks of history, or too few active days
	 * and readings to have a shape), required rate, resume-at advice,
	 * range, and etaRange as in sessionForecast.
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
		// Weekday and hour are separate effects, so they multiply: a night
		// hour stays near zero on a busy weekday. The floor keeps a
		// never-used hour possible.
		const weightAt = (t) => {
			const d = new Date(t);
			return Math.max(0.05, weights.weekday[d.getDay()] * weights.hour[d.getHours()]);
		};
		const walk = (from, to, visit) => {
			for (let t = from; t < to; t += 3600000) {
				const hours = Math.min(3600000, to - t) / 3600000;
				visit(weightAt(t) * hours, t, hours);
			}
		};
		let useActivity = !!(enough && weights && weights.spanDays >= SHAPE_MIN_DAYS
			&& weights.activeDays >= SHAPE_MIN_ACTIVE_DAYS && weights.rises >= SHAPE_MIN_RISES);
		let weighted = 0;
		if (useActivity) {
			walk(startMs, nowMs, (w) => { weighted += w; });
			// All quiet hours so far: they say little about the busy ones.
			let ahead = 0;
			walk(nowMs, resetMs, (w) => { ahead += w; });
			useActivity = weighted >= (weighted + ahead) * base.MIN_PROJECTION_FRACTION;
		}
		let etaMs = straightEta, projectedFinishPct = enough ? pct * (totalMs / elapsedMs) : null;
		// Pausing from now until X skips the burn due before X; the excess
		// over 100% is what must be skipped, on whichever shape is used.
		let resumeAtMs = null;
		if (straightEta && straightEta < resetMs) {
			resumeAtMs = nowMs + (projectedFinishPct - 100) * elapsedMs / pct;
		}
		if (enough) projectedFinishPct = Math.min(999, projectedFinishPct);
		let burnAhead = null;
		if (useActivity && pct < 100) {
			// Burn follows the learned weekday/hour shape. The base rate is
			// burn per *weighted* hour elapsed, so a busy week so far does
			// not count its own busyness twice. Walks to the reset, noting
			// where 100% is crossed.
			const perWeightedHour = pct / weighted;
			/** Burn from now to the reset; when it first adds up to `target`. */
			burnAhead = (target) => {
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
		// The same band on the burn rate, as times. Null past the reset.
		const crossing = (factor) => {
			if (!(factor > 0)) return null;
			const need = (100 - pct) / factor;
			const at = burnAhead ? burnAhead(need).at : nowMs + need * elapsedMs / pct;
			return at !== null && at < resetMs ? at : null;
		};
		const early = enough && pct < 100 ? crossing(1 + band) : null;
		return {
			pct, expectedPct, deltaPct: pct - expectedPct, projectedFinishPct,
			etaRange: early === null ? null : { early, late: crossing(1 - band) },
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
	function drainAnomaly(history, nowMs = Date.now()) {
		const pts = base.historyPoints(history, 'session');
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

	// Popup/background-only helpers moved from advanced.js for page payload.
	const PROVENANCE = Object.freeze({
		official: 'official', measured: 'measured', estimated: 'estimated',
		modelled: 'modelled', userEntered: 'you entered', local: 'local history'
	});
	function provenanceTag(kind) { return PROVENANCE[kind] || 'estimated'; }
	/** Rows describing where each headline number comes from. */
	function provenanceRows(usage, context = null) {
		const rows = [];
		if (usage?.five_hour) rows.push({ label: 'Session %', provenance: 'official' });
		if (usage?.seven_day) rows.push({ label: 'Weekly %', provenance: 'official' });
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number') continue;
			rows.push({ label: `${b.label || b.key || 'Limit'} %`, provenance: 'official' });
		}
		if (usage?.credits) rows.push({ label: 'Credits', provenance: 'official' });
		if (context?.calibrated) {
			rows.push({ label: 'Context tokens', provenance: context.calibrated.tier === 'measured' ? 'measured' : 'estimated' });
		}
		rows.push({ label: 'Forecasts / pace / messages-left', provenance: 'modelled' });
		rows.push({ label: 'Cache penalty / API-equivalent $', provenance: 'estimated' });
		return rows;
	}
	/** Headline window: weekly when there is no 5h limit (e.g. Ultra). */
	function headlineUsage(usage) {
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		if (binding) return binding;
		return null;
	}
	/** Read a PDF page count locally from raw bytes text (best effort). */
	function pdfPageCountFromText(text) {
		if (typeof text !== 'string') return null;
		const counts = [...text.matchAll(/\/Type\s*\/Page[^s]/g)].length;
		if (counts > 0) return counts;
		const declared = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => parseInt(m[1], 10)).filter((n) => n > 0);
		return declared.length ? Math.max(...declared) : null;
	}
	function dailyBudget(usage, nowMs = Date.now()) {
		const pct = num(usage?.seven_day?.utilization);
		const resetMs = base.parseResetMs ? base.parseResetMs(usage?.seven_day?.resets_at) : null;
		if (pct === null || !resetMs || resetMs <= nowMs) return null;
		const daysLeft = (resetMs - nowMs) / 86400000;
		const remaining = Math.max(0, 100 - pct);
		const perDay = remaining / Math.max(1, daysLeft); // last day: what is left, not a daily rate
		return {
			remainingPct: remaining, daysLeft, perDayPct: perDay,
			label: `weekly budget ≈${perDay.toFixed(1)}%/day for ${daysLeft.toFixed(1)} days to finish at cap (modelled)`
		};
	}
	function profileLabel(profile) {
		return profile?.accountId ? `account ${String(profile.accountId).slice(0, 8)}` : 'account';
	}
	function listProfiles(rawProfiles) {
		if (!rawProfiles || typeof rawProfiles !== 'object') return [];
		return Object.values(rawProfiles)
			.filter((p) => p && p.accountId)
			.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
			.map((p) => ({
				accountId: p.accountId, label: profileLabel(p), updatedAt: p.updatedAt || null,
				sessionPct: num(p.usage?.five_hour?.utilization),
				weeklyPct: num(p.usage?.seven_day?.utilization),
				plan: p.usage?.plan || null,
				historyPoints: Array.isArray(p.history) ? p.history.length : 0
			}));
	}
	function displayPct(pct, settings = {}) {
		if (num(pct) === null) return null;
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings;
		return s.usageDisplay === 'remaining' ? Math.max(0, 100 - pct) : pct;
	}
	function localDayKey(t) { const d = new Date(t); const pad = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
	function attributionBreakdown(history, by = 'model') {
		const pts = base.normalizeHistory ? base.normalizeHistory(history) : [];
		const totals = new Map();
		let total = 0;
		for (let i = 1; i < pts.length; i++) {
			const dWeekly = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null
				? pts[i].weekly - pts[i - 1].weekly : null;
			const dSession = num(pts[i].session) !== null && num(pts[i - 1].session) !== null
				? pts[i].session - pts[i - 1].session : null;
			const delta = dWeekly !== null && dWeekly > 0 && dWeekly < 50 ? dWeekly
				: dSession !== null && dSession > 0 && dSession < 50 ? dSession / 7 : null;
			if (delta === null) continue;
			let key;
			if (by === 'day') key = localDayKey(pts[i].t);
			else if (by === 'conversation') key = pts[i].conversationId || 'unknown chat';
			else if (by === 'project') key = pts[i].project || 'no project';
			else key = pts[i].model ? (base.modelFamily ? base.modelFamily(pts[i].model) : pts[i].model) : 'unknown model';
			totals.set(key, (totals.get(key) || 0) + delta);
			total += delta;
		}
		return {
			by, total,
			rows: [...totals.entries()].map(([key, points]) => ({
				key, points, share: total > 0 ? points / total : 0
			})).sort((a, b) => b.points - a.points)
		};
	}
	function periodComparison(history, nowMs = Date.now()) {
		const pts = base.normalizeHistory ? base.normalizeHistory(history) : [];
		const burnBetween = (fromMs, toMs) => {
			let sum = 0;
			for (let i = 1; i < pts.length; i++) {
				if (pts[i].t < fromMs || pts[i].t > toMs) continue;
				const d = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null
					? pts[i].weekly - pts[i - 1].weekly : null;
				if (d > 0 && d < 50) sum += d;
			}
			return sum;
		};
		const D = 86400000;
		const windows = [7, 30, 90].map((days) => {
			const current = burnBetween(nowMs - days * D, nowMs);
			const previous = burnBetween(nowMs - 2 * days * D, nowMs - days * D);
			return {
				days, current, previous,
				changePct: previous > 0 ? ((current - previous) / previous) * 100 : null,
				hasPrevious: previous > 0
			};
		});
		return { windows, provenance: 'local history' };
	}
	/** Keep only the final measured usage per message id. */
	function dedupeMeasuredUsage(events) {
		const byId = new Map();
		const anonymous = [];
		for (const e of Array.isArray(events) ? events : []) {
			if (!base.isFinalMeasuredUsage(e)) continue;
			const id = e.id || e.message?.id || e.uuid || null;
			const tokens = base.measuredInputTokensFinal(e);
			if (tokens === null) continue;
			if (id) byId.set(id, { id, inputTokens: tokens });
			else anonymous.push({ id: null, inputTokens: tokens });
		}
		return [...byId.values(), ...anonymous];
	}

	// Popup/background-only helpers moved from reliability.js for page payload.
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

	const api = { sessionForecast, activityWeights, weeklyForecast, creditsBurn, drainAnomaly, detectResets, parseHistoryImport, PROVENANCE, provenanceTag, provenanceRows, headlineUsage, pdfPageCountFromText, dailyBudget, profileLabel, listProfiles, displayPct, attributionBreakdown, periodComparison, dedupeMeasuredUsage, workingPace, burnRateSplit, usageHeatmap, advisorTips, replyCostStats, apiEquivalentCost, wasteMath, planFit, expiredHistoryPatch, weekKey, shouldSendWeeklyDigest, weeklyDigest, snapshotExport, BACKUP_KIND, BACKUP_MAX_BYTES, buildBackup, parseBackup, summaryText, diagnosticsText, csvCell, paceVerdictShort, badgeText, badgeColor, crossedThresholds, historyToCsv, historyToJson, trendSummary, detectEvents, attributionSummary, SUPPORTED_LOCALES, resolveLocale, formatPct, perfBudget };
	CC.events = api;
	// Merge into shared so popup/content can use one namespace.
	Object.assign(base, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
