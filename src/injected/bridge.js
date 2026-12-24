/**
 * @file bridge.js — Injected into the PAGE context (not the content-script sandbox).
 *
 * This script runs as a <script> tag on claude.ai so it can:
 *   1. Wrap window.fetch BEFORE any framework caches it, letting us
 *      intercept SSE streams (for message_limit events) and conversation
 *      tree fetches (for token counting) without breaking claude.ai.
 *   2. Wrap history.pushState/replaceState to fire cc:urlchange events,
 *      since claude.ai is a SPA and doesn't trigger normal navigation.
 *   3. Handle RPC requests from the content script (via postMessage)
 *      to fetch /usage data and compute SHA-256 hashes — operations
 *      that need the page's origin cookies or crypto.subtle access.
 *
 * Communication protocol:
 *   Content script -> bridge:  { cc: 'ClaudeCounter', type: 'cc:request', requestId, kind, payload }
 *   Bridge -> content script:  { cc: 'ClaudeCounter', type: 'cc:response', requestId, ok, payload, error }
 *   Bridge -> content script:  { cc: 'ClaudeCounter', type: 'cc:*', payload }  (events)
 */
(() => {
	'use strict';

	const CC_MARKER = 'ClaudeCounter';

	// Capture original fetch before anyone else can wrap it
	const originalFetch = window.fetch;

	// Wrap history methods early to detect SPA navigation (before frameworks cache them)
	const originalPushState = history.pushState.bind(history);
	const originalReplaceState = history.replaceState.bind(history);

	history.pushState = function (...args) {
		const result = originalPushState(...args);
		window.dispatchEvent(new CustomEvent('cc:urlchange'));
		return result;
	};

	history.replaceState = function (...args) {
		const result = originalReplaceState(...args);
		window.dispatchEvent(new CustomEvent('cc:urlchange'));
		return result;
	};

	window.fetch = async (...args) => {
		const url = toAbsoluteUrl(args[0]);
		const opts = args[1] || {};
		const method = String(opts.method || (args[0] instanceof Request ? args[0].method : 'GET')).toUpperCase();
		const sameOrigin = url.startsWith('https://claude.ai/');

		// Detect generation start (completion requests, claude.ai only)
		if (sameOrigin && method === 'POST' && (url.includes('/completion') || url.includes('/retry_completion'))) {
			post('cc:generation_start', {});
		}

		const response = await originalFetch.apply(window, args);

		const contentType = response.headers.get('content-type') || '';
		if (sameOrigin && contentType.includes('event-stream')) {
			handleEventStream(response);
		}

		// Catch conversation tree fetches
		if (url && url.includes('/chat_conversations/') && url.includes('tree=')) {
			const meta = getConversationMeta(url);
			if (meta) {
				handleConversationResponse(meta, response);
			}
		}

		return response;
	};

	function post(type, payload) {
		window.postMessage({ cc: CC_MARKER, type, payload }, window.location.origin);
	}

	function postResponse(requestId, ok, payload, error) {
		window.postMessage(
			{
				cc: CC_MARKER,
				type: 'cc:response',
				requestId,
				ok,
				payload,
				error
			},
			window.location.origin
		);
	}

	function toAbsoluteUrl(input) {
		if (typeof input === 'string') {
			if (input.startsWith('/')) return `https://claude.ai${input}`;
			return input;
		}
		if (input instanceof URL) return input.href;
		if (input instanceof Request) return input.url;
		return '';
	}

	function getConversationMeta(url) {
		// /api/organizations/{orgId}/chat_conversations/{conversationId}
		const match = url.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)/);
		return match ? { orgId: match[1], conversationId: match[2] } : null;
	}

	async function handleConversationResponse({ orgId, conversationId }, response) {
		if (!response.ok) return; // error body is not a conversation
		try {
			const cloned = response.clone();
			const data = await cloned.json();
			post('cc:conversation', { orgId, conversationId, data });
		} catch {
			// ignore parse failures
		}
	}

	async function handleEventStream(response) {
		try {
			const cloned = response.clone();
			const reader = cloned.body?.getReader?.();
			if (!reader) return;
			const decoder = new TextDecoder();
			let buffer = '';
			let dataLines = [];
			const flushEvent = () => {
				if (!dataLines.length) return;
				const raw = dataLines.join('\n').trim();
				dataLines = [];
				if (raw) handleSseData(raw);
			};
			function handleSseData(raw) {
					try {
						const json = JSON.parse(raw);
						// Tolerate compressed frames ({t:'ml',ml:{...}},
						// {type:'limit',limit:{...}}, bare windows/limits).
						const limit = json?.message_limit || json?.ml || json?.limit || json?.usage_limit
							|| ((json?.windows || Array.isArray(json?.limits)) ? json : null);
						if (limit && (limit.windows || limit.limits || limit.five_hour || limit.seven_day)) {
							post('cc:message_limit', limit);
						}
						const errType = String(json?.error?.type ?? json?.type ?? '').toLowerCase();
						if (/rate_?limit|limit_?refused|usage_?limit|quota/.test(errType) || json?.error?.resets_at) {
							post('cc:limit_refused', { error: json.error || json, status: null });
						}
						if (json?.usage?.input_tokens || json?.message?.usage?.input_tokens) {
							post('cc:measured_usage', json.usage || json.message.usage);
						}
					} catch {
						// ignore
					}
			}
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				if (buffer.length > 1048576) buffer = buffer.slice(-1048576); // cap runaway line
				if (dataLines.length > 4096) dataLines = dataLines.slice(-4096); // cap runaway event
				const lines = buffer.split(/\r\n|\r|\n/);
				buffer = lines.pop() || '';
				for (const line of lines) {
					if (line === '') { flushEvent(); continue; }
					if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
				}
			}
			buffer += decoder.decode(); // flush decoder at EOF
			if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).trim());
			flushEvent();
		} catch {
			// best-effort; don't break claude.ai
		}
	}

	/**
	 * @typedef {Object} BridgeRequest
	 * @property {'ClaudeCounter'} cc
	 * @property {'cc:request'} type
	 * @property {string} requestId
	 * @property {'usage'|'conversation'|'hash'} kind
	 * @property {Object} payload
	 * Runtime mirror of shared/reliability.js validateBridgeRequest
	 * (the page world cannot load extension shared code). Keep in sync.
	 */
	const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
	function validateRequest(data) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
		if (data.cc !== CC_MARKER || data.type !== 'cc:request') return null;
		if (typeof data.requestId !== 'string' || data.requestId.length > 128) return null;
		if (!['usage', 'conversation', 'hash'].includes(data.kind)) return null;
		const payload = data.payload;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
		if (data.kind === 'usage' && !ID_RE.test(String(payload.orgId || ''))) return null;
		if (data.kind === 'conversation'
			&& (!ID_RE.test(String(payload.orgId || '')) || !ID_RE.test(String(payload.conversationId || '')))) return null;
		if (data.kind === 'hash' && (typeof payload.text !== 'string' || payload.text.length > 2000000)) return null;
		return data;
	}

	/** fetch + JSON body under one hard timeout (headers alone
	 * resolving used to let a hung body outlive the client timeout). */
	async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 10000) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await originalFetch(url, { ...opts, signal: controller.signal });
			const json = await res.json().catch(() => null);
			return { res, json };
		} finally {
			clearTimeout(timer);
		}
	}

	// Trust boundary: any page script can post cc:request. The bridge
	// only ever fetches two fixed claude.ai endpoints with validated
	// IDs (no arbitrary URL/credentials exfiltration), but replayed or
	// flooded requests could hammer those endpoints with the user's
	// cookies — dedupe requestIds and rate-limit per kind.
	const seenRequestIds = new Map(); // requestId -> expiry ms
	const lastRequestAt = { usage: 0, conversation: 0, hash: 0 };
	const MIN_INTERVAL_MS = { usage: 1500, conversation: 750, hash: 100 };
	function admitRequest(data) {
		const now = Date.now();
		for (const [id, exp] of seenRequestIds) if (exp < now) seenRequestIds.delete(id);
		if (seenRequestIds.has(data.requestId)) return false;
		if (now - (lastRequestAt[data.kind] || 0) < MIN_INTERVAL_MS[data.kind]) return false;
		seenRequestIds.set(data.requestId, now + 60000);
		if (seenRequestIds.size > 256) seenRequestIds.delete(seenRequestIds.keys().next().value);
		lastRequestAt[data.kind] = now;
		return true;
	}

	window.addEventListener('message', async (event) => {
		if (event.source !== window) return;
		if (event.origin && event.origin !== window.location.origin) return;
		const data = validateRequest(event.data);
		if (!data) return;
		if (!admitRequest(data)) {
			postResponse(data.requestId, false, null, 'Rate limited or replayed bridge request');
			return;
		}

		const { requestId, kind, payload } = data;
		try {
			if (kind === 'hash') {
				const text = typeof payload?.text === 'string' ? payload.text : '';
				if (!text || !crypto?.subtle?.digest) {
					postResponse(requestId, false, null, 'Hash unavailable');
					return;
				}
				const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
				const bytes = new Uint8Array(buffer);
				const hash = Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
				postResponse(requestId, true, { hash }, null);
				return;
			}

			if (kind === 'usage') {
				const orgId = payload?.orgId;
				if (!orgId) throw new Error('Missing orgId');
				const { res, json } = await fetchJsonWithTimeout(`https://claude.ai/api/organizations/${orgId}/usage`, {
					method: 'GET',
					credentials: 'include'
				});
				const retryAfter = Number(res.headers.get('retry-after')) || null;
				postResponse(requestId, true, { status: res.status, body: json, retryAfterSec: retryAfter }, null);
				return;
			}

			if (kind === 'conversation') {
				const orgId = payload?.orgId;
				const conversationId = payload?.conversationId;
				if (!orgId || !conversationId) throw new Error('Missing orgId/conversationId');

				const url = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages&render_all_tools=true`;
				const { res, json } = await fetchJsonWithTimeout(url, {
					method: 'GET',
					credentials: 'include'
				}, 20000);
				if (!res.ok) throw new Error(`Conversation fetch ${res.status}`);
				if (!json) throw new Error('Conversation fetch: bad JSON');
				post('cc:conversation', { orgId, conversationId, data: json });
				postResponse(requestId, true, json, null);
				return;
			}

			throw new Error(`Unknown request kind: ${kind}`);
		} catch (e) {
			postResponse(requestId, false, null, e?.message || String(e));
		}
	});
})();
