/** Background worker + storage/bridge contracts, run against the real source. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v)); // strip vm-realm prototypes
const SHARED = ['core', 'usage', 'i18n', 'i18n-extension', 'analytics', 'advanced', 'reliability', 'storage', 'transfer', 'events'];
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => { setTimeout(r, 0); }); };

function loadShared(extra = {}) {
	const context = vm.createContext({ console, setTimeout, clearTimeout, URL, ...extra });
	context.window = context;
	for (const name of SHARED) vm.runInContext(read(`src/shared/${name}.js`), context);
	return context;
}
const s = loadShared().ClaudeCounter.shared;

const POPUP = { id: 'ext', url: 'chrome-extension://ext/src/popup/popup.html' };
function startWorker(stored = {}, { failSet = () => null, tabs } = {}) {
	const badgeColors = [];
	const sets = [];
	const created = [];
	const shown = [];
	const messageListeners = [];
	let changed = null;
	const on = { addListener() {} };
	const chrome = {
		tabs,
		runtime: {
			id: 'ext', getURL: (p) => `chrome-extension://ext/${p}`,
			onMessage: { addListener: (fn) => messageListeners.push(fn) }, onInstalled: on, onStartup: on
		},
		storage: {
			local: {
				get: async (keys) => globalThis.structuredClone(Object.fromEntries(keys.filter((k) => k in stored).map((k) => [k, stored[k]]))),
				set: async (values) => {
					const err = failSet(values);
					if (err) throw err;
					sets.push(plain(values));
					Object.assign(stored, plain(values));
				}
			},
			onChanged: { addListener: (fn) => { changed = fn; } }
		},
		action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async ({ color }) => { badgeColors.push(color); }, setTitle: async () => {} },
		permissions: { contains: async () => true },
		notifications: { create: async (id, options) => { created.push(id); shown.push(options); }, onClicked: on }
	};
	vm.runInContext(read('src/background.js'), loadShared({ chrome, console: { ...console, warn() {} } }));
	const send = (message, sender = { id: 'ext', url: 'https://claude.ai/chat/1' }) => new Promise((resolve) => {
		const results = messageListeners.map((fn) => fn(message, sender, (r) => resolve(plain(r))));
		if (!results.includes(true)) resolve(undefined);
	});
	return { badgeColors, stored, sets, created, shown, send, change: (c) => changed(c, 'local') };
}

test('worker: migration lands before the first write and never downgrades', async () => {
	const fresh = startWorker();
	const res = await fresh.send({ type: 'cc:storage-write', write: { ccSettings: { theme: 'dark' } } }, POPUP);
	assert.equal(res.ok, true);
	assert.deepEqual(fresh.sets[0], { ccSchemaVersion: s.SCHEMA_VERSION });
	assert.equal(fresh.stored.ccSettings.theme, 'dark');

	const newer = startWorker({ ccSchemaVersion: 99 });
	await newer.send({ type: 'cc:storage-write', write: { ccSettings: {} } });
	assert.equal(newer.stored.ccSchemaVersion, 99);
});

test('worker: refusals are explicit, untrusted senders get nothing', async () => {
	const w = startWorker();
	const write = { ccSettings: {} };
	for (const bad of [undefined, [], {}, { nope: 1 }, { constructor: {} }, { ccSchemaVersion: 5 }, { ccHistory: {} },
		{ ccSettings: 'x' }, { ccHistoryClearedAt: 'x' }, { ccDraft: { blob: 'x'.repeat(2100000) } }]) {
		const res = await w.send({ type: 'cc:storage-write', write: bad });
		assert.equal(res.ok, false);
		assert.ok(res.error);
	}
	const message = { type: 'cc:storage-write', write };
	assert.equal(await w.send(message, { id: 'other', url: 'https://claude.ai/' }), undefined);
	assert.equal(await w.send(message, { id: 'ext', url: 'https://claude.ai.evil.test/' }), undefined);
	assert.equal(await w.send(message, { id: 'ext', url: 'chrome-extension://other/popup.html' }), undefined);
	assert.equal(await w.send({ type: 'toString' }), undefined);
	assert.equal(w.stored.ccSettings, undefined);
	assert.equal((await w.send(message, { id: 'ext', url: 'chrome-extension://ext/src/popup/popup.html' })).ok, true);
});

test('worker: quota failure trims profiles on the chain; other failures reach the sender', async () => {
	const history = Array.from({ length: 500 }, (_, i) => ({ t: Date.now() - 500000 + i }));
	const profiles = { a: { updatedAt: 1, history } };
	const quota = startWorker({ ccSchemaVersion: s.SCHEMA_VERSION, ccPrunedAt: Date.now(), ccProfiles: profiles }, {
		failSet: (v) => (v.ccProfiles?.a.history.length === 200 ? null : new Error('QUOTA_BYTES quota exceeded'))
	});
	const res = await quota.send({ type: 'cc:storage-write', write: { ccSettings: { theme: 'dark' } } }, POPUP);
	assert.equal(res.ok, true);
	assert.equal(quota.stored.ccSettings.theme, 'dark');
	assert.equal(quota.stored.ccProfiles.a.history.length, 200);

	let failures = 1;
	const flaky = startWorker({ ccSchemaVersion: s.SCHEMA_VERSION }, { failSet: () => (failures-- > 0 ? new Error('disk') : null) });
	const message = { type: 'cc:storage-write', write: { ccRefreshRequest: 1 } };
	assert.deepEqual(await flaky.send(message), { ok: false, error: 'disk' });
	assert.equal((await flaky.send(message)).ok, true); // chain survives
});

test('worker: migration drops organization names and switched-off profiles', async () => {
	const usage = { five_hour: { utilization: 5 }, org: { name: 'me@example.com' } };
	const stored = {
		ccSchemaVersion: 1, ccSnapshot: { updatedAt: 1, usage, previousUsage: usage },
		ccProfiles: { a: { accountId: 'a', label: 'me@example.com', usage } }
	};
	const on = startWorker(globalThis.structuredClone(stored));
	await settle();
	assert.doesNotMatch(JSON.stringify(on.stored), /example\.com/);
	assert.equal(on.stored.ccProfiles.a.usage.five_hour.utilization, 5);
	assert.equal(on.stored.ccSchemaVersion, s.SCHEMA_VERSION);

	const off = startWorker({ ...globalThis.structuredClone(stored), ccSettings: { keepAccountProfiles: false } });
	await settle();
	assert.deepEqual(off.stored.ccProfiles, {});
});

test('worker: history past 90 days is removed without new points, at most daily', async () => {
	const now = Date.now();
	const points = [{ t: now - 91 * 86400000 }, { t: now - 1000 }];
	const stored = { ccSchemaVersion: s.SCHEMA_VERSION, ccSettings: { recordHistory: false },
		ccHistory: points, ccForecastLog: points, ccProfiles: { a: { history: points }, b: { history: [] } } };
	const w = startWorker(globalThis.structuredClone(stored));
	await settle();
	for (const list of [w.stored.ccHistory, w.stored.ccForecastLog, w.stored.ccProfiles.a.history]) {
		assert.deepEqual(list, [points[1]]);
	}
	const again = startWorker({ ...globalThis.structuredClone(stored), ccPrunedAt: now });
	await settle();
	assert.equal(again.sets.length, 0);
});

test('worker: simultaneous queue-reset triggers notify once', async () => {
	const resetMs = Date.now() - 1000;
	const w = startWorker({ ccSettings: { queueReminder: true, language: 'de' }, ccQueueReminder: { resetMs, notifiedForMs: null } });
	w.send({ type: 'cc:queue-reset' });
	w.send({ type: 'cc:queue-reset' });
	w.change({ ccSnapshot: { newValue: null } });
	await settle();
	assert.deepEqual(w.created, [`cc-queue-reset-${resetMs}`]);
	assert.equal(w.shown[0].title, s.t('queueTitle', 'de'));
	assert.notEqual(w.shown[0].title, s.t('queueTitle', 'en'));
});

test('storage merge: org isolation across a switch', () => {
	const now = Date.now();
	const a = { t: now - 5000, session: 10, accountId: 'org-a' };
	const b = { t: now - 1000, session: 20, accountId: 'org-b' };
	const write = { ccSnapshot: { orgId: 'org-a', updatedAt: now - 5000 }, ccHistory: [a], ccProfiles: { 'org-a': { history: [a] } } };
	// Older org-a write arrives after org-b became current.
	const late = s.mergeStorageWrite({ ccSnapshot: { orgId: 'org-b', updatedAt: now - 1000 }, ccHistory: [b] }, write, { orgId: 'org-a' });
	assert.equal('ccSnapshot' in late, false);
	assert.equal('ccHistory' in late, false);
	assert.equal(late.ccProfiles['org-a'].history.length, 1);
	// Buffered org-a write flushed after its tab moved to org-b.
	const flushed = s.mergeStorageWrite({}, write, { orgId: 'org-b' });
	assert.deepEqual(plain(flushed.ccHistory.map((p) => p.accountId)), ['org-a']);
	// Same org, older snapshot: history still unions.
	const same = s.mergeStorageWrite({ ccSnapshot: { orgId: 'org-a', updatedAt: now }, ccHistory: [] }, write, { orgId: 'org-a' });
	assert.equal(same.ccHistory.length, 1);
});

test('storage merge: clearing empties the stored profiles, not the sender\'s old copy', () => {
	const t = Date.now();
	const profile = (accountId) => ({ accountId, updatedAt: t, usage: null, context: { planningTokens: 1 }, history: [{ t: t - 5000, session: 1, weekly: 1 }] });
	const merged = s.mergeStorageWrite(
		{ ccProfiles: { 'org-a': profile('org-a'), 'org-new': profile('org-new') } },
		{ ccHistory: [], ccProfiles: { 'org-a': { ...profile('org-a'), history: [], context: null } }, ccHistoryClearedAt: t },
		{ replace: true });
	assert.deepEqual(plain(Object.keys(merged.ccProfiles)), ['org-a', 'org-new']);
	for (const p of Object.values(merged.ccProfiles)) assert.deepEqual([p.history.length, p.context], [0, null]);
});

test('profiles: the two latest accounts keep a full history, and long IDs stay whole', () => {
	const t = Date.now();
	const id = 'o'.repeat(128);
	const history = Array.from({ length: 700 }, (_, i) => ({ t: t - (700 - i) * 1000, session: i % 100, weekly: 1, accountId: id }));
	let profiles = {};
	for (const [i, org] of [id, 'org-b', 'org-c'].entries()) profiles = s.upsertProfile(profiles, org, { history }, t - i * 1000);
	const counts = (map) => [id, 'org-b', 'org-c'].map((org) => map[org].history.length);
	assert.deepEqual(counts(profiles), [700, 700, 600]);
	assert.deepEqual(counts(s.mergeProfiles(profiles, profiles)), [700, 700, 600]);
	const merged = s.mergeStorageWrite({ ccHistory: history }, { ccHistory: history }, { orgId: id });
	assert.equal(merged.ccHistory.length, 700);
	assert.equal(merged.ccHistory[0].accountId, id);
});

test('storage merge: org-switch replace honours the clear tombstone', () => {
	const clearedAt = Date.now() - 60000;
	const points = [{ t: clearedAt - 1 }, { t: clearedAt + 1 }];
	const merged = s.mergeStorageWrite({ ccHistoryClearedAt: clearedAt },
		{ ccHistory: points, ccProfiles: { a: { history: points } } }, { replace: true });
	assert.deepEqual(plain(merged.ccHistory), [{ t: clearedAt + 1 }]);
	assert.deepEqual(plain(merged.ccProfiles.a.history), [{ t: clearedAt + 1 }]);
});

test('bridge: guard is the only page global, and an oversized clone is cancelled', async () => {
	let cancelled = 0;
	const response = {
		ok: true, headers: { get: (h) => (h === 'content-length' ? '99999999' : null) },
		body: { cancel: () => { cancelled++; return new Promise(() => {}); } }, clone() { return this; }
	};
	const context = vm.createContext({
		URL, Request, CustomEvent, setTimeout, clearTimeout, TextDecoder, AbortController,
		location: { origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		fetch: async () => response, postMessage() {}, addEventListener() {}, dispatchEvent() {}
	});
	context.window = context;
	const before = Object.getOwnPropertyNames(context);
	vm.runInContext(read('src/injected/bridge.js'), context);
	const added = Object.getOwnPropertyNames(context).filter((k) => !before.includes(k));
	assert.deepEqual(added, ['__claudeCounterBridgeV1']);
	assert.equal(Object.keys(context).includes('__claudeCounterBridgeV1'), false);
	await context.fetch('/api/organizations/o/chat_conversations/c?tree=true');
	await settle();
	assert.equal(cancelled, 1);
});

test('bridge client: failing listeners are isolated; dead bridge is re-injected, then retryable', async () => {
	let onMessage = null;
	let warned = 0;
	let alive = false;
	let injected = 0;
	const elements = [];
	const context = loadShared({
		crypto, console: { ...console, warn: () => { warned++; } },
		setTimeout: (fn) => setTimeout(fn, 5), // collapse handshake timeouts
		location: { origin: 'https://claude.ai' },
		addEventListener: (type, fn) => { onMessage = fn; },
		chrome: { runtime: { getURL: (p) => `chrome-extension://ext/${p}` } },
		document: {
			createElement: () => { const el = { remove() { elements.splice(elements.indexOf(el), 1); } }; return el; },
			head: { appendChild: (el) => { elements.push(el); injected++; globalThis.queueMicrotask(() => el.onload()); } }
		}
	});
	const deliver = (data) => onMessage({ source: vm.runInContext('window', context), origin: 'https://claude.ai', data: { cc: 'ClaudeCounter', ...data } });
	context.postMessage = (msg) => {
		if (alive) globalThis.queueMicrotask(() => deliver({ type: 'cc:response', requestId: msg.requestId, ok: true, payload: { bridgeVersion: 1 } }));
	};
	const CC = context.ClaudeCounter;
	vm.runInContext(read('src/content/bridge-client.js'), context);

	let reached = 0;
	CC.bridge.on('cc:generation_start', () => { throw new Error('sync'); });
	CC.bridge.on('cc:generation_start', async () => { throw new Error('async'); });
	CC.bridge.on('cc:generation_start', () => { reached++; });
	deliver({ type: 'cc:generation_start', payload: {} });
	await settle();
	assert.equal(reached, 1);
	assert.equal(warned, 2);

	assert.equal(await CC.injectBridgeOnce(), false);
	alive = true;
	assert.equal(await CC.injectBridgeOnce(), true);
	assert.equal(injected, 1, 'only the dead bridge needed another script');
	assert.equal(elements.length, 0, 'no script tag is left for the page to read');
});

test('badge: switching tabs greys out a reading that went stale without any write', async () => {
	let activated = null;
	const stored = { ccSnapshot: { usage: { five_hour: { utilization: 40 } }, state: 'ok', updatedAt: Date.now() } };
	const worker = startWorker(stored, { tabs: { onActivated: { addListener: (fn) => { activated = fn; } } } });
	await settle();
	assert.notEqual(worker.badgeColors.at(-1), '#6b7280');
	stored.ccSnapshot.updatedAt -= 3600000; // an hour passes, nothing is written
	activated({ tabId: 1 });
	await settle();
	assert.equal(worker.badgeColors.at(-1), '#6b7280');
});

test('bridge: Retry-After is read as seconds or as an HTTP date', async () => {
	const ask = async (retryAfter) => {
		const listeners = {};
		const posted = [];
		const context = vm.createContext({
			setTimeout, clearTimeout, AbortController, TextDecoder, Request, location: { origin: 'https://claude.ai' },
			history: { pushState() {}, replaceState() {} }, postMessage: (m) => posted.push(m),
			addEventListener: (type, fn) => { listeners[type] = fn; },
			fetch: async () => new globalThis.Response('{}', { status: 429, headers: retryAfter ? { 'retry-after': retryAfter } : {} })
		});
		context.window = context;
		vm.runInContext(read('src/injected/bridge.js'), context);
		const send = (kind) => listeners.message({ source: vm.runInContext('window', context), origin: 'https://claude.ai',
			data: { cc: 'ClaudeCounter', type: 'cc:request', requestId: kind, kind, payload: { orgId: 'o', conversationId: 'c' } } });
		await send('usage');
		await send('conversation');
		assert.deepEqual(posted.map((m) => [m.ok, m.payload.status]), [[true, 429], [false, 429]]);
		assert.equal(posted[0].payload.retryAfterSec, posted[1].payload.retryAfterSec);
		return posted[0].payload.retryAfterSec;
	};
	assert.equal(await ask('120'), 120);
	// HTTP dates are whole seconds, so the delay can be just under 300
	// and, if the clock crosses a second while the bridge reads it, the
	// computed delay can land a second above 300.
	const fromDate = await ask(new Date(Date.now() + 300000).toUTCString());
	assert.ok(fromDate > 290 && fromDate <= 301, `${fromDate}`);
	for (const none of [null, 'soon', '0', new Date(Date.now() - 60000).toUTCString()]) assert.equal(await ask(none), null);
});
