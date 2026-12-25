/**
 * @file tokenizer-loader.js — Lazy o200k_base tokenizer.
 *
 * The vendored tokenizer is ~2MB; parsing it on every claude.ai page
 * load (the old content_scripts entry) taxed startup for a counter
 * that is only needed once a conversation/composer exists. It is now
 * a web_accessible_resource loaded on demand via dynamic import() of
 * the extension URL from the content script's isolated world: the
 * UMD bundle sets globalThis.GPTTokenizer_o200k_base in that world,
 * no eval / Function / blob script (all CSP- or security-hostile),
 * and no extra permission (scripting.executeScript would need one).
 * Evaluating it blocks the main thread, so it only starts at idle in
 * a visible tab. Until then counts use the chars/token fallback below,
 * and main.js recounts once ensureLoadedIdle() resolves true; if
 * import is blocked (older Firefox), the fallback stays, labelled ~.
 * Userscript builds keep their @require copy and skip this loader.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	let loadPromise = null;
	let lastFailureMs = 0;
	let idlePromise = null;

	function getRuntime() {
		return globalThis.browser?.runtime || globalThis.chrome?.runtime || null;
	}

	function isLoaded() {
		return typeof globalThis.GPTTokenizer_o200k_base?.countTokens === 'function';
	}

	/**
	 * Load the tokenizer once. Safe to call repeatedly / concurrently.
	 * @param {string} [reason] - 'conversation' | 'idle' (diagnostics only)
	 * @returns {Promise<boolean>} true when the real tokenizer is ready.
	 */
	function ensureLoaded(reason = 'demand') {
		if (isLoaded()) return Promise.resolve(true);
		if (loadPromise) return loadPromise;
		if (Math.abs(Date.now() - lastFailureMs) < 60000) return Promise.resolve(false);
		const runtime = getRuntime();
		if (!runtime?.getURL) return Promise.resolve(false); // userscript: @require copy or fallback
		const url = runtime.getURL('src/vendor/o200k_base.js');
		loadPromise = import(url)
			.then(() => isLoaded())
			.catch(() => {
				lastFailureMs = Date.now();
				return false;
			})
			.finally(() => { loadPromise = null; });
		void reason;
		return loadPromise;
	}

	/** Run fn now, or when a background tab is first looked at. */
	function whenVisible(fn) {
		if (!globalThis.document?.hidden) { fn(); return; }
		const onChange = () => {
			if (document.hidden) return;
			document.removeEventListener('visibilitychange', onChange);
			fn();
		};
		document.addEventListener('visibilitychange', onChange);
	}

	/** Load during idle time in a visible tab. Resolves like ensureLoaded(). */
	function ensureLoadedIdle() {
		if (isLoaded() || loadPromise) return ensureLoaded('idle');
		idlePromise ??= new Promise((resolve) => {
			const load = () => { idlePromise = null; resolve(ensureLoaded('idle')); };
			whenVisible(() => {
				if (typeof requestIdleCallback === 'function') requestIdleCallback(load, { timeout: 5000 });
				else setTimeout(load, 2000);
			});
		});
		return idlePromise;
	}

	// The tokenizer's time grows with the square of an unbroken run of
	// letters, symbols or spaces: 20,000 CJK letters took over a second.
	// Matching a bounded number of code points cuts such runs into pieces,
	// for at most a token or so of error per cut; other text stays whole.
	const LONG_RUN = /\p{L}{256}|[^\s\p{L}\p{N}]{256}|\s{256}/gu;
	function countReal(text) {
		const { countTokens: count } = globalThis.GPTTokenizer_o200k_base;
		let total = 0;
		let at = 0;
		for (const run of text.matchAll(LONG_RUN)) {
			const end = run.index + run[0].length;
			total += count(text.slice(at, end));
			at = end;
		}
		return total + (at < text.length ? count(at ? text.slice(at) : text) : 0);
	}

	/**
	 * Count tokens: real tokenizer when loaded, else a chars/3.5
	 * estimate (same ratio the pre-send forecast uses) so the UI
	 * shows an approximate count immediately instead of 0/blank.
	 */
	function countTokens(text) {
		if (!text) return 0;
		if (isLoaded()) {
			try {
				return countReal(text);
			} catch { /* fall through to estimate */ }
		}
		return Math.ceil(text.length / 3.5);
	}

	CC.tokenizer = { ensureLoaded, ensureLoadedIdle, isLoaded, countTokens };
})();
