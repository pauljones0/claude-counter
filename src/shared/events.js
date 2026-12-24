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
		for (const [key, label] of [['five_hour', 'Session'], ['seven_day', 'Weekly']]) {
			const a = pct(prev, key), b = pct(curr, key);
			if (a === null || b === null) continue;
			const prevReset = resetMs(prev, key);
			if (b + 20 <= a && prevReset && now < prevReset - 5 * 60 * 1000) {
				events.push({ kind: 'possible-free-reset', window: key, severity: 'info',
					text: `${label} usage dropped ${Math.round(a - b)} points before its reset time — possible free reset grant (heuristic).` });
			} else if (b < a - 1 && prevReset && now >= prevReset - 5 * 60 * 1000) {
				events.push({ kind: 'reset', window: key, severity: 'info', text: `${label} limit reset.` });
			}
			if (a < 100 && b >= 100) events.push({ kind: 'limit-hit', window: key, severity: 'warn', text: `${label} limit reached.` });
			const ra = resetMs(prev, key), rb = resetMs(curr, key);
			if (ra && rb && rb - ra > 60 * 60 * 1000 && b >= a - 1) {
				events.push({ kind: 'reset-extended', window: key, severity: 'info',
					text: `${label} reset time moved later — possible Anthropic-side change (heuristic).` });
			}
		}
		for (const m of models(curr)) if (!models(prev).has(m)) {
			events.push({ kind: 'new-model-bucket', severity: 'info', text: `New per-model limit bucket appeared: ${m}.` });
		}
		if (curr?.error?.status === 429 || curr?.status === 429) {
			events.push({ kind: 'rate-limited', severity: 'warn', text: 'claude.ai returned 429 (rate limited). Backing off; this is not your usage limit.' });
		}
		if (typeof curr?.error?.status === 'number' && curr.error.status >= 500) {
			events.push({ kind: 'upstream-error', severity: 'warn', text: `claude.ai returned ${curr.error.status} — possible outage, not your limit.` });
		}
		return events;
	}

	/** Top contributors with share + concentration, from attribution rows. */
	function attributionSummary(rows, limit = 5) {
		const clean = (Array.isArray(rows) ? rows : [])
			.map((r) => ({ label: String(r?.label ?? r?.name ?? 'unknown'), points: Math.max(0, num(r?.points ?? r?.burn ?? r?.value) || 0) }))
			.filter((r) => r.points > 0).sort((a, b) => b.points - a.points);
		const total = clean.reduce((s, r) => s + r.points, 0);
		if (!total) return { total: 0, top: [], concentration: null, text: 'No attributed burn yet.' };
		const top = clean.slice(0, Math.max(1, limit || 5)).map((r) => ({ ...r, share: r.points / total }));
		const topShare = top[0].share;
		return { total, top, concentration: topShare,
			text: `Top: ${top.map((r) => `${r.label} ${Math.round(r.share * 100)}%`).join(' · ')}${topShare >= 0.6 ? ' — one source dominates; a fresh chat/model switch there moves the needle most.' : ''}` };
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
	function weeklyDigest(history, usage = null, nowMs = Date.now()) {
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

	const api = { weekKey, shouldSendWeeklyDigest, weeklyDigest, snapshotExport, csvCell, paceVerdictShort, badgeText, badgeColor, crossedThresholds, historyToCsv, historyToJson, trendSummary, estimateMessagesLeft, estimateMessagesRange, detectEvents, attributionSummary, SUPPORTED_LOCALES, resolveLocale, formatPct, perfBudget };
	CC.events = api;
	// Merge into shared so popup/content can use one namespace.
	Object.assign(base, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
