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
			this._buckets = new Map(); // type -> rate-limit tokens
			this._held = new Map(); // type -> latest payload over the rate limit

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
				const verdict = CC.shared.validateBridgeEvent(data, this._pending.get(data?.requestId)?.kind);
				if (!verdict.ok) {
					// A response we refuse to read (e.g. over budget) still
					// settles its request now, not at the timeout.
					if (data?.cc === 'ClaudeCounter' && data.type === 'cc:response') {
						this._settle(data.requestId, false, null, `Invalid bridge response: ${verdict.error}`);
					}
					return;
				}
				if (data.type === 'cc:response') {
					const { requestId, ok, payload, error } = data;
					this._settle(requestId, ok, payload, error);
					return;
				}

				// Events
				if (this._admitEvent(data.type)) {
					this._held.delete(data.type); // superseded
					this._emit(data.type, data.payload);
				} else this._holdLatest(data.type, data.payload);
			});
		}

		_settle(requestId, ok, payload, error) {
			const pending = this._pending.get(requestId);
			if (!pending) return;
			this._pending.delete(requestId);
			clearTimeout(pending.timeoutId);
			if (!ok) {
				const err = new Error(typeof error === 'string' && error
					? error.slice(0, 200) : 'Bridge request failed');
				// HTTP failures say how, so the caller can back off.
				if (Number.isInteger(payload?.status)) err.status = payload.status;
				if (payload?.retryAfterSec > 0) err.retryAfterSec = payload.retryAfterSec;
				pending.reject(err);
			} else if (!validResponse(pending.kind, payload)) {
				pending.reject(new Error('Malformed bridge response'));
			} else pending.resolve(payload);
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
			const bucket = this._buckets.get(type) || { tokens: burst, at: now };
			bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) / refillMs);
			bucket.at = now;
			if (bucket.tokens < 1) { this._buckets.set(type, bucket); return false; }
			bucket.tokens -= 1;
			this._buckets.set(type, bucket);
			return true;
		}

		/** Over the limit, the newest reading matters most (the last frame
		 * of a stream is the final one): deliver it when a token is back. */
		_holdLatest(type, payload) {
			if (!['cc:message_limit', 'cc:measured_usage', 'cc:limit_refused'].includes(type)) return;
			const waiting = this._held.has(type);
			this._held.set(type, payload);
			if (waiting) return;
			const release = () => {
				if (!this._held.has(type)) return;
				if (!this._admitEvent(type)) { setTimeout(release, 500); return; }
				const latest = this._held.get(type);
				this._held.delete(type);
				this._emit(type, latest);
			};
			setTimeout(release, 500);
		}

		_emit(type, payload) {
			const listeners = this._listeners.get(type);
			if (!listeners) return;
			for (const fn of listeners) {
				// One failing listener (sync or async) must not break the
				// others or surface as an unhandled rejection.
				const failed = (err) => console.warn(`Claude Counter ${type} listener`, err);
				try { fn(payload)?.catch?.(failed); } catch (err) { failed(err); }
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

		/**
		 * request(), retried when the bridge's own minimum interval
		 * refuses it: a quick chat/org switch lands inside that interval
		 * and used to lose its fetch. Upstream errors are not retried
		 * here. isCurrent() false abandons a request nobody wants now.
		 */
		async _requestSpaced(kind, payload, { timeoutMs, spacingMs, isCurrent = () => true }) {
			for (let attempt = 1; ; attempt++) {
				try {
					return await this.request(kind, payload, { timeoutMs });
				} catch (err) {
					if (attempt >= 3 || !/Rate limited or replayed/.test(err?.message || '')) throw err;
				}
				await new Promise((resolve) => setTimeout(resolve, spacingMs));
				if (!isCurrent()) throw new Error(`Bridge request superseded (${kind})`);
			}
		}

		// spacingMs sits just above bridge.js MIN_INTERVAL_MS per kind.
		async requestUsage(orgId, { isCurrent } = {}) {
			return this._requestSpaced('usage', { orgId }, { timeoutMs: 15000, spacingMs: 1600, isCurrent });
		}

		async requestConversation(orgId, conversationId, { isCurrent } = {}) {
			return this._requestSpaced('conversation', { orgId, conversationId },
				{ timeoutMs: 20000, spacingMs: 850, isCurrent });
		}

	}

	let bridgeReadyPromise = null;

	/** Append the bridge script element; resolves whether it loaded. */
	function appendBridgeScript(src) {
		return new Promise((resolve) => {
			const script = document.createElement('script');
			script.id = CC.DOM.BRIDGE_SCRIPT_ID;
			script.src = src;
			let timer = null;
			const settle = (loaded) => {
				clearTimeout(timer);
				if (!loaded) script.remove();
				resolve(loaded);
			};
			timer = setTimeout(() => settle(false), 5000);
			script.onload = () => settle(true);
			script.onerror = () => settle(false);
			(document.head || document.documentElement).appendChild(script);
		});
	}

	/** Inject the page bridge and prove it answers (handshake ping),
	 * with a timeout. Failure clears the cached promise so the next
	 * caller retries instead of awaiting a dead bridge forever. */
	function injectBridgeOnce() {
		if (bridgeReadyPromise) return bridgeReadyPromise;

		const runtime = getRuntime();
		if (!runtime) return Promise.resolve(false);

		const src = runtime.getURL('src/injected/bridge.js');
		const existing = document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID);
		if (existing && existing.src !== src) {
			existing.remove(); // page-planted element, not ours
		}

		bridgeReadyPromise = (async () => {
			if (!document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID)) {
				if (!(await appendBridgeScript(src))) return false;
			}
			const ping = async () => {
				try {
					const pong = await CC.bridge.request('ping', {}, { timeoutMs: 3000 });
					return pong?.bridgeVersion === 1;
				} catch { return false; }
			};
			if (await ping()) return true;
			// Element present but nothing answers: the script never ran
			// (blocked, or a page-planted element). Inject fresh once.
			// A page that forges the guard flag still wins: the new
			// script exits on it. That only disables our own bridge.
			document.getElementById(CC.DOM.BRIDGE_SCRIPT_ID)?.remove();
			return (await appendBridgeScript(src)) && ping();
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
