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
 *      to fetch /usage and conversation data — operations that need
 *      the page's origin cookies.
 *
 * Communication protocol:
 *   Content script -> bridge:  { cc: 'ClaudeCounter', type: 'cc:request', requestId, kind, payload }
 *   Bridge -> content script:  { cc: 'ClaudeCounter', type: 'cc:response', requestId, ok, payload, error }
 *   Bridge -> content script:  { cc: 'ClaudeCounter', type: 'cc:*', payload }  (events)
 */
(() => {
	'use strict';

	// Double-injection guard: extension reload/reinjection must not
	// stack duplicate fetch wrappers or RPC responders.
	if (window.__claudeCounterBridgeV1) return;
	// Non-enumerable: the guard is the bridge's only global.
	Object.defineProperty(window, '__claudeCounterBridgeV1', { value: true });

	const CC_MARKER = 'ClaudeCounter';
	// Byte budgets at the trust boundary: a hostile or broken page
	// payload must never make us clone/parse/postMessage unbounded data.
	const MAX_SSE_EVENT_BYTES = 262144;
	const MAX_USAGE_BYTES = 1048576;
	const MAX_CONVERSATION_BYTES = 16777216;
	const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
	const isId = (v) => typeof v === 'string' && ID_RE.test(v);

	// Capture original fetch before anyone else can wrap it
	const originalFetch = window.fetch;

	// Wrap history methods early to detect SPA navigation (before frameworks cache them)
	const originalPushState = history.pushState.bind(history);
	const originalReplaceState = history.replaceState.bind(history);

	// Fail-open: an interceptor must never break the host page.
	history.pushState = function (...args) {
		const result = originalPushState(...args);
		try { window.dispatchEvent(new CustomEvent('cc:urlchange')); } catch { /* host first */ }
		return result;
	};

	history.replaceState = function (...args) {
		const result = originalReplaceState(...args);
		try { window.dispatchEvent(new CustomEvent('cc:urlchange')); } catch { /* host first */ }
		return result;
	};

	window.fetch = async (...args) => {
		const url = toAbsoluteUrl(args[0]);
		const opts = args[1] || {};
		const method = String(opts.method || (args[0] instanceof Request ? args[0].method : 'GET')).toUpperCase();
		const sameOrigin = url.startsWith('https://claude.ai/');

		const isCompletion = sameOrigin && (url.includes('/completion') || url.includes('/retry_completion'));

		// Detect generation start (completion requests, claude.ai only)
		if (isCompletion && method === 'POST') {
			try { post('cc:generation_start', {}); } catch { /* host first */ }
		}

		// Registered before the reply, so our own request for the same
		// chat waits for this download instead of repeating it.
		const treeMeta = method === 'GET' && url.includes('/chat_conversations/') && url.includes('tree=')
			? getConversationMeta(url) : null;
		const shareTree = treeMeta ? trackPageTree(treeMeta) : null;

		let response;
		try {
			response = await originalFetch.apply(window, args);
		} catch (err) {
			shareTree?.(null);
			throw err;
		}

		const contentType = response.headers.get('content-type') || '';
		// Only completion streams carry message_limit; teeing every
		// event-stream on the origin wastes CPU and connection.
		if (isCompletion && contentType.includes('event-stream')) {
			handleEventStream(response, chatFromUrl(url));
		} else if (isCompletion && method === 'POST' && response.status >= 400 && response.status < 500) {
			// A message refused before any stream starts: plain JSON.
			handleRefusedMessage(response, chatFromUrl(url).orgId);
		}

		// Catch conversation tree fetches
		if (treeMeta) handleConversationResponse(treeMeta, response, shareTree);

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

	/** Resolved by the URL parser, as fetch does: `//host/x` and
	 * `/\host/x` name another site, not a claude.ai path. */
	function toAbsoluteUrl(input) {
		if (typeof input === 'string') {
			try { return new URL(input, 'https://claude.ai/').href; } catch { return ''; }
		}
		if (input instanceof URL) return input.href;
		if (input instanceof Request) return input.url;
		return '';
	}

	/** The account and chat a request was made for; null when unknown. */
	function chatFromUrl(url) {
		const [, orgId, conversationId] = url
			.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/?#]+)(?:\/chat_conversations\/([^/?#]+))?/) || [];
		return { orgId: isId(orgId) ? orgId : null, conversationId: isId(conversationId) ? conversationId : null };
	}

	/** Does this error body say a usage limit was hit? */
	function isLimitError(json) {
		const type = String(json?.error?.type ?? json?.type ?? '').toLowerCase();
		return /rate_?limit|limit_?refused|usage_?limit|quota/.test(type) || !!json?.error?.resets_at;
	}

	function getConversationMeta(url) {
		// /api/organizations/{orgId}/chat_conversations/{conversationId}
		const match = url.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)/);
		return match ? { orgId: match[1], conversationId: match[2] } : null;
	}

	/** Read a response body as JSON with a hard byte cap (streaming,
	 * so an oversized body is abandoned, not buffered whole). */
	async function readJsonCapped(response, maxBytes) {
		// Abandoned bodies are cancelled so an unread clone does not
		// buffer. Never awaited: cancelling one branch of a cloned
		// body only settles once the page's branch is cancelled too.
		const abandon = (stream) => {
			try { stream?.cancel?.()?.catch?.(() => {}); } catch { /* gone */ }
			return null;
		};
		const declared = Number(response.headers.get('content-length'));
		if (Number.isFinite(declared) && declared > maxBytes) return abandon(response.body);
		const reader = response.body?.getReader?.();
		if (!reader) {
			const text = await response.text();
			return text.length > maxBytes ? null : JSON.parse(text);
		}
		const decoder = new TextDecoder();
		let text = '';
		let bytes = 0;
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) return abandon(reader);
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return JSON.parse(text);
	}

	/** The page's latest tree download. Dropped soon after it lands:
	 * a tree can be many MB. */
	const PAGE_TREE_KEEP_MS = 5000;
	const PAGE_TREE_START_MS = 400; // a navigation is announced before its fetch
	const PAGE_TREE_WAIT_MS = 10000;
	let pageTree = null;
	const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	/** Returns settle(tree or null): did a waiting request take it? */
	function trackPageTree(meta) {
		const entry = { ...meta, tree: null, claimed: false };
		let settle;
		entry.tree = new Promise((resolve) => { settle = resolve; });
		pageTree = entry;
		return (data) => {
			settle(data);
			const drop = () => { if (pageTree === entry) pageTree = null; };
			if (data) setTimeout(drop, PAGE_TREE_KEEP_MS); else drop();
			return !!data && entry.claimed;
		};
	}

	/** The tree the page itself is loading or just loaded, or null. */
	async function takePageTree({ orgId, conversationId }) {
		const find = () => (pageTree?.orgId === orgId && pageTree.conversationId === conversationId ? pageTree : null);
		if (!find()) await wait(PAGE_TREE_START_MS);
		const entry = find();
		if (!entry) return null;
		entry.claimed = true; // the reply carries it: no event as well
		const tree = await Promise.race([entry.tree, wait(PAGE_TREE_WAIT_MS)]);
		if (!tree) entry.claimed = false; // too slow: let the event deliver it
		return tree || null;
	}

	async function handleConversationResponse({ orgId, conversationId }, response, shareTree) {
		let data = null;
		try {
			// An error body is not a conversation.
			if (response.ok) data = await readJsonCapped(response.clone(), MAX_CONVERSATION_BYTES);
		} catch {
			// ignore parse failures
		}
		if (!shareTree(data) && data) post('cc:conversation', { orgId, conversationId, data });
	}

	/** Anything handleSseData() acts on contains one of these. Nearly
	 * every frame is a text delta: skip those without parsing. */
	const SSE_HINT_RE = /limit|"ml"|windows|error|quota|input_tokens/i;

		async function handleRefusedMessage(response, orgId) {
		const { status } = response;
		let json = null;
		try { json = await readJsonCapped(response.clone(), MAX_SSE_EVENT_BYTES); } catch { /* not JSON */ }
		if (status !== 429 && !isLimitError(json)) return;
		post('cc:limit_refused', { error: json?.error || json || {}, status, orgId });
	}

	async function handleEventStream(response, { orgId, conversationId }) {
		try {
			const cloned = response.clone();
			const reader = cloned.body?.getReader?.();
			if (!reader) return;
			const decoder = new TextDecoder();
			let buffer = '';
			let dataLines = [];
			let dataBytes = 0;
			const flushEvent = () => {
				if (!dataLines.length) return;
				const raw = dataBytes > MAX_SSE_EVENT_BYTES ? '' : dataLines.join('\n').trim();
				dataLines = [];
				dataBytes = 0;
				if (raw) handleSseData(raw);
			};
			function handleSseData(raw) {
					if (!SSE_HINT_RE.test(raw)) return;
					try {
						const json = JSON.parse(raw);
						// Tolerate compressed frames ({t:'ml',ml:{...}},
						// {type:'limit',limit:{...}}, bare windows/limits).
						const limit = json?.message_limit || json?.ml || json?.limit || json?.usage_limit
							|| ((json?.windows || Array.isArray(json?.limits)) ? json : null);
						if (limit && (limit.windows || limit.limits || limit.five_hour || limit.seven_day)) {
							post('cc:message_limit', { ...limit, orgId });
						}
						if (isLimitError(json)) {
							post('cc:limit_refused', { error: json.error || json, status: null, orgId });
						}
						if (json?.usage?.input_tokens || json?.message?.usage?.input_tokens) {
							post('cc:measured_usage', { ...(json.usage || json.message.usage), orgId, conversationId });
						}
					} catch {
						// ignore
					}
			}
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				if (dataLines.length > 4096) { dataLines = []; dataBytes = 0; } // drop runaway event
				// A CR ending the chunk stays in the buffer: its LF may be
				// next, and CR + LF read apart would end the event early.
				const lines = buffer.split(/\r\n|\n|\r(?!$)/);
				buffer = lines.pop() || '';
				// Only the unfinished line counts: one large chunk may
				// hold many complete, valid events.
				if (buffer.length > MAX_SSE_EVENT_BYTES) buffer = '';
				for (const line of lines) {
					if (line === '') { flushEvent(); continue; }
					if (line.startsWith('data:')) {
						const chunk = line.slice(5).trim();
						dataBytes += chunk.length;
						if (dataBytes <= MAX_SSE_EVENT_BYTES) dataLines.push(chunk);
					}
				}
			}
			buffer += decoder.decode(); // flush decoder at EOF
			if (buffer.startsWith('data:') && buffer.length <= MAX_SSE_EVENT_BYTES) {
				dataLines.push(buffer.slice(5).trim());
			}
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
	 * @property {'usage'|'conversation'|'ping'} kind
	 * @property {Object} payload
	 * Runtime mirror of shared/reliability.js validateBridgeRequest
	 * (the page world cannot load extension shared code). A parity
	 * test runs both over the same requests.
	 */
	function validateRequest(data) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
		if (data.cc !== CC_MARKER || data.type !== 'cc:request') return null;
		if (typeof data.requestId !== 'string' || data.requestId.length > 128) return null;
		if (!['usage', 'conversation', 'ping'].includes(data.kind)) return null;
		const payload = data.payload;
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
		if (data.kind === 'usage' && !isId(payload.orgId)) return null;
		if (data.kind === 'conversation'
			&& (!isId(payload.orgId) || !isId(payload.conversationId))) return null;
		return data;
	}

	/** fetch + JSON body under one hard timeout (headers alone
	 * resolving used to let a hung body outlive the client timeout). */
	async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 10000, maxBytes = MAX_USAGE_BYTES) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const res = await originalFetch(url, { ...opts, signal: controller.signal });
			let json = null;
			let bodyError = false;
			try {
				json = await readJsonCapped(res, maxBytes);
				if (json === null && res.ok) bodyError = true; // oversized/unparseable
			} catch { bodyError = true; }
			return { res, json, bodyError };
		} finally {
			clearTimeout(timer);
		}
	}

	/** Retry-After as seconds: a number or an HTTP date. Null if absent,
	 * unreadable, or already past. */
	function retryAfterSeconds(res) {
		const value = res.headers.get('retry-after');
		if (!value) return null;
		const seconds = Number(value);
		const wait = Number.isFinite(seconds) ? seconds : Math.ceil((Date.parse(value) - Date.now()) / 1000);
		return wait > 0 ? wait : null;
	}

	// Trust boundary: any page script can post cc:request. The bridge
	// only ever fetches two fixed claude.ai endpoints with validated
	// IDs (no arbitrary URL/credentials exfiltration), but replayed or
	// flooded requests could hammer those endpoints with the user's
	// cookies — dedupe requestIds and rate-limit per kind.
	const seenRequestIds = new Map(); // requestId -> expiry ms
	const lastRequestAt = { usage: 0, conversation: 0, ping: 0 };
	const MIN_INTERVAL_MS = { usage: 1500, conversation: 750, ping: 250 };
	function admitRequest(data) {
		const now = Date.now();
		for (const [id, exp] of seenRequestIds) if (exp < now) seenRequestIds.delete(id);
		if (seenRequestIds.has(data.requestId)) return false;
		// Negative after the clock was set back: not a reason to refuse.
		const elapsed = now - lastRequestAt[data.kind];
		if (elapsed >= 0 && elapsed < MIN_INTERVAL_MS[data.kind]) return false;
		seenRequestIds.set(data.requestId, now + 60000);
		if (seenRequestIds.size > 256) seenRequestIds.delete(seenRequestIds.keys().next().value);
		lastRequestAt[data.kind] = now;
		return true;
	}

	window.addEventListener('message', async (event) => {
		if (event.source !== window) return;
		if (event.origin !== window.location.origin) return;
		const data = validateRequest(event.data);
		if (!data) return;
		if (!admitRequest(data)) {
			postResponse(data.requestId, false, null, 'Rate limited or replayed bridge request');
			return;
		}

		const { requestId, kind, payload } = data;
		try {
			if (kind === 'ping') {
				postResponse(requestId, true, { bridgeVersion: 1 }, null);
				return;
			}

			if (kind === 'usage') {
				const orgId = payload?.orgId;
				if (!orgId) throw new Error('Missing orgId');
				const { res, json, bodyError } = await fetchJsonWithTimeout(`https://claude.ai/api/organizations/${orgId}/usage`, {
					method: 'GET',
					credentials: 'include'
				});
				postResponse(requestId, true, { status: bodyError && res.ok ? 502 : res.status, body: json, retryAfterSec: retryAfterSeconds(res) }, null);
				return;
			}

			if (kind === 'conversation') {
				const orgId = payload?.orgId;
				const conversationId = payload?.conversationId;
				if (!orgId || !conversationId) throw new Error('Missing orgId/conversationId');
				const shared = payload.reuse === true ? await takePageTree(payload) : null;
				if (shared) { postResponse(requestId, true, shared, null); return; }

				const url = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages&render_all_tools=true`;
				const { res, json } = await fetchJsonWithTimeout(url, {
					method: 'GET',
					credentials: 'include'
				}, 20000, MAX_CONVERSATION_BYTES);
				if (!res.ok || !json) {
					postResponse(requestId, false, { status: res.status, retryAfterSec: retryAfterSeconds(res) },
						res.ok ? 'Conversation fetch: bad or oversized JSON' : `Conversation fetch ${res.status}`);
					return;
				}
				// Response only: the caller owns it. (This used to also
				// post a cc:conversation event, cloning the whole tree
				// through postMessage twice.)
				postResponse(requestId, true, json, null);
				return;
			}

			throw new Error(`Unknown request kind: ${kind}`);
		} catch (e) {
			postResponse(requestId, false, null, e?.message || String(e));
		}
	});
})();
