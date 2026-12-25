/**
 * @file core.js — First-loaded shared primitives. Every other shared
 * module takes num/clamp100/median/quantile/isId from here instead of
 * copy-pasting them, and asserts its dependencies at load so a wrong
 * script order fails loudly instead of silently degrading parsing.
 *
 * Load order (every manifest, popup, background, tests):
 * core -> usage -> i18n -> analytics -> advanced -> reliability -> storage -> transfer -> events
 * (claude.ai pages stop at storage; elsewhere i18n-extension follows i18n)
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const shared = (CC.shared = CC.shared || {});

	const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	const clamp100 = (v) => Math.max(0, Math.min(100, v));
	/** True median: averages the middle pair on even-sized samples. */
	const median = (a) => {
		if (!a.length) return null;
		const s = [...a].sort((x, y) => x - y);
		const mid = s.length >> 1;
		return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
	};
	const quantile = (a, q) => {
		if (!a.length) return null;
		const s = [...a].sort((x, y) => x - y);
		return s[Math.min(s.length - 1, Math.floor(q * s.length))];
	};
	/** Persisted/displayed strings from payloads are always bounded. */
	const sliceStr = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : v);

	/** One bounded line without control characters; null if empty. */
	const cleanText = (v, max) => (typeof v === 'string'
		? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) || null : null);

	/** Organization and conversation IDs. The page-world bridge cannot
	 * load this file and keeps its own copy (parity-tested). No String()
	 * coercion: ['a'] would pass, {toString: 1} would throw. */
	const ID_MAX_CHARS = 128;
	const ID_RE = /^[A-Za-z0-9_-]+$/;
	const isId = (v) => typeof v === 'string' && v.length <= ID_MAX_CHARS && ID_RE.test(v);

	/** Throw at load if an earlier shared module is missing. */
	function assertDeps(file, names) {
		const missing = names.filter((n) => shared[n] === undefined);
		if (missing.length) {
			throw new Error(`ClaudeCounter ${file} loaded before: ${missing.join(', ')}`);
		}
	}

	shared.core = Object.freeze({ num, clamp100, median, quantile, sliceStr, cleanText, ID_MAX_CHARS, isId, assertDeps });
	if (typeof module !== 'undefined' && module.exports) module.exports = shared;
})();
