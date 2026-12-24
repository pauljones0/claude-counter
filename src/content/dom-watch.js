/**
 * @file dom-watch.js — One throttled, scoped MutationObserver.
 *
 * All content-script DOM watching (anchor waits, UI re-attach, theme
 * changes, branch indicator) goes through this single observer
 * instead of each module spinning up its own on document.body:
 *   - anchor searches run at most once per second, however chatty
 *     claude.ai's SPA is;
 *   - mutations inside our own UI ([data-cc] roots, incl. the
 *     floating pill host) are ignored, so rendering never retriggers
 *     re-attach checks;
 *   - registrations name their own target (main/composer container
 *     when known, documentElement for theme), so observation narrows
 *     once anchors are found and widens only while searching.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const registrations = new Set(); // {target, options, callback, anchorSearch}
	let observer = null;
	let lastAnchorSearchMs = 0;
	let anchorTimer = null;
	let pendingAnchorCallbacks = new Set();

	function isOwnMutation(record) {
		const node = record.target;
		const el = node?.nodeType === 1 ? node : node?.parentElement;
		if (el?.closest?.('[data-cc]')) return true;
		// Pure additions/removals of our own roots also count as own.
		const touched = [...(record.addedNodes || []), ...(record.removedNodes || [])];
		return touched.length > 0 && touched.every((n) => n?.nodeType === 1
			&& (n.hasAttribute?.('data-cc') || n.closest?.('[data-cc]')));
	}

	function runAnchorCallbacks() {
		anchorTimer = null;
		lastAnchorSearchMs = Date.now();
		const callbacks = [...pendingAnchorCallbacks];
		pendingAnchorCallbacks = new Set();
		for (const cb of callbacks) {
			try { cb(); } catch { /* one watcher must not kill the rest */ }
		}
	}

	function scheduleAnchorSearch(callback) {
		pendingAnchorCallbacks.add(callback);
		const wait = 1000 - (Date.now() - lastAnchorSearchMs);
		if (wait <= 0) {
			if (anchorTimer) { clearTimeout(anchorTimer); anchorTimer = null; }
			runAnchorCallbacks();
		} else if (!anchorTimer) {
			anchorTimer = setTimeout(runAnchorCallbacks, wait);
		}
	}

	function handleRecords(records) {
		const external = records.filter((r) => !isOwnMutation(r));
		if (!external.length) return;
		for (const reg of [...registrations]) {
			const relevant = external.some((r) => reg.target === r.target
				|| reg.target.contains?.(r.target));
			if (!relevant) continue;
			if (reg.anchorSearch) scheduleAnchorSearch(reg.callback);
			else {
				try { reg.callback(external); } catch { /* isolate watchers */ }
			}
		}
	}

	function rebuildObserver() {
		if (observer) observer.disconnect();
		if (!registrations.size) { observer = null; return; }
		observer = new MutationObserver(handleRecords);
		for (const reg of registrations) {
			try { observer.observe(reg.target, reg.options); } catch { /* detached target */ }
		}
	}

	/**
	 * Register a watcher. anchorSearch=true throttles the callback to
	 * <=1/sec (for querySelector anchor hunts). Returns unobserve().
	 */
	function observe(target, options, callback, { anchorSearch = false } = {}) {
		if (!target || typeof callback !== 'function') return () => {};
		const reg = { target, options, callback, anchorSearch };
		registrations.add(reg);
		rebuildObserver();
		return () => {
			registrations.delete(reg);
			pendingAnchorCallbacks.delete(callback);
			rebuildObserver();
		};
	}

	/** Wait for the first element matching any selector (throttled). */
	function waitForAny(selectors, timeoutMs = 60000) {
		const existing = CC.queryFirst ? CC.queryFirst(selectors) : null;
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve) => {
			let done = false;
			let unobserve = () => {};
			let timeoutId = null;
			const finish = (el) => {
				if (done) return;
				done = true;
				unobserve();
				clearTimeout(timeoutId);
				resolve(el);
			};
			unobserve = observe(document.body, { childList: true, subtree: true }, () => {
				const el = CC.queryFirst ? CC.queryFirst(selectors) : null;
				if (el) finish(el);
			}, { anchorSearch: true });
			timeoutId = timeoutMs ? setTimeout(() => finish(null), timeoutMs) : null;
		});
	}

	CC.domWatch = {
		observe,
		waitForAny,
		/** Diagnostics/tests: live registration count. */
		registrationCount: () => registrations.size
	};
})();
