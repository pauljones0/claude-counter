/**
 * @file dom-watch.js — Shared, throttled, scoped DOM watching.
 *
 * All content-script DOM watching (anchor waits, UI re-attach, theme
 * changes, branch indicator) goes through this module:
 *   - each registration gets its own native observer, so the browser
 *     routes records by target/options: page churn never wakes the
 *     theme watcher, and adding or dropping one watcher cannot lose
 *     another's queued records;
 *   - anchor searches share one throttle (at most once per second),
 *     and bursts are ignored outright while a search is queued;
 *   - mutations inside our own UI ([data-cc] roots, incl. the
 *     floating pill host) are ignored, so rendering never retriggers
 *     re-attach checks.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const registrations = new Set(); // {callback, anchorSearch}
	let lastAnchorSearchMs = 0;
	let anchorTimer = null;
	let pendingAnchorCallbacks = new Set();

	function allOwnRoots(nodes) {
		for (const n of nodes || []) {
			if (n?.nodeType !== 1 || !n.closest?.('[data-cc]')) return false;
		}
		return true;
	}

	/** Runs per record during streaming: no allocation, early exits. */
	function isExternalMutation(record) {
		const node = record.target;
		const el = node?.nodeType === 1 ? node : node?.parentElement;
		if (el?.closest?.('[data-cc]')) return false;
		// The page dropping one of our roots is not our own mutation
		// (a root we merely moved is connected again by now).
		for (const n of record.removedNodes || []) {
			if (n.isConnected === false && n.closest?.('[data-cc]')) return true;
		}
		// Pure additions/moves of our own roots count as own.
		if (!record.addedNodes?.length && !record.removedNodes?.length) return true;
		return !(allOwnRoots(record.addedNodes) && allOwnRoots(record.removedNodes));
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
		// abs: a clock set back must not hold searches until it catches up.
		const wait = 1000 - Math.abs(Date.now() - lastAnchorSearchMs);
		if (wait <= 0) {
			if (anchorTimer) { clearTimeout(anchorTimer); anchorTimer = null; }
			runAnchorCallbacks();
		} else if (!anchorTimer) {
			anchorTimer = setTimeout(runAnchorCallbacks, wait);
		}
	}

	function handleRecords(reg, records) {
		if (!registrations.has(reg)) return;
		if (reg.anchorSearch) {
			// A queued search will see the final DOM anyway.
			if (pendingAnchorCallbacks.has(reg.callback)) return;
			if (records.some(isExternalMutation)) scheduleAnchorSearch(reg.callback);
			return;
		}
		const external = records.filter(isExternalMutation);
		if (!external.length) return;
		try { reg.callback(external); } catch { /* isolate watchers */ }
	}

	/**
	 * Register a watcher. anchorSearch=true throttles the callback to
	 * <=1/sec (for querySelector anchor hunts). Returns unobserve().
	 */
	function observe(target, options, callback, { anchorSearch = false } = {}) {
		if (!target || typeof callback !== 'function') return () => {};
		const reg = { callback, anchorSearch };
		const observer = new MutationObserver((records) => handleRecords(reg, records));
		try { observer.observe(target, options); } catch { return () => {}; }
		registrations.add(reg);
		return () => {
			registrations.delete(reg);
			pendingAnchorCallbacks.delete(callback);
			observer.disconnect();
		};
	}

	/**
	 * Wait for the first element matching any selector (throttled).
	 * Resolves null on timeout or when the optional signal aborts.
	 */
	function waitForAny(selectors, timeoutMs = 60000, { signal = null } = {}) {
		if (signal?.aborted) return Promise.resolve(null);
		const existing = CC.queryFirst ? CC.queryFirst(selectors) : null;
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve) => {
			let done = false;
			let unobserve = () => {};
			let timeoutId = null;
			let onAbort = null;
			const finish = (el) => {
				if (done) return;
				done = true;
				unobserve();
				signal?.removeEventListener('abort', onAbort);
				clearTimeout(timeoutId);
				resolve(el);
			};
			unobserve = observe(document.body, { childList: true, subtree: true }, () => {
				const el = CC.queryFirst ? CC.queryFirst(selectors) : null;
				if (el) finish(el);
			}, { anchorSearch: true });
			timeoutId = timeoutMs ? setTimeout(() => finish(null), timeoutMs) : null;
			onAbort = () => finish(null);
			signal?.addEventListener('abort', onAbort);
		});
	}

	CC.domWatch = {
		observe,
		waitForAny,
		/** Diagnostics/tests: live registration count. */
		registrationCount: () => registrations.size
	};
})();
