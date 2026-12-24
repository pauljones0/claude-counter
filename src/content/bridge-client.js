/**
 * @file bridge-client.js — Content-script side of the page<->extension bridge.
 *
 * Claude Counter needs to intercept fetch() calls that happen in the PAGE
 * context (not the content-script sandbox). This module provides a
 * request/response RPC layer over window.postMessage so the content script
 * can ask the injected bridge (bridge.js) to fetch usage data, conversation
 * trees, and compute SHA-256 hashes — all using the page's origin cookies.
 *
 * It also exposes an event emitter (bridge.on) so other modules can react
 * to real-time SSE events like message_limit updates and generation starts.
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	/** @returns {object|null} The browser/chrome runtime, or null in userscript mode. */
	function getRuntime() {
		return globalThis.browser?.runtime || globalThis.chrome?.runtime || null;
	}

	function makeRequestId() {
		// Unguessable: the page world can postMessage anything, so a
		// predictable ID would let page scripts forge cc:response
		// messages for in-flight requests. 128-bit random when available.
		try {
			const bytes = new Uint8Array(16);
			crypto.getRandomValues(bytes);
			return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
		} catch {
			return `${Date.now()}-${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
		}
	}

	class BridgeClient {
		constructor() {
			this._pending = new Map();
			this._listeners = new Map();

			window.addEventListener('message', (event) => {
				if (event.source !== window) return;
				if (event.origin && event.origin !== window.location.origin) return;
				const data = event.data;
				// Runtime validation at the postMessage boundary
				// (shared/reliability.js validateBridgeEvent).
				const verdict = CC.shared?.validateBridgeEvent
					? CC.shared.validateBridgeEvent(data)
					: (data && data.cc === 'ClaudeCounter' ? { ok: true } : { ok: false });
				if (!verdict.ok) return;

				if (data.type === 'cc:response') {
					const { requestId, ok, payload, error } = data;
					const pending = this._pending.get(requestId);
					if (!pending) return;
					this._pending.delete(requestId);
					clearTimeout(pending.timeoutId);
					if (ok) pending.resolve(payload);
					else pending.reject(new Error(error || 'Bridge request failed'));
					return;
				}

				// Events
				this._emit(data.type, data.payload);
			});
		}

		_emit(type, payload) {
			const listeners = this._listeners.get(type);
			if (!listeners) return;
			for (const fn of listeners) {
				// One throwing listener must not break the others or
				// escape into the page's message dispatch.
				try { fn(payload); } catch { /* listener isolation */ }
			}
		}

		on(type, fn) {
			if (!this._listeners.has(type)) this._listeners.set(type, new Set());
			this._listeners.get(type).add(fn);
			return () => this._listeners.get(type)?.delete(fn);
		}

		request(kind, payload, { timeoutMs = 10000 } = {}) {
			if (this._pending.size >= 32) return Promise.reject(new Error('Bridge request queue full'));
			const requestId = makeRequestId();
			return new Promise((resolve, reject) => {
				const timeoutId = setTimeout(() => {
					this._pending.delete(requestId);
					reject(new Error(`Bridge request timed out (${kind})`));
				}, timeoutMs);

				this._pending.set(requestId, { resolve, reject, timeoutId });
				window.postMessage(
					{
						cc: 'ClaudeCounter',
						type: 'cc:request',
						requestId,
						kind,
						payload
					},
					window.location.origin
				);
			});
		}

		async requestUsage(orgId) {
			return this.request('usage', { orgId }, { timeoutMs: 15000 });
		}

		async requestConversation(orgId, conversationId) {
			return this.request('conversation', { orgId, conversationId }, { timeoutMs: 20000 });
		}

		async requestHash(text) {
			return this.request('hash', { text }, { timeoutMs: 5000 });
		}
	}

	let bridgeReadyPromise = null;

	function injectBridgeOnce() {
		if (bridgeReadyPromise) return bridgeReadyPromise;

		const runtime = getRuntime();
		if (!runtime) return Promise.resolve(false);

		const existing = document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID);
		if (existing && existing.src === runtime.getURL('src/injected/bridge.js')) {
			return Promise.resolve(true);
		}
		if (existing) existing.remove(); // page-planted element, not ours

		bridgeReadyPromise = new Promise((resolve) => {
			const script = document.createElement('script');
			script.id = CC.DOM.BRIDGE_SCRIPT_ID;
			script.src = runtime.getURL('src/injected/bridge.js');
			script.onload = () => resolve(true);
			script.onerror = () => { bridgeReadyPromise = null; script.remove(); resolve(false); };
			(document.head || document.documentElement).appendChild(script);
		});

		return bridgeReadyPromise;
	}

	CC.bridge = new BridgeClient();
	CC.injectBridgeOnce = injectBridgeOnce;
})();
