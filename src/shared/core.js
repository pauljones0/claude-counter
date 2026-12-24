/**
 * @file core.js — First-loaded shared primitives. Every other shared
 * module takes num/clamp100/median/quantile from here instead of
 * copy-pasting them, and asserts its dependencies at load so a wrong
 * script order fails loudly instead of silently degrading parsing.
 *
 * Load order (every manifest, popup, background, tests):
 * core -> usage -> i18n -> analytics -> advanced -> reliability -> storage -> events
 * (i18n-extension follows i18n everywhere except claude.ai pages)
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const shared = (CC.shared = CC.shared || {});

	const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	const clamp100 = (v) => Math.max(0, Math.min(100, v));
	const median = (a) => {
		if (!a.length) return null;
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	const quantile = (a, q) => {
		if (!a.length) return null;
		const s = [...a].sort((x, y) => x - y);
		return s[Math.min(s.length - 1, Math.floor(q * s.length))];
	};
	/** Persisted/displayed strings from payloads are always bounded. */
	const sliceStr = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : v);

	/** Throw at load if an earlier shared module is missing. */
	function assertDeps(file, names) {
		const missing = names.filter((n) => shared[n] === undefined);
		if (missing.length) {
			throw new Error(`ClaudeCounter ${file} loaded before: ${missing.join(', ')}`);
		}
	}

	shared.core = Object.freeze({ num, clamp100, median, quantile, sliceStr, assertDeps });
	if (typeof module !== 'undefined' && module.exports) module.exports = shared;
})();
