import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { NOW } from './helpers/fixed-clock.mjs';
import { makeClock, plain, runSource } from './helpers/vm-app.mjs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const SHARED = ['core', 'usage', 'i18n', 'analytics', 'advanced', 'reliability', 'storage', 'transfer', 'events'];

function makeContext(extra) {
	const context = vm.createContext({ console, setTimeout, clearTimeout, URL, Intl, Date, Math, JSON, ...extra });
	context.window = context;
	context.globalThis = context;
	for (const name of SHARED) runSource(`src/shared/${name}.js`, context);
	return context;
}

/** Load background.js and return a message sender plus its store. */
function loadBackground(stored = {}) {
	const handlers = [];
	const event = { addListener() {} };
	const context = makeContext({
		chrome: {
			runtime: {
				id: 'self', getURL: (p) => `chrome-extension://self/${p}`,
				onMessage: { addListener: (fn) => handlers.push(fn) }, onInstalled: event, onStartup: event
			},
			storage: {
				local: { get: async () => ({ ...stored }), set: async (v) => { Object.assign(stored, v); } },
				onChanged: event
			},
			action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
			permissions: { contains: async () => false }
		}
	});
	runSource('src/background.js', context);
	const send = async (write, sender, opts = {}) => {
		// The listener returns true when it will answer: wait for that,
		// not for a guessed number of microtasks.
		return new Promise((resolve) => {
			const answers = handlers.map((fn) => fn({ type: 'cc:storage-write', write, ...opts }, sender, resolve));
			if (!answers.includes(true)) resolve(undefined);
		});
	};
	return { stored, send };
}
const POPUP = { id: 'self', url: 'chrome-extension://self/src/popup/popup.html' };
const TAB = { id: 'self', url: 'https://claude.ai/chat/abc' };

test('background: storage writes accepted only from our pages and claude.ai', async () => {
	const { send } = loadBackground();
	const write = { ccRefreshRequest: 1 };
	assert.equal((await send(write, POPUP))?.ok, true);
	assert.equal((await send(write, TAB))?.ok, true);
	assert.equal((await send(write, { id: 'self', origin: 'https://claude.ai' }))?.ok, true);
	for (const sender of [
		undefined,
		{ id: 'self' },
		{ id: 'other', url: POPUP.url },
		{ id: 'self', url: 'chrome-extension://other/popup.html' },
		{ id: 'self', url: 'https://claude.ai.evil.test/' },
		{ id: 'self', url: 'http://claude.ai/' },
		{ id: 'self', origin: 'https://evil.test' }
	]) assert.equal(await send(write, sender), undefined, JSON.stringify(sender));
});

test('background: unknown keys and wrong-typed values are refused', async () => {
	const { send, stored } = loadBackground();
	for (const write of [
		{ evil: 1 }, {}, { ccSettings: [] }, { ccHistory: {} },
		{ ccForecastLog: Array(1001).fill({}) }, { ccHistoryClearedAt: NaN },
		{ ccRefreshRequest: 'x' }, { ccDigestLastWeek: { a: 1 } }, { ccDigestLastWeek: 'x'.repeat(41) },
		{ ccSettings: null }, { ccHistory: null }, { ccHistoryClearedAt: null }, { ccPrunedAt: 1 },
		{ ccSettings: { theme: { nested: 1 } } }, { ccHistory: [{ session: 1 }] }, { ccHistory: [{ t: 1, model: {} }] },
		{ ccSnapshot: { usage: 'x' } }, { ccSnapshot: { usage: { five_hour: { utilization: '9' } } } },
		{ ccSnapshot: { orgId: '../x' } }, { ccSnapshot: { resetsAtMs: 'soon' } },
		{ ccProfiles: { a: 'x' } }, { ccProfiles: { a: { history: {} } } }, { ccFetchStatus: { at: 'x' } }
	]) {
		const res = await send(write, POPUP);
		assert.ok(res === undefined || res?.ok === false);
	}
	assert.deepEqual(Object.keys(stored).filter((k) => k !== 'ccSchemaVersion'), []);
});

test('background: nothing undoes a sponsored dismissal', async () => {
	const { send, stored } = loadBackground({ ccSettings: { sponsoredDismissed: true } });
	for (const sender of [TAB, POPUP]) {
		for (const opts of [{}, { replace: true }, { allowSponsoredReset: true }]) {
			await send({ ccSettings: { sponsoredDismissed: false } }, sender, opts);
			assert.equal(stored.ccSettings.sponsoredDismissed, true);
		}
	}
});

test('background: a claude.ai tab changes only the settings it has a control for', async () => {
	const { send, stored } = loadBackground({ ccSettings: { recordHistory: false, keepAccountProfiles: false, theme: 'dark' } });
	const write = { ccSettings: { recordHistory: true, keepAccountProfiles: true, showSponsored: true, theme: 'light', compactRow: true } };
	for (const opts of [{}, { replace: true }, { fromPage: false }]) {
		assert.equal((await send(write, TAB, opts)).ok, true);
		assert.deepEqual(plain(stored.ccSettings),
			{ recordHistory: false, keepAccountProfiles: false, theme: 'dark', compactRow: true }, JSON.stringify(opts));
	}
	await send({ ccSettings: { recordHistory: true } }, TAB);
	assert.equal(stored.ccSettings.recordHistory, false);
	await send(write, POPUP);
	assert.equal(stored.ccSettings.recordHistory, true);
});

test('clear history: no write brings back a chat ID from before it', async () => {
	const clearedAt = Date.now() - 60000;
	const context = (updatedAt) => ({ updatedAt, orgId: 'org-a', conversationId: 'chat-1' });
	const write = (at) => ({
		ccContext: context(at), ccForecastLog: [{ t: at, window: 'session', conversationId: 'chat-1' }],
		ccProfiles: { 'org-a': { accountId: 'org-a', updatedAt: Date.now(), history: [], context: context(at) } }
	});
	for (const replace of [false, true]) {
		const { send, stored } = loadBackground({ ccHistoryClearedAt: clearedAt, ccForecastLog: [] });
		await send(write(clearedAt - 1), TAB, { replace });
		assert.doesNotMatch(JSON.stringify(stored), /chat-1/);
		await send(write(clearedAt + 1), TAB, { replace });
		assert.equal(stored.ccContext.conversationId, 'chat-1');
		assert.equal(stored.ccProfiles['org-a'].context.conversationId, 'chat-1');
	}
});

test('expiry: records of accounts not used since the cutoff are deleted', () => {
	const { shared: s } = makeContext({}).ClaudeCounter;
	const old = { updatedAt: 10, conversationId: 'c' };
	const patch = plain(s.expiredHistoryPatch({
		ccContext: old,
		ccProfiles: {
			gone: { updatedAt: 10, usage: {}, history: [{ t: 10 }], context: old },
			kept: { updatedAt: 10, history: [{ t: 10 }, { t: 200 }], context: old },
			live: { updatedAt: 200, history: [] }
		}
	}, 100));
	assert.deepEqual(patch, {
		ccContext: null,
		ccProfiles: { kept: { updatedAt: 10, history: [{ t: 200 }], context: null }, live: { updatedAt: 200, history: [] } }
	});
	assert.deepEqual(plain(s.expiredHistoryPatch({ ccProfiles: { live: { updatedAt: 200, history: [{ t: 150 }] } } }, 100)), {});
});

test('background: privacy settings hold against writes from a tab with older settings', async () => {
	const t = Date.now();
	const usage = { five_hour: { utilization: 5, resets_at: null }, seven_day: null, org: { name: 'me@example.com' } };
	const write = {
		ccSnapshot: { updatedAt: t, orgId: 'org-a', usage },
		ccForecastLog: [{ t, window: 'session', conversationId: 'chat-1' }],
		ccContext: { updatedAt: t, orgId: 'org-a', conversationId: 'chat-1' },
		ccProfiles: { 'org-a': { updatedAt: t, usage, history: [], context: { conversationId: 'chat-1' } } }
	};
	for (const replace of [false, true]) {
		const noHistory = loadBackground({ ccSettings: { recordHistory: false } });
		assert.equal((await noHistory.send(write, TAB, { replace })).ok, true);
		assert.doesNotMatch(JSON.stringify(noHistory.stored), /chat-1|example\.com/);
		assert.ok(noHistory.stored.ccProfiles['org-a']);

		const noProfiles = loadBackground({ ccSettings: { keepAccountProfiles: false } });
		await noProfiles.send(write, TAB, { replace });
		assert.equal(JSON.stringify(noProfiles.stored.ccProfiles), '{}');
		assert.equal(noProfiles.stored.ccContext.conversationId, 'chat-1');
	}
	const turnedOff = loadBackground({ ccProfiles: write.ccProfiles });
	await turnedOff.send({ ccSettings: { keepAccountProfiles: false } }, POPUP);
	assert.equal(JSON.stringify(turnedOff.stored.ccProfiles), '{}');
});

test('background: with history off, no write adds points; saved ones stay', async () => {
	const t = Date.now() - 60000;
	const old = { t, session: 5, weekly: 5, accountId: 'org-a', conversationId: 'chat-old' };
	const fresh = { t: t + 30000, session: 9, weekly: 6, accountId: 'org-a', conversationId: 'chat-new', project: 'Secret project' };
	const write = {
		ccHistory: [old, fresh],
		ccProfiles: {
			'org-a': { accountId: 'org-a', updatedAt: t, history: [old, fresh] },
			'org-b': { accountId: 'org-b', updatedAt: t, history: [fresh] }
		}
	};
	const start = () => loadBackground({
		ccSettings: { recordHistory: false }, ccHistory: [old],
		ccProfiles: { 'org-a': { accountId: 'org-a', updatedAt: t, history: [old] } }
	});
	for (const opts of [{}, { replace: true }, { userImport: true }]) {
		const { stored, send } = start();
		assert.equal((await send(write, TAB, opts)).ok, true);
		assert.doesNotMatch(JSON.stringify(stored), /chat-new|Secret project/, JSON.stringify(opts));
		assert.equal(stored.ccHistory.map((p) => p.t).join(), String(t));
		assert.equal(stored.ccProfiles['org-a'].history.map((p) => p.t).join(), String(t));
	}
	// Switching accounts shows the other record's saved points.
	const other = start();
	other.stored.ccHistory = [];
	await other.send({ ccHistory: [old] }, TAB, { replace: true });
	assert.equal(other.stored.ccHistory.length, 1);
	// A file the user picks in the popup is still imported.
	const imported = start();
	await imported.send({ ccHistory: [old, fresh] }, POPUP, { userImport: true });
	assert.equal(imported.stored.ccHistory.length, 2);
});

test('background: fields outside the allowlist are never stored', async () => {
	const { stored, send } = loadBackground();
	const t = Date.now();
	const CHAT = 'text of a private chat';
	const usage = {
		five_hour: { utilization: 5, resets_at: null, note: CHAT }, seven_day: null, messages: [CHAT],
		buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 3, text: CHAT }],
		apiSpend: { spent: 2, daily: [{ date: { text: CHAT }, amount: 1 }], keys: [{ name: 'ci', spent: 1, secret: CHAT }] }
	};
	const context = { updatedAt: t, orgId: 'org-a', planningTokens: 10, draft: CHAT, composition: { parts: [{ key: 'history', tokens: 1, text: CHAT }], pct: 1 } };
	const res = await send({
		ccSnapshot: { updatedAt: t, orgId: 'org-a', state: 'ok', usage, body: CHAT },
		ccContext: context,
		ccDraft: { updatedAt: t, text: CHAT, forecast: { weightedTokens: 7, draft: CHAT, session: { pct: 1, low: 1, high: 2, text: CHAT } } },
		ccHistory: [{ t, session: 5, text: CHAT }],
		ccForecastLog: [{ t, window: 'session', actualPct: 1, text: CHAT }],
		ccProfiles: { 'org-a': { updatedAt: t, usage, context, text: CHAT, history: [{ t, session: 5, text: CHAT }] }, [CHAT]: { updatedAt: t } }
	}, TAB);
	assert.equal(res.ok, true);
	assert.doesNotMatch(JSON.stringify(stored), /private chat/);
	assert.equal(stored.ccSnapshot.usage.five_hour.utilization, 5);
	assert.equal(stored.ccSnapshot.usage.seven_day, null);
	assert.equal(stored.ccSnapshot.usage.buckets[0].pct, 3);
	assert.equal(stored.ccSnapshot.usage.apiSpend.keys[0].name, 'ci');
	assert.equal(stored.ccContext.composition.parts[0].tokens, 1);
	assert.equal(stored.ccDraft.forecast.session.high, 2);
	assert.equal(stored.ccProfiles['org-a'].history.length, 1);
});

test('background: settings, reminder and fetch status keep known fields only', async () => {
	const { stored, send } = loadBackground();
	const t = Date.now();
	const CHAT = 'text of a private chat';
	const { shared } = makeContext({}).ClaudeCounter;
	const settings = { ...plain(shared.normalizeSettings(null)), planPrice: 20, alertThresholds: [50, 90] };
	const armed = { resetMs: t, window: 'session', notifiedForMs: null, orgId: 'org-a' };
	const status = { state: 'error', at: t, retryAtMs: t + 1000, status: 429 };
	assert.equal((await send({
		ccSettings: { ...settings, note: CHAT },
		ccQueueReminder: { ...armed, draft: { text: CHAT } },
		ccFetchStatus: { ...status, body: CHAT }
	}, POPUP)).ok, true);
	assert.doesNotMatch(JSON.stringify(stored), /private chat/);
	assert.deepEqual(plain(stored.ccSettings), settings);
	assert.deepEqual(plain(stored.ccQueueReminder), armed);
	assert.deepEqual(plain(stored.ccFetchStatus), status);
});

test('storage allowlist: real parser and forecast output is stored whole', () => {
	const { shared: s } = makeContext({}).ClaudeCounter;
	const at = new Date(Date.now() + 3600000).toISOString();
	const usage = s.parseUsageEndpoint({
		limits: [{ kind: 'session', percent: 40, resets_at: at }, { kind: 'weekly_all', percent: 20, resets_at: at }],
		seven_day_opus: { utilization: 60, resets_at: at }, credits: { balance: 5, spent: 1, limit: 10 },
		routines: { used: 1, limit: 5, resets_at: at }, plan: 'max', enterprise: { spent: 1, limit: 2 },
		api_usage: { spent: 3, daily: [{ date: '2026-01-01', amount: 1 }], keys: [{ name: 'ci', spent: 3 }] }
	});
	assert.ok(usage.credits && usage.routines && usage.enterprise && usage.apiSpend.keys.length && usage.buckets.length);
	const snapshot = s.makeSnapshot({ usage, orgId: 'org-a' });
	const context = {
		updatedAt: 1, orgId: 'org-a', conversationId: 'c', model: 'claude-opus', planningTokens: 5, contextLimit: 200000,
		calibrated: s.calibrateTokens({ rawCount: 1000, model: 'claude-opus' }),
		composition: s.contextComposition({ history: 100 }), turnsToFull: s.turnsToFull({ used: 100, growthPerTurn: [10, 20] }),
		compaction: s.detectCompaction([])
	};
	const { write } = s.validateStorageWrite({ write: { ccSnapshot: snapshot, ccContext: context } });
	assert.deepEqual(plain(write), plain({ ccSnapshot: snapshot, ccContext: context }));
});

/** Load bridge-client.js with a capturable message channel. */
function loadClient(extra = {}) {
	let handler;
	const sent = [];
	const context = makeContext({
		crypto: globalThis.crypto, location: { origin: 'https://claude.ai' },
		addEventListener: (_type, fn) => { handler = fn; },
		postMessage: (msg, target) => sent.push({ msg, target }),
		...extra
	});
	runSource('src/content/bridge-client.js', context);
	const win = vm.runInContext('window', context);
	const fire = (data, over = {}) => handler({ source: win, origin: 'https://claude.ai', data, ...over });
	return { bridge: context.ClaudeCounter.bridge, shared: context.ClaudeCounter.shared, sent, fire };
}
const response = (requestId, payload, over = {}) =>
	({ cc: 'ClaudeCounter', type: 'cc:response', requestId, ok: true, payload, ...over });

test('bridge client: wrong origin or source is ignored, exact origin resolves', async () => {
	const { bridge, sent, fire } = loadClient();
	const pending = bridge.requestUsage('org1');
	const { msg, target } = sent[0];
	assert.equal(target, 'https://claude.ai');
	const forged = response(msg.requestId, { status: 200, body: { forged: true } });
	fire(forged, { origin: 'https://evil.test' });
	fire(forged, { origin: '' });
	fire(forged, { source: {} });
	fire(response(msg.requestId, { status: 200, body: { real: true } }));
	assert.equal((await pending).body.real, true);
});

test('bridge client: malformed responses reject instead of reaching callers', async () => {
	const { bridge, sent, fire } = loadClient();
	for (const payload of [null, [], 'x', {}, { status: '200', body: {} }, { status: 200, body: 'html' }]) {
		const pending = bridge.requestUsage('org1');
		fire(response(sent.at(-1).msg.requestId, payload));
		await assert.rejects(pending, /Malformed bridge response/);
	}
	const failed = bridge.requestUsage('org1');
	fire(response(sent.at(-1).msg.requestId, null, { ok: false, error: { nope: 1 } }));
	await assert.rejects(failed, /Bridge request failed/);
});

test('bridge client: unrequested responses and floods are dropped before the payload walk', () => {
	const { bridge, sent, fire, shared } = loadClient();
	let walks = 0;
	const validate = shared.validateBridgeEvent;
	shared.validateBridgeEvent = (...args) => { walks++; return validate(...args); };
	fire(response('nobody-asked', { big: true }));
	fire({ cc: 'ClaudeCounter', type: 'cc:other', payload: {} });
	fire({ cc: 'other', type: 'cc:conversation', payload: {} });
	assert.equal(walks, 0);
	const data = { cc: 'ClaudeCounter', type: 'cc:conversation', payload: { orgId: 'o', conversationId: 'c', data: {} } };
	for (let i = 0; i < 50; i++) fire(data);
	assert.equal(walks, 2, 'only the burst allowance is read');
	const pending = bridge.requestUsage('org1');
	fire(response(sent[0].msg.requestId, { status: 200, body: {} }));
	assert.equal(walks, 3);
	return pending;
});

test('bridge client: an event held back by the rate limit is validated before delivery', async () => {
	const clock = makeClock(NOW);
	const { bridge, fire } = loadClient({ Date: clock.FakeDate, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
	const got = [];
	bridge.on('cc:measured_usage', (usage) => got.push(usage.input_tokens));
	const measured = (n) => ({ cc: 'ClaudeCounter', type: 'cc:measured_usage', payload: { input_tokens: n } });
	for (const n of [1, 2, 3, 4, -5]) fire(measured(n));
	await clock.advance(1200);
	assert.deepEqual(got, [1, 2, 3, 4], 'the held event was invalid');
	for (const n of [6, 7, 8, 9]) fire(measured(n));
	assert.deepEqual(got.slice(4), [6], 'over the limit again: 7 to 9 wait');
	await clock.advance(500);
	assert.deepEqual(got.slice(4), [6, 9], 'the newest one is delivered');
});

test('early bridge: its script tag does not stay in the page', () => {
	const elements = [];
	const script = { remove() { elements.splice(elements.indexOf(script), 1); } };
	const context = vm.createContext({
		chrome: { runtime: { getURL: (p) => `chrome-extension://self/${p}` } },
		document: { createElement: () => script, head: { appendChild: (el) => elements.push(el) } }
	});
	runSource('src/content/early-bridge.js', context);
	assert.equal(elements.length, 1);
	script.onload();
	assert.equal(elements.length, 0);
});

test('injected bridge: URLs on other hosts are not mistaken for claude.ai', async () => {
	const posted = [];
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Request, CustomEvent, AbortController,
		location: { origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		fetch: async () => new globalThis.Response('{}'),
		postMessage: (m) => posted.push(m.type), addEventListener() {}
	});
	context.window = context;
	runSource('src/injected/bridge.js', context);
	for (const url of ['//evil.test/completion', '/\\evil.test/completion', 'https://claude.ai.evil.test/completion', 'http://[/completion']) {
		await context.fetch(url, { method: 'POST' });
	}
	assert.deepEqual(posted, []);
	await context.fetch('/api/x/completion', { method: 'POST' });
	await context.fetch('//claude.ai/api/x/completion', { method: 'POST' });
	assert.deepEqual(posted, ['cc:generation_start', 'cc:generation_start']);
});

test('injected bridge: a chat crosses postMessage without what is not counted or exported', async () => {
	const SECRET = 'must stay behind';
	const usage = { input_tokens: 50, cache_read_input_tokens: 5, note: SECRET };
	const png = { type: 'image', file_name: 'a.png', source: { media_type: 'image/png', width: 800, height: 600, data: SECRET } };
	const tree = {
		uuid: SECRET, name: 'My chat', model: 'claude-opus-5-6', current_leaf_message_uuid: 'm3', account: { email: SECRET },
		settings: { model: 'claude-opus-5-6', paprika: SECRET }, project: { name: 'Plans', description: SECRET }, custom_instructions: 'be brief',
		chat_messages: [
			{ uuid: 'm1', sender: 'human', created_at: '2026-01-01T00:00:00Z', ip: SECRET,
				content: [{ type: 'text', text: 'hello there', citations: [SECRET] }, png],
				attachments: [{ id: SECRET, file_name: 'n.txt', file_type: 'txt', file_size: 9, extracted_content: 'attached words' }] },
			{ uuid: 'other', parent_message_uuid: 'm1', sender: 'assistant', content: [{ type: 'text', text: SECRET }] },
			{ content: [{ type: 'text', text: SECRET }] },
			{ uuid: 'm2', parent_message_uuid: 'm1', sender: 'assistant', created_at: '2026-01-01T00:01:00Z', stop_reason: 'end_turn', usage, content: [
				{ type: 'thinking', thinking: SECRET, signature: SECRET },
				{ type: 'text', text: 'let me look' },
				{ type: 'tool_use', id: 't', name: 'search', input: { q: 'x' }, integration: SECRET },
				{ type: 'tool_result', tool_use_id: 't', is_error: false, meta: SECRET, content: [{ type: 'text', text: 'found it', uuid: SECRET }, png] },
				{ type: 'web_page', title: 'A page', url: 'https://example.com', icon: SECRET }
			] },
			{ uuid: 'm3', parent_message_uuid: 'm2', sender: 'human', text: 'only the plain copy', content: [] }
		]
	};
	const listeners = {};
	const posted = [];
	const context = makeContext({
		Request, CustomEvent, AbortController, TextDecoder,
		location: { origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		fetch: async () => new globalThis.Response(JSON.stringify(tree)),
		postMessage: (m) => posted.push(m), addEventListener: (type, fn) => { listeners[type] = fn; }
	});
	runSource('src/injected/bridge.js', context);
	const url = '/api/organizations/o/chat_conversations/c?tree=True';
	const page = await context.fetch(url);
	assert.equal((await page.json()).uuid, SECRET, 'the page gets its own copy whole');
	for (let i = 0; !posted.length; i++) {
		assert.ok(i < 1000, 'the bridge never posted the conversation');
		await new Promise((r) => { setTimeout(r, 5); });
	}
	await listeners.message({ source: vm.runInContext('window', context), origin: 'https://claude.ai',
		data: { cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r', kind: 'conversation', payload: { orgId: 'o', conversationId: 'c' } } });
	assert.deepEqual(posted.map((m) => m.type), ['cc:conversation', 'cc:response']);
	runSource('src/content/constants.js', context);
	runSource('src/content/tokens.js', context);
	const { tokens, shared } = context.ClaudeCounter;
	const exportedAt = new Date(0);
	for (const sent of [posted[0].payload.data, posted[1].payload]) {
		assert.doesNotMatch(JSON.stringify(sent), new RegExp(SECRET));
		assert.equal(sent.project.name, 'Plans');
		assert.deepEqual(plain(await tokens.computeConversationMetrics(sent)), plain(await tokens.computeConversationMetrics(tree)));
		assert.equal(shared.conversationToMarkdown(sent, { exportedAt }), shared.conversationToMarkdown(tree, { exportedAt }));
	}
});

test('injected bridge: messages without an exact origin get no reply', async () => {
	let handler;
	const posted = [];
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Request, CustomEvent, AbortController,
		location: { origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		fetch: async () => { throw new Error('no fetch expected'); },
		postMessage: (m) => posted.push(m), addEventListener: (_t, fn) => { handler = fn; }
	});
	context.window = context;
	runSource('src/injected/bridge.js', context);
	const source = vm.runInContext('window', context);
	const data = { cc: 'ClaudeCounter', type: 'cc:request', requestId: 'p1', kind: 'ping', payload: {} };
	await handler({ source, origin: '', data });
	await handler({ source, origin: 'https://evil.test', data });
	assert.equal(posted.length, 0);
	await handler({ source, origin: 'https://claude.ai', data });
	assert.equal(posted.length, 1);
});

test('CSP: every manifest ships the same strict extension-page policy', () => {
	const policies = ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']
		.map((f) => JSON.parse(read(f)).content_security_policy?.extension_pages);
	assert.equal(new Set(policies).size, 1);
	const directives = Object.fromEntries(policies[0].split(';').map((d) => {
		const [name, ...values] = d.trim().split(/\s+/);
		return [name, values.join(' ')];
	}));
	assert.equal(directives['default-src'], "'none'");
	assert.equal(directives['script-src'], "'self'");
	assert.equal(directives['connect-src'], "'none'");
	assert.equal(directives['style-src'], "'self'");
	assert.doesNotMatch(policies[0], /https?:|\*|unsafe-/);
	for (const page of ['src/popup/popup.html', 'src/welcome/welcome.html']) {
		assert.doesNotMatch(read(page), /<script(?![^>]*\bsrc=)|\son[a-z]+\s*=/i, `${page}: inline script`);
		assert.doesNotMatch(read(page), /<style|\sstyle\s*=/i, `${page}: inline style`);
		assert.match(read(page), /href="https:\/\/github\.com\/pauljones0\/claude-counter\/blob\/main\/PRIVACY\.md"/, `${page}: policy link`);
	}
});

test('sponsored slot: disabled, plain text only, and strict about enabling', () => {
	const { shared } = makeContext({}).ClaudeCounter;
	assert.equal(shared.SPONSORED.enabled, false);
	assert.deepEqual(Object.keys(shared.SPONSORED), ['enabled', 'text']);
	assert.ok(Object.isFrozen(shared.SPONSORED));
	assert.equal(shared.DEFAULT_SETTINGS.showSponsored, false);
	const full = { five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3600000).toISOString() } };
	const on = { showSponsored: true };
	assert.equal(shared.shouldShowSponsored(full, on, { enabled: true, text: 'Ad' }), true, 'the fixture would show');
	assert.equal(shared.shouldShowSponsored(full, on, { enabled: 'true', text: 'Ad' }), false);
	assert.equal(shared.shouldShowSponsored(full, on, { enabled: true, text: ' \n ' }), false);
	assert.equal(shared.shouldShowSponsored(full, {}, { enabled: true, text: 'Ad' }), false, 'off unless turned on');
	assert.equal(shared.t('sponsoredLabel', 'en'), 'Sponsored');
	assert.equal(shared.sponsoredText({ text: 'One\nline\u202e only' }), 'One line only');
	assert.equal(shared.sponsoredText({ text: 'x'.repeat(500) }).length, 140);
	assert.doesNotMatch(read('src/content/ui.js'), /SPONSORED\.(url|text)/, 'must render via sponsoredText()');
	for (const f of ['popup.html', 'popup.js', 'popup.css']) {
		assert.doesNotMatch(read(`src/popup/${f}`), /sponsored/i, `${f}: one line at most, and not in the popup`);
	}
});

test('privacy policy: both copies match and keep the core promises', () => {
	const policy = read('PRIVACY.md');
	assert.equal(read('docs/PRIVACY.md'), policy);
	const flat = policy.replace(/\s+/g, ' ');
	for (const phrase of [
		'claudecounter@pauljones0.uk', 'does not show ads or sponsored content',
		'names of the API keys', 'Private windows', 'not been used for 90 days', 'labeled "Sponsored"', 'no user data would be shared with the sponsor'
	]) assert.ok(flat.includes(phrase), phrase);
});
