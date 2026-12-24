/**
 * @file tokens.js — Token counting and conversation metrics for Claude Counter.
 *
 * Walks the conversation tree from the current leaf message back to the root,
 * tokenizes each message's visible content (text, tool_use, tool_result,
 * attachments — excluding thinking blocks and binary content), and computes:
 *
 *   - totalTokens: approximate token count using the o200k_base tokenizer
 *   - cachedUntil: timestamp when the 5-minute cache window expires
 *     (cache reads are free on Claude subscriptions, so knowing this window
 *      helps users time their messages for maximum value)
 *
 * Uses a fingerprint-based TokenCache to avoid re-tokenizing unchanged
 * messages on every conversation update.
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	/** Sentinel UUID representing the root of every conversation tree. */
	const ROOT_MESSAGE_ID = '00000000-0000-4000-8000-000000000000';

	function stableStringify(value) {
		const seen = new WeakSet();

		const normalize = (v) => {
			if (v === null || typeof v !== 'object') return v;
			if (typeof v === 'bigint') return v.toString();
			if (seen.has(v)) return '[Circular]';
			// DAG-safe: shared references are emitted once, then as a
			// marker — re-expanding them is exponential on crafted
			// structured-clone payloads. Fingerprint only needs
			// change detection, not a faithful serialization.
			seen.add(v);
			if (Array.isArray(v)) return v.slice(0, 512).map(normalize);
			const out = {};
			for (const key of Object.keys(v).sort().slice(0, 128)) {
				out[key] = normalize(v[key]);
			}
			return out;
		};

		try {
			return JSON.stringify(normalize(value));
		} catch {
			return '';
		}
	}

	function countTokens(text) {
		// Lazy tokenizer (tokenizer-loader.js): real o200k count once
		// loaded, chars/token estimate until then — never 0/blank.
		if (CC.tokenizer?.countTokens) return CC.tokenizer.countTokens(text);
		if (!text) return 0;
		try {
			return globalThis.GPTTokenizer_o200k_base?.countTokens(text) ?? Math.ceil(text.length / 3.5);
		} catch {
			return Math.ceil(text.length / 3.5);
		}
	}

	function buildTrunk(conversation) {
		const messages = Array.isArray(conversation?.chat_messages) ? conversation.chat_messages : [];
		const byId = new Map();
		for (const msg of messages) {
			if (msg?.uuid) byId.set(msg.uuid, msg);
		}

		const leaf = conversation?.current_leaf_message_uuid;
		if (!leaf) return [];

		const trunk = [];
		const seenIds = new Set(); // streaming duplicates never double-count
		let currentId = leaf;
		while (currentId && currentId !== ROOT_MESSAGE_ID && !seenIds.has(currentId)) {
			seenIds.add(currentId);
			const msg = byId.get(currentId);
			if (!msg) break;
			trunk.push(msg);
			currentId = msg.parent_message_uuid;
		}

		trunk.reverse();
		return trunk;
	}

	function isCountableContentItem(item) {
		if (!item || typeof item !== 'object') return false;
		if (typeof item.type !== 'string') return false;
		if (item.type === 'thinking' || item.type === 'redacted_thinking') return false;
		if (item.type === 'image' || item.type === 'document') return false;
		return true;
	}

	function stringifyCountableContentItem(item) {
		if (!isCountableContentItem(item)) return '';

		// Common fast-path for text blocks.
		if (item.type === 'text' && typeof item.text === 'string') return item.text;

		// Tool blocks: include observable payloads deterministically, but exclude "thinking".
		if (item.type === 'tool_use') {
			const minimal = {
				id: item.id,
				name: item.name,
				input: item.input
			};
			return stableStringify(minimal);
		}

		if (item.type === 'tool_result') {
			// Strip nested binary (image/document base64) — tokenizing it
			// as text massively overcounts.
			const content = Array.isArray(item.content)
				? item.content.filter((c) => c?.type !== 'image' && c?.type !== 'document')
					.map((c) => (c && typeof c === 'object' ? { type: c.type, text: c.text } : c))
				: item.content;
			const minimal = {
				tool_use_id: item.tool_use_id,
				is_error: item.is_error,
				content
			};
			return stableStringify(minimal);
		}

		// Fallback: keep only known-ish textual fields to avoid pulling in huge binary-ish blobs.
		const minimal = {};
		if (typeof item.text === 'string') minimal.text = item.text;
		if (typeof item.title === 'string') minimal.title = item.title;
		if (typeof item.url === 'string') minimal.url = item.url;
		if (typeof item.content === 'string') minimal.content = item.content;
		if (Array.isArray(item.content)) minimal.content = item.content;
		if (Object.keys(minimal).length === 0) return '';
		return stableStringify(minimal);
	}

	// Local FNV-1a over the categorized texts: hashing is ~100x cheaper
	// than re-tokenizing, and messages are immutable once sent (only the
	// streaming tail changes, which changes the hash). The old cache
	// hashed via a bridge round-trip per message and was never wired in.
	function hashTexts(texts) {
		let h = 2166136261;
		let len = 0;
		for (const text of texts) {
			len += text.length;
			for (let i = 0; i < text.length; i++) {
				h ^= text.charCodeAt(i);
				h = Math.imul(h, 16777619);
			}
			h ^= 0x9e3779b9; h = Math.imul(h, 16777619);
		}
		return `${len}:${(h >>> 0).toString(16)}`;
	}

	class TokenCache {
		constructor() {
			this._byMessageId = new Map(); // uuid -> { fp, counts, attachmentTokens }
		}

		// counts: {history, tools, files} token counts for this message.
		// tokenizerLoaded is part of validity: estimate-era entries must
		// not shadow real counts once the tokenizer arrives.
		get(messageId, fp, tokenizerLoaded) {
			if (!messageId) return null;
			const cached = this._byMessageId.get(messageId);
			return cached && cached.fp === fp && cached.tokenizerLoaded === tokenizerLoaded ? cached : null;
		}

		set(messageId, fp, tokenizerLoaded, counts, attachmentTokens) {
			if (!messageId) return;
			this._byMessageId.set(messageId, { fp, tokenizerLoaded, counts, attachmentTokens });
		}

		pruneToMessageIds(keepIds) {
			const keep = new Set(keepIds);
			for (const id of this._byMessageId.keys()) {
				if (!keep.has(id)) this._byMessageId.delete(id);
			}
		}
	}

	const tokenCache = new TokenCache();

	function categorizeMessage(msg, model = null) {
		// Split countable text into composition buckets (original split).
		const parts = { history: [], tools: [], files: [] };
		let attachmentTokens = 0;
		for (const item of Array.isArray(msg?.content) ? msg.content : []) {
			if ((item?.type === 'image' || item?.type === 'document') && CC.shared?.weighAttachment) {
				attachmentTokens += CC.shared.weighAttachment({
					kind: item.type, name: item.name || item.file_name,
					mime: item.mime || item.media_type || item.source?.media_type,
					width: item.width || item.source?.width, height: item.height || item.source?.height,
					pages: item.pages || item.page_count, bytes: item.size || item.file_size, model
				}).tokens;
				continue;
			}
			const text = stringifyCountableContentItem(item);
			if (!text) continue;
			if (item.type === 'tool_use' || item.type === 'tool_result') parts.tools.push(text);
			else parts.history.push(text);
		}
		for (const a of Array.isArray(msg?.attachments) ? msg.attachments : []) {
			if (typeof a?.extracted_content === 'string' && a.extracted_content) {
				parts.files.push(a.extracted_content);
			} else if (CC.shared?.weighAttachment) {
				attachmentTokens += CC.shared.weighAttachment({
					name: a?.file_name, mime: a?.file_type || a?.mime,
					width: a?.width, height: a?.height, pages: a?.pages || a?.page_count,
					bytes: a?.file_size || a?.size, model
				}).tokens;
			}
		}
		return { parts, attachmentTokens };
	}

	const SLICE_MS = 12; // main-thread slice before yielding to the page

	function yieldToPage() {
		return globalThis.scheduler?.yield ? globalThis.scheduler.yield()
			: new Promise((resolve) => setTimeout(resolve, 0));
	}

	/**
	 * @param {Object} conversation
	 * @param {{isStale?: () => boolean}} [opts] - checked after each
	 *   yield; a superseded run stops early and resolves null.
	 */
	async function computeConversationMetrics(conversation, { isStale = null } = {}) {
		// Conversation exists => tokenizer is worth its 2MB parse now.
		// Bounded wait: a slow/blocked import must not stall metrics;
		// the chars/token fallback covers this round.
		if (CC.tokenizer?.ensureLoaded && !CC.tokenizer.isLoaded()) {
			let waitTimer = null;
			await Promise.race([
				CC.tokenizer.ensureLoaded('conversation'),
				new Promise((resolve) => { waitTimer = setTimeout(resolve, 3000); })
			]);
			clearTimeout(waitTimer);
			if (isStale?.()) return null;
		}
		const shared = CC.shared || {};
		let trunk = buildTrunk(conversation);
		// Hostile/huge payload budget: tokenizing is synchronous main-
		// thread work. Cap messages and yield so a forged or enormous
		// conversation cannot freeze the tab.
		const MAX_TRUNK_MESSAGES = 4000;
		if (trunk.length > MAX_TRUNK_MESSAGES) trunk = trunk.slice(-MAX_TRUNK_MESSAGES);
		// Compaction: context restarts from the summary — pre-summary
		// history no longer occupies the window.
		const compactionEarly = shared.detectCompaction ? shared.detectCompaction(trunk) : null;
		if (compactionEarly?.compacted && compactionEarly.summaryIndex > 0) {
			trunk = trunk.slice(compactionEarly.summaryIndex);
		}
		const trunkIds = trunk.map((m) => m.uuid).filter(Boolean);
		tokenCache.pruneToMessageIds(trunkIds);
		const model = conversation?.model || conversation?.settings?.model ||
			[...trunk].reverse().map((m) => m?.model).find(Boolean) || null;

		let totalTokens = 0;
		let lastAssistantMs = null;
		const compositionRaw = { history: 0, tools: 0, files: 0, project: 0 };
		const growthPerTurn = [];
		let measured = null;
		let tokensAfterMeasured = 0;
		let pendingTurnTokens = 0;
		// Project/preferences text if the payload carries it (defensive).
		for (const field of ['project_context', 'custom_instructions', 'preferences', 'system_prompt']) {
			if (typeof conversation?.[field] === 'string') compositionRaw.project += countTokens(conversation[field]);
		}
		totalTokens += compositionRaw.project;

		let sliceStart = Date.now();
		let charBudget = 4000000; // global tokenization budget
		for (const msg of trunk) {
			if (charBudget <= 0) break;
			if (Date.now() - sliceStart >= SLICE_MS) {
				await yieldToPage();
				if (isStale?.()) return null;
				sliceStart = Date.now();
			}
			if (msg?.sender === 'assistant' && msg?.created_at) {
				const msgMs = Date.parse(msg.created_at);
				if (!lastAssistantMs || msgMs > lastAssistantMs) lastAssistantMs = msgMs;
			}
			// Final messages only: streaming headers (stop_reason null)
			// must not double-count measured input_tokens.
			const m = shared.measuredInputTokensFinal ? shared.measuredInputTokensFinal(msg)
				: shared.measuredInputTokens ? shared.measuredInputTokens(msg) : null;
			if (m) { measured = m; tokensAfterMeasured = 0; }
			const { parts: cats, attachmentTokens } = categorizeMessage(msg, model);
			for (const key of Object.keys(cats)) {
				cats[key] = cats[key].map((t) => {
					const slice = t.slice(0, Math.max(0, charBudget));
					charBudget -= slice.length;
					return slice;
				});
			}
			const tokenizerLoaded = !!(CC.tokenizer?.isLoaded());
			const fp = msg?.uuid ? hashTexts([...cats.history, ...cats.tools, ...cats.files, `att:${attachmentTokens}|model:${model || ''}`]) : null;
			let cached = fp ? tokenCache.get(msg.uuid, fp, tokenizerLoaded) : null;
			if (!cached) {
				const counts = {};
				for (const [key, texts] of Object.entries(cats)) {
					counts[key] = texts.reduce((a, t) => a + countTokens(t), 0);
				}
				cached = { counts, attachmentTokens };
				if (fp) tokenCache.set(msg.uuid, fp, tokenizerLoaded, counts, attachmentTokens);
			}
			let msgTokens = cached.attachmentTokens;
			compositionRaw.files += cached.attachmentTokens;
			for (const [key, n] of Object.entries(cached.counts)) {
				compositionRaw[key] += n;
				msgTokens += n;
			}
			if (measured) tokensAfterMeasured += msgTokens;
			// Growth per exchange (human+assistant), not per message.
			pendingTurnTokens += msgTokens;
			if (msg?.sender === 'assistant' && pendingTurnTokens > 0) {
				growthPerTurn.push(pendingTurnTokens);
				pendingTurnTokens = 0;
			}
			totalTokens += msgTokens;
		}
		const cachedUntil = lastAssistantMs ? lastAssistantMs + CC.CONST.CACHE_WINDOW_MS : null;
		// Measured input_tokens excludes that reply's output and later
		// messages; add the tail so planning isn't stale-low.
		const measuredWithTail = measured ? measured + tokensAfterMeasured : null;
		const calibrated = shared.calibrateTokens
			? shared.calibrateTokens({ rawCount: totalTokens, measured: measuredWithTail, model }) : null;
		const planningTokens = calibrated ? calibrated.planning : totalTokens;
		const limit = shared.inferContextTier ? shared.inferContextTier(planningTokens) : CC.CONST.CONTEXT_LIMIT_TOKENS;
		const composition = shared.contextComposition
			? shared.contextComposition(compositionRaw, limit) : null;
		const turns = shared.turnsToFull
			? shared.turnsToFull({ used: planningTokens, limit, growthPerTurn }) : null;
		const compaction = compactionEarly;
		const cache = shared.cacheEconomics
			? shared.cacheEconomics({ contextTokens: planningTokens, model, cachedUntilMs: cachedUntil }) : null;

		return {
			trunkMessageCount: trunk.length,
			totalTokens, rawTokens: totalTokens, planningTokens, calibrated,
			composition, turnsToFull: turns, compaction, cache, model, contextLimit: limit,
			lastAssistantMs, cachedUntil, tokenizerLoaded: !!(CC.tokenizer?.isLoaded())
		};
	}

	CC.tokens = { computeConversationMetrics };
})();
