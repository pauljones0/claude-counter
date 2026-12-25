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
			limits, text: `Page payload ${Math.round(pageBytes / 1024)} KiB (budget ${Math.round(limits.pageBytes / 1024)} KiB); slowest helper ${slowest ? `${slowest.name} ${slowest.ms.toFixed(2)}ms` : 'n/a'} (budget ${limits.helperMs}ms).` };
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

	/**
	 * Rough messages-left from your own history: median positive
	 * session jump between recorded points is a typical message's
	 * cost. Needs >=3 jumps; returns null rather than guessing.
	 */
	function estimateMessagesLeft(rawHistory, usage) {
		const useWeekly = base.windowPct(usage?.five_hour) === null;
		const pct = useWeekly ? base.windowPct(usage?.seven_day) : base.windowPct(usage?.five_hour);
		if (pct === null || pct >= 100) return pct >= 100 ? 0 : null;
		const field = useWeekly ? 'weekly' : 'session';
		const pts = base.normalizeHistory(rawHistory).filter((pt) => pt[field] !== null);
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][field] - pts[i - 1][field];
			// Ignore window resets (big drops) and multi-hour gaps.
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600 * 1000) jumps.push(jump);
		}
		if (jumps.length < 3) return null;
		const median = base.medianOf(jumps);
		return Math.max(0, Math.floor((100 - pct) / median));
	}

	/**
	 * Messages-left as a range, not a point: high uses the median
	 * message cost, low the 90th-percentile cost. A single "~8" claims
	 * precision the jumps don't support. Null when history is too thin.
	 */
	function estimateMessagesRange(rawHistory, usage) {
		const useWeekly = base.windowPct(usage?.five_hour) === null;
		const pct = useWeekly ? base.windowPct(usage?.seven_day) : base.windowPct(usage?.five_hour);
		if (pct === null) return null;
		if (pct >= 100) return { low: 0, high: 0 };
		const field = useWeekly ? 'weekly' : 'session';
		const pts = base.normalizeHistory(rawHistory).filter((pt) => pt[field] !== null);
		const jumps = [];
		for (let i = 1; i < pts.length; i++) {
			const jump = pts[i][field] - pts[i - 1][field];
			if (jump > 0.05 && jump < 50 && pts[i].t - pts[i - 1].t < 6 * 3600 * 1000) jumps.push(jump);
		}
		if (jumps.length < 3) return null;
		const sorted = [...jumps].sort((a, b) => a - b);
		const median = base.medianOf(jumps);
		const p90 = sorted[Math.min(sorted.length - 1, Math.floor(0.9 * sorted.length))];
		const left = 100 - pct;
		return {
			low: Math.max(0, Math.floor(left / p90)),
			high: Math.max(0, Math.floor(left / median))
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
			if (dtH <= 0.01 || dtH >= 6 || d <= 0 || d >= 50) continue;
			const ctx = num(pts[i].contextTokens) || 0;
			// Share of a jump attributable to re-reading existing context:
			// grows with context size, discounted when cache was warm.
			let rereadShare = ctx > 0 ? ctx / (ctx + 20000) : 0.2;
			if (pts[i].cacheWarm) rereadShare *= 0.3;
			rereadShare = Math.min(0.9, rereadShare);
			reread += d * rereadShare;
			newWork += d * (1 - rereadShare);
			hours += dtH; jumps++;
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
	 * delta, so this is attribution, not billing.
	 */
	function replyCostStats(observations, usage = null, conversationId = null) {
		const obs = base.normalizeObservations(observations).filter((o) => o.window === 'session');
		if (obs.length < 3) return null;
		const deltas = obs.map((o) => o.actualPct);
		const med = base.medianOf(deltas);
		const pct = num(usage?.five_hour?.utilization);
		const remaining = pct === null ? null : Math.max(0, 100 - pct);
		const left = remaining === null ? null : base.countLeft(remaining, deltas);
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

	const api = { burnRateSplit, usageHeatmap, advisorTips, replyCostStats, apiEquivalentCost, wasteMath, planFit, expiredHistoryPatch, weekKey, shouldSendWeeklyDigest, weeklyDigest, snapshotExport, BACKUP_KIND, BACKUP_MAX_BYTES, buildBackup, parseBackup, summaryText, diagnosticsText, csvCell, paceVerdictShort, badgeText, badgeColor, crossedThresholds, historyToCsv, historyToJson, trendSummary, estimateMessagesLeft, estimateMessagesRange, detectEvents, attributionSummary, SUPPORTED_LOCALES, resolveLocale, formatPct, perfBudget };
	CC.events = api;
	// Merge into shared so popup/content can use one namespace.
	Object.assign(base, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
