/**
 * @file bridge-client.js — Content-script side of the page<->extension bridge.
 *
 * Claude Counter needs to intercept fetch() calls that happen in the PAGE
 * context (not the content-script sandbox). This module provides a
 * request/response RPC layer over window.postMessage so the content script
 * can ask the injected bridge (bridge.js) to fetch usage data and
 * conversation trees using the page's origin cookies.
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
		// 128-bit random when available, so responses cannot be forged
		// blind. Not authentication: page scripts can observe the
		// request message, so responses are still untrusted input.
		try {
			const bytes = new Uint8Array(16);
			crypto.getRandomValues(bytes);
			return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
		} catch {
			return `${Date.now()}-${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
		}
	}

	/** Shape check for a successful response, by the kind we asked for. */
	function validResponse(kind, payload) {
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
		if (kind === 'usage') {
			return Number.isInteger(payload.status) && payload.status >= 100 && payload.status <= 599
				&& (payload.body === null || typeof payload.body === 'object');
		}
		return true;
	}

	class BridgeClient {
		constructor() {
			this._pending = new Map();
			this._listeners = new Map();

			window.addEventListener('message', (event) => {
				if (event.source !== window) return;
				if (event.origin !== window.location.origin) return;
				const data = event.data;
				// Runtime validation at the postMessage boundary
				// (shared/reliability.js validateBridgeEvent).
				// Fail closed: no validator, no events. Load order is
				// asserted in core/shared; a missing validator is a
				// broken build, not a reason to trust the page.
				if (!CC.shared?.validateBridgeEvent) return;
				const verdict = CC.shared.validateBridgeEvent(data);
				if (!verdict.ok) return;
				if (data.type !== 'cc:response' && !this._admitEvent(data.type)) return;

				if (data.type === 'cc:response') {
					const { requestId, ok, payload, error } = data;
					const pending = this._pending.get(requestId);
					if (!pending) return;
					this._pending.delete(requestId);
					clearTimeout(pending.timeoutId);
					if (!ok) {
						pending.reject(new Error(typeof error === 'string' && error
							? error.slice(0, 200) : 'Bridge request failed'));
					} else if (!validResponse(pending.kind, payload)) {
						pending.reject(new Error('Malformed bridge response'));
					} else pending.resolve(payload);
					return;
				}

				// Events
				this._emit(data.type, data.payload);
			});
		}

		/** Per-type token bucket for unauthenticated events: a forged
		 * flood cannot amplify into storage writes/notifications. */
		_admitEvent(type) {
			const LIMITS = {
				'cc:message_limit': [2, 2000], // burst, refill ms (persisted writes)
				'cc:measured_usage': [4, 500],
				'cc:conversation': [2, 1000],
				'cc:limit_refused': [2, 5000],
				'cc:generation_start': [4, 500]
			};
			const [burst, refillMs] = LIMITS[type] || [2, 1000];
			const now = Date.now();
			this._buckets = this._buckets || new Map();
			const bucket = this._buckets.get(type) || { tokens: burst, at: now };
			bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) / refillMs);
			bucket.at = now;
			if (bucket.tokens < 1) { this._buckets.set(type, bucket); return false; }
			bucket.tokens -= 1;
			this._buckets.set(type, bucket);
			return true;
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

				this._pending.set(requestId, { kind, resolve, reject, timeoutId });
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

	}

	let bridgeReadyPromise = null;

	/** Inject the page bridge and prove it answers (handshake ping),
	 * with a timeout. Failure clears the cached promise so the next
	 * caller retries instead of awaiting a dead bridge forever. */
	function injectBridgeOnce() {
		if (bridgeReadyPromise) return bridgeReadyPromise;

		const runtime = getRuntime();
		if (!runtime) return Promise.resolve(false);

		const existing = document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID);
		if (existing && existing.src !== runtime.getURL('src/injected/bridge.js')) {
			existing.remove(); // page-planted element, not ours
		}

		bridgeReadyPromise = (async () => {
			if (!document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID)) {
				const loaded = await new Promise((resolve) => {
					const script = document.createElement('script');
					script.id = CC.DOM.BRIDGE_SCRIPT_ID;
					script.src = runtime.getURL('src/injected/bridge.js');
					const timer = setTimeout(() => { script.remove(); resolve(false); }, 5000);
					script.onload = () => { clearTimeout(timer); resolve(true); };
					script.onerror = () => { clearTimeout(timer); script.remove(); resolve(false); };
					(document.head || document.documentElement).appendChild(script);
				});
				if (!loaded) return false;
			}
			const ping = async () => {
				try {
					const pong = await CC.bridge.request('ping', {}, { timeoutMs: 3000 });
					return pong?.bridgeVersion === 1;
				} catch { return false; }
			};
			if (await ping()) return true;
			// Element present but bridge dead (blocked, forged guard
			// flag, stale version): remove and inject fresh once.
			document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID)?.remove();
			const loaded = await new Promise((resolve) => {
				const script = document.createElement('script');
				script.id = CC.DOM.BRIDGE_SCRIPT_ID;
				script.src = runtime.getURL('src/injected/bridge.js');
				const timer = setTimeout(() => { script.remove(); resolve(false); }, 5000);
				script.onload = () => { clearTimeout(timer); resolve(true); };
				script.onerror = () => { clearTimeout(timer); script.remove(); resolve(false); };
				(document.head || document.documentElement).appendChild(script);
			});
			return loaded && ping();
		})().then((ok) => {
			if (!ok) bridgeReadyPromise = null; // retryable
			return ok;
		}).catch(() => {
			bridgeReadyPromise = null; // rejection is retryable too
			return false;
		});

		return bridgeReadyPromise;
	}

	CC.bridge = new BridgeClient();
	CC.injectBridgeOnce = injectBridgeOnce;
})();
