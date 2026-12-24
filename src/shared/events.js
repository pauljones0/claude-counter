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

	const api = { detectEvents, attributionSummary, SUPPORTED_LOCALES, resolveLocale, formatPct, perfBudget };
	CC.events = api;
	// Merge into shared so popup/content can use one namespace.
	Object.assign(base, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
