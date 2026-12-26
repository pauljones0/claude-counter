/**
 * Race and recovery tests: the real content orchestrator, bridge
 * client, and background worker run in a vm with fake browser APIs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { plain, settle, deferred, makeClock, makeContext, runSource } from './helpers/vm-app.mjs';
import './helpers/fixed-clock.mjs';

async function startMain({ org = 'org-a', path = '/chat/c1', stored = {}, sendMessage = null, compute = null, tokenizer, runtime = {} } = {}) {
	const clock = makeClock();
	const listeners = {};
	const usageCalls = [], conversationCalls = [], rpc = [], metrics = [], handlers = {};
	const sets = [], changeListeners = [], watches = [];
	const document = {
		cookie: `lastActiveOrg=${org}`, hidden: false,
		addEventListener: (type, fn) => { (listeners[`doc:${type}`] ??= []).push(fn); },
		querySelector: () => null, querySelectorAll: () => []
	};
	const location = { pathname: path, origin: 'https://claude.ai' };
	const context = makeContext(clock, {
		document, location, navigator: { language: 'en' },
		addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
		removeEventListener() {},
		chrome: {
			storage: { local: { get: async () => stored, set: async (v) => { sets.push(plain(v)); } },
				onChanged: { addListener: (fn) => changeListeners.push(fn) } },
			runtime: Object.assign(runtime, { sendMessage: async (msg) => {
				rpc.push(plain(msg));
				return sendMessage ? sendMessage(msg) : { ok: true, merged: msg.write };
			} })
		}
	});
	const waits = []; // selectors main.js is waiting for
	const shown = []; // usage handed to the bars
	const ui = new Proxy({ lastCachedUntilMs: null, setUsage: (u) => { shown.push(u); }, setConversationMetrics: (m) => { if (m) metrics.push(m.id); } },
		{ get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
	const call = (list, info) => { const d = deferred(); list.push({ ...info, ...d }); return d.promise; };
	Object.assign(context.ClaudeCounter, {
		DOM: { USAGE_ANCHORS: ['composer'], HEADER_ANCHORS: ['header'] },
		ui: { CounterUI: function CounterUI() { return ui; } },
		domWatch: { waitForAny: (selectors) => { waits.push(...selectors); return new Promise(() => {}); }, observe: (target, _options, callback) => {
			const w = { target, callback, live: true }; watches.push(w); return () => { w.live = false; };
		} },
		injectBridgeOnce: async () => true,
		tokenizer,
		tokens: { computeConversationMetrics: compute || (async (data) => {
			if (data.explode) throw new Error('malformed tree');
			return { id: data.id };
		}) },
		bridge: {
			on: (type, fn) => { handlers[type] = fn; },
			requestUsage: (orgId) => call(usageCalls, { orgId }),
			requestConversation: (orgId, id, opts) => call(conversationCalls, { orgId, id, reuse: !!opts?.reuse })
		}
	});
	runSource('src/content/main.js', context);
	await settle();
	return {
		clock, document, ui, waits, shown, usageCalls, conversationCalls, rpc, metrics, handlers, sets, watches,
		changed: (changes) => changeListeners.forEach((fn) => fn(changes, 'local')),
		fire: (type, event = {}) => { for (const fn of listeners[type] || []) fn(event); },
		navigate: async (to) => {
			location.pathname = to;
			for (const fn of listeners['cc:urlchange']) fn();
			await settle();
		},
		writes: (key) => rpc.filter((m) => m.type === 'cc:storage-write' && m.write[key]).map((m) => m.write[key])
	};
}

const iso = (ms) => new Date(ms).toISOString();
const body = (session, resetMs, weekly = 20) => ({ status: 200, body: {
	five_hour: { utilization: session, resets_at: iso(resetMs) },
	seven_day: { utilization: weekly, resets_at: iso(resetMs + 3 * 86400000) }
} });
const HOUR = 3600000;

test('race: a chat fetched before a switch is never shown on the next chat', async () => {
	const app = await startMain();
	assert.equal(app.conversationCalls[0].id, 'c1');
	await app.navigate('/chat/c2');
	app.conversationCalls[1].resolve({ id: 'tree-2' });
	await settle();
	app.conversationCalls[0].resolve({ id: 'tree-1' }); // slow, lands last
	await settle();
	assert.deepEqual(app.metrics, ['tree-2']);
});

test('recovery: a malformed tree does not strand the queued one', async () => {
	const app = await startMain();
	const send = (data) => app.handlers['cc:conversation']({ orgId: 'org-a', conversationId: 'c1', data });
	await Promise.all([send({ explode: true }), send({ id: 'good' })]);
	assert.deepEqual(app.metrics, ['good']);
});

test('race: org switch during a usage fetch discards it and fetches the new org', async () => {
	const app = await startMain();
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	assert.deepEqual(app.usageCalls.map((c) => c.orgId), ['org-a']);
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/new');
	app.usageCalls[0].resolve(body(90, app.clock.now() + HOUR));
	await settle();
	assert.deepEqual(app.usageCalls.map((c) => c.orgId), ['org-a', 'org-b']);
	app.usageCalls[1].resolve(body(5, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	const snaps = app.writes('ccSnapshot');
	assert.ok(snaps.length);
	for (const snap of snaps) {
		assert.equal(snap.orgId, 'org-b');
		assert.equal(snap.usage.five_hour.utilization, 5);
	}
});

test('race: a write queued before an org switch stays labelled with its own org', async () => {
	const app = await startMain();
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	app.usageCalls[0].resolve(body(40, app.clock.now() + HOUR));
	await settle();
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/new');
	await app.clock.advance(1500);
	const queued = app.rpc.find((m) => m.write?.ccSnapshot?.orgId === 'org-a');
	assert.equal(queued.orgId, 'org-a');
});

test('persistence: queued writes keep flowing after an immediate write, and flush on pagehide', async () => {
	const app = await startMain();
	const limit = (u) => app.handlers['cc:message_limit']({ windows: {
		'5h': { utilization: u, resets_at: iso(app.clock.now() + HOUR) } } });
	const latest = () => app.writes('ccSnapshot').at(-1)?.usage.five_hour.utilization;
	limit(0.1);
	// ccContext is an immediate write: it flushes the queued snapshot.
	await app.handlers['cc:conversation']({ orgId: 'org-a', conversationId: 'c1', data: { id: 't' } });
	assert.equal(latest(), 10);
	limit(0.2);
	await app.clock.advance(1500);
	assert.equal(latest(), 20);
	limit(0.3);
	app.fire('pagehide');
	assert.equal(latest(), 30);
});

test('recovery: a failed rollover refresh is retried until it succeeds', async () => {
	const app = await startMain();
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	app.usageCalls[0].resolve(body(50, app.clock.now() + 2 * 60000));
	await settle();
	await app.clock.advance(3 * 60000);
	assert.equal(app.usageCalls.length, 2);
	app.usageCalls[1].reject(new Error('Bridge request timed out (usage)'));
	await app.clock.advance(3 * 60000);
	assert.equal(app.usageCalls.length, 3);
	app.usageCalls[2].resolve(body(1, app.clock.now() + 5 * HOUR));
	await app.clock.advance(10 * 60000);
	assert.equal(app.usageCalls.length, 3); // handled: no polling loop
});

test('recovery: Retry-After on a 429 is honoured, then the state clears', async () => {
	const app = await startMain();
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	const resetMs = app.clock.now() + 2 * 60000;
	app.usageCalls[0].resolve(body(50, resetMs));
	await settle();
	const readAt = app.clock.now();
	await app.clock.advance(3 * 60000);
	app.usageCalls[1].resolve({ status: 429, body: { error: { type: 'rate_limit_error' } }, retryAfterSec: 600 });
	await app.clock.advance(9 * 60000);
	assert.equal(app.usageCalls.length, 2);
	// A throttled poll is not the user's limit: the reading stands.
	const kept = app.writes('ccSnapshot').at(-1);
	assert.equal(kept.state, 'ok');
	assert.equal(kept.updatedAt, readAt);
	const failed = app.writes('ccFetchStatus').at(-1);
	assert.equal(failed.state, 'error');
	assert.ok(failed.retryAtMs >= readAt + 600000);
	await app.clock.advance(3 * 60000);
	assert.equal(app.usageCalls.length, 3);
	app.usageCalls[2].resolve(body(50, resetMs)); // identical numbers
	await app.clock.advance(1500);
	assert.ok(app.writes('ccSnapshot').at(-1).updatedAt > readAt);
	assert.equal(app.writes('ccFetchStatus').at(-1).state, 'ok');
});

test('recovery: back online, usage and the open chat are fetched at once', async () => {
	const app = await startMain();
	const offline = () => new Error('Failed to fetch');
	app.usageCalls[0]?.reject(offline());
	for (let i = 0; i < 4; i++) { // every automatic chat retry is used up
		app.conversationCalls[i].reject(offline());
		await app.clock.advance(5 * 60000);
		app.usageCalls.at(-1).reject(offline());
		await settle();
	}
	await app.clock.advance(5 * 60000);
	app.usageCalls.at(-1).reject(offline());
	await settle();
	const before = [app.usageCalls.length, app.conversationCalls.length];
	app.fire('online');
	await settle();
	assert.deepEqual([app.usageCalls.length, app.conversationCalls.length], before.map((n) => n + 1));
	app.usageCalls.at(-1).resolve(body(30, app.clock.now() + HOUR));
	app.conversationCalls.at(-1).resolve({ id: 'tree' });
	await settle();
	assert.deepEqual(app.metrics, ['tree']);
	app.fire('online'); // nothing failed since: nothing to do
	await settle();
	assert.deepEqual([app.usageCalls.length, app.conversationCalls.length], before.map((n) => n + 1));
});

test('recovery: coming back online does not cut short a wait the server asked for', async () => {
	const app = await startMain();
	await app.clock.advance(1000);
	app.usageCalls[0].resolve({ status: 429, body: null, retryAfterSec: 600 });
	app.conversationCalls[0].reject(Object.assign(new Error('Conversation fetch 429'), { status: 429, retryAfterSec: 600 }));
	await settle();
	app.fire('online');
	await settle();
	assert.equal(app.usageCalls.length, 1);
	assert.equal(app.conversationCalls.length, 1);
});

test('recovery: a connection failure followed by a 429 still waits as the server asked', async () => {
	const app = await startMain();
	app.usageCalls[0]?.reject(new Error('Failed to fetch'));
	app.conversationCalls[0].reject(new Error('Failed to fetch'));
	await app.clock.advance(5 * 60000);
	assert.deepEqual([app.usageCalls.length, app.conversationCalls.length], [2, 2]);
	app.conversationCalls[1].reject(Object.assign(new Error('Conversation fetch 429'), { status: 429, retryAfterSec: 600 }));
	app.usageCalls[1].resolve({ status: 429, body: null, retryAfterSec: 600 });
	await settle();
	app.fire('online');
	await app.clock.advance(5 * 60000);
	assert.equal(app.usageCalls.length, 2);
	assert.equal(app.conversationCalls.length, 2);
	await app.clock.advance(6 * 60000);
	assert.equal(app.conversationCalls.length, 3);
});

test('recovery: a usage fetch lost while coming back online is repeated at once, one time', async () => {
	const app = await startMain({ path: '/new' });
	assert.equal(app.usageCalls.length, 1);
	app.fire('online');
	app.usageCalls[0].reject(new Error('Failed to fetch'));
	await settle();
	assert.equal(app.usageCalls.length, 2);
	app.usageCalls[1].reject(new Error('Failed to fetch'));
	await settle();
	assert.equal(app.usageCalls.length, 2); // the usual backoff again
	assert.equal(app.writes('ccFetchStatus').at(-1).state, 'error');
});

test('recovery: a hidden tab coming online asks only when looked at', async () => {
	const app = await startMain();
	app.usageCalls[0]?.reject(new Error('Failed to fetch'));
	for (let i = 0; i < 4; i++) {
		app.conversationCalls[i].reject(new Error('Failed to fetch'));
		await app.clock.advance(5 * 60000);
	}
	app.document.hidden = true;
	app.fire('doc:visibilitychange');
	app.fire('online');
	await settle();
	assert.equal(app.conversationCalls.length, 4);
	app.document.hidden = false;
	app.fire('doc:visibilitychange');
	await settle();
	assert.equal(app.conversationCalls.length, 5);
});

test('race: an outdated chat fetch that fails does not schedule its own retry', async () => {
	const app = await startMain();
	const offline = () => new Error('Failed to fetch');
	app.conversationCalls[0].reject(offline());
	await app.clock.advance(31000);
	assert.equal(app.conversationCalls.length, 2);
	app.fire('online'); // the second is still under way
	await settle();
	assert.equal(app.conversationCalls.length, 3);
	app.conversationCalls[2].resolve({ id: 'tree' });
	await settle();
	app.conversationCalls[1].reject(offline());
	await app.clock.advance(HOUR);
	assert.equal(app.conversationCalls.length, 3);
});

test('recovery: a Retry-After of hours is kept, but not across a clock set back', async () => {
	const wait = async (shiftMs) => {
		const app = await startMain({ path: '/new' });
		app.usageCalls[0].resolve({ status: 429, body: null, retryAfterSec: 3 * 3600 });
		await settle();
		app.clock.shift(shiftMs);
		await app.clock.advance(2 * HOUR);
		return app.usageCalls.length;
	};
	assert.equal(await wait(0), 1);
	assert.ok(await wait(-6 * HOUR) > 1, 'not stuck for nine hours');
});

test('settings: a choice that cannot be saved is retried, then taken back', async () => {
	const failing = (times, stored = {}) => startMain({ path: '/new', stored, sendMessage: (msg) =>
		(msg.write.ccSettings && times-- > 0 ? { ok: false, error: 'quota' } : { ok: true, merged: msg.write }) });
	const shown = (app) => { const seen = []; app.ui.applySettings = (v) => seen.push(v.compactRow); return seen; };

	const once = await failing(1);
	const kept = shown(once);
	once.ui.onCompactChange(true);
	await once.clock.advance(60000);
	assert.deepEqual(once.writes('ccSettings'), [{ compactRow: true }, { compactRow: true }]);
	assert.deepEqual(kept, []);

	const never = await failing(Infinity, { ccSettings: { compactRow: false } });
	const reverted = shown(never);
	never.ui.onCompactChange(true);
	await never.clock.advance(60000);
	assert.equal(never.writes('ccSettings').length, 3);
	assert.deepEqual(reverted, [false]);

	const changedMind = await failing(1);
	changedMind.ui.onCompactChange(true);
	await settle();
	changedMind.ui.onCompactChange(false);
	await changedMind.clock.advance(60000);
	assert.deepEqual(changedMind.writes('ccSettings'), [{ compactRow: true }, { compactRow: false }]);
});

test('reminder: arming that could not be saved is tried again on a later tick', async () => {
	let failures = 1;
	const app = await startMain({ path: '/new', stored: { ccSettings: { queueReminder: true } }, sendMessage: (msg) =>
		(msg.write?.ccQueueReminder && failures-- > 0 ? { ok: false, error: 'quota' } : { ok: true, merged: msg.write }) });
	app.usageCalls[0].resolve(body(50, app.clock.now() + HOUR));
	await app.clock.advance(3 * 60000);
	const armed = app.writes('ccQueueReminder');
	assert.equal(armed.length, 2, 'once refused, once saved, then left alone');
	assert.deepEqual(armed[0], armed[1]);
});

// ---------- Org isolation and the single-writer contract ----------

const sse = (u, resetMs, extra = {}) => ({ windows: { '5h': { utilization: u, resets_at: iso(resetMs) } }, ...extra });

test('writer: a refusal is final; only an unreachable worker allows a direct write', async () => {
	const refused = await startMain({ sendMessage: () => ({ ok: false, error: 'write too large' }) });
	refused.handlers['cc:message_limit'](sse(0.1, refused.clock.now() + HOUR));
	await refused.clock.advance(1500);
	assert.ok(refused.writes('ccSnapshot').length);
	assert.deepEqual(refused.sets, []);

	const offline = await startMain({ sendMessage: () => { throw new Error('no receiver'); } });
	offline.handlers['cc:message_limit'](sse(0.1, offline.clock.now() + HOUR));
	await offline.clock.advance(1500);
	assert.equal(offline.sets.length, 1);
	assert.equal(offline.sets[0].ccSnapshot.usage.five_hour.utilization, 10);
	assert.equal('ccSchemaVersion' in offline.sets[0], false); // never migrates
});

test('writer: a dropped reply is asked once more before writing directly', async () => {
	let asked = 0;
	const app = await startMain({ sendMessage: (msg) => {
		if (msg.write?.ccSnapshot && ++asked === 1) throw new Error('message port closed before a response was received');
		return { ok: true, merged: msg.write };
	} });
	app.handlers['cc:message_limit'](sse(0.1, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	assert.equal(asked, 2);
	assert.deepEqual(app.sets, []); // the restarted worker did the write
});

test('org: a late reply for the previous org is not adopted by the new one', async () => {
	const reply = deferred();
	const leaked = { t: 5, session: 99, accountId: 'org-a' };
	const app = await startMain({ path: '/new', sendMessage: (msg) =>
		(msg.write.ccSnapshot?.orgId === 'org-a' ? reply.promise : { ok: true, merged: msg.write }) });
	app.handlers['cc:message_limit'](sse(0.4, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/recents');
	reply.resolve({ ok: true, merged: { ccHistory: [leaked], ccProfiles: { 'org-a': { history: [leaked] } } } });
	await settle();
	app.usageCalls.at(-1).resolve(body(5, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	const history = app.writes('ccHistory').at(-1);
	assert.ok(history.length);
	assert.ok(history.every((pt) => pt.accountId === 'org-b'));
});

test('org: stream readings follow the request org, and late ones are dropped', async () => {
	const app = await startMain();
	const send = (u, orgId) => app.handlers['cc:message_limit'](sse(u, app.clock.now() + HOUR, { orgId }));
	send(0.3, 'org-z'); // neither current nor in the cookie
	app.handlers['cc:limit_refused']({ error: { type: 'rate_limit_error' }, status: null, orgId: 'org-z' });
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').length, 0);
	app.document.cookie = 'lastActiveOrg=org-b'; // switched, no navigation yet
	send(0.5, 'org-b');
	send(0.9, 'org-a');
	await app.clock.advance(1500);
	// Only the page-writable cookie names org-b: shown, not stored yet.
	assert.equal(app.shown.at(-1).five_hour.utilization, 50);
	assert.equal(app.writes('ccSnapshot').length, 0);
	assert.equal(app.usageCalls.at(-1).orgId, 'org-b'); // confirmation asked for
	send(0.6, 'org-b'); // newer than the answer below, which only confirms
	app.usageCalls.at(-1).resolve(body(1, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	assert.equal(app.rpc.find((m) => m.write?.ccSnapshot).replace, true);
	assert.deepEqual(app.writes('ccSnapshot').map((x) => [x.orgId, x.usage.five_hour.utilization]), [['org-b', 60]]);
	assert.deepEqual(app.writes('ccHistory').at(-1).map((pt) => pt.accountId), ['org-b', 'org-b']);
});

test('org: a held reading is stored once another tab confirms the account', async () => {
	const app = await startMain({ path: '/new' });
	app.document.cookie = 'lastActiveOrg=org-b';
	app.handlers['cc:message_limit'](sse(0.5, app.clock.now() + HOUR, { orgId: 'org-b' }));
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').length, 0);
	app.changed({ ccSnapshot: { newValue: { orgId: 'org-b', updatedAt: 1, usage: { five_hour: { utilization: 1 } } } } });
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').at(-1).usage.five_hour.utilization, 50);
});

test('org: startup on an account storage does not know keeps the old state until confirmed', async () => {
	const t = Date.now();
	const app = await startMain({ path: '/new', org: 'org-b', stored: {
		ccSnapshot: { orgId: 'org-a', updatedAt: t, usage: { five_hour: { utilization: 9 } } }
	} });
	app.handlers['cc:message_limit'](sse(0.5, app.clock.now() + HOUR, { orgId: 'org-b' }));
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').length, 0);
	app.usageCalls.at(-1).resolve(body(51, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').at(-1).orgId, 'org-b');
});

test('org: a no-limits answer also confirms a switch and replaces old live state', async () => {
	const app = await startMain({ path: '/new' });
	app.handlers['cc:message_limit'](sse(0.4, app.clock.now() + HOUR));
	await settle();
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/recents');
	assert.equal(app.rpc.some((m) => m.replace), false); // unconfirmed
	app.usageCalls.at(-1).resolve({ status: 200, body: { five_hour: null, seven_day: null } });
	await app.clock.advance(1500);
	const replace = app.rpc.find((m) => m.replace);
	assert.deepEqual(replace.write.ccHistory, []);
	// Profiles go as a merge, never a wholesale replace.
	assert.equal('ccProfiles' in replace.write, false);
	assert.ok(app.writes('ccProfiles').at(-1)['org-a']);
	assert.equal(app.writes('ccSnapshot').at(-1).state, 'no-limits');
});

test('org: switching without account profiles wipes profiles and the forecast log', async () => {
	const app = await startMain({ path: '/new', stored: { ccSettings: { keepAccountProfiles: false } } });
	app.handlers['cc:message_limit'](sse(0.4, app.clock.now() + HOUR));
	await settle();
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/recents');
	app.usageCalls.at(-1).resolve(body(5, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	const { write } = app.rpc.find((m) => m.replace);
	assert.deepEqual([write.ccProfiles, write.ccForecastLog, write.ccHistory], [{}, [], []]);
});

test('org: another account\'s context from a different tab is ignored', async () => {
	const app = await startMain();
	const context = (orgId) => ({ ccContext: { newValue: { orgId, planningTokens: 1, updatedAt: app.clock.now() } } });
	app.changed(context('org-b'));
	app.handlers['cc:measured_usage']({ input_tokens: 500, output_tokens: 5 });
	await settle();
	assert.equal(app.writes('ccContext').length, 0);
	app.changed(context('org-a'));
	app.handlers['cc:measured_usage']({ input_tokens: 500, output_tokens: 5 });
	await settle();
	assert.equal(app.writes('ccContext').at(-1)?.orgId, 'org-a');
});

test('usage: repeated stream readings are skipped, a bucket-only change is stored', async () => {
	const app = await startMain({ path: '/new' });
	const resetMs = app.clock.now() + HOUR;
	const send = async (opus) => {
		app.handlers['cc:message_limit']({ windows: {
			'5h': { utilization: 0.1, resets_at: iso(resetMs) },
			'7d': { utilization: 0.2, resets_at: iso(resetMs) },
			'7d_opus': { utilization: opus, resets_at: iso(resetMs) }
		} });
		await app.clock.advance(1500);
		return app.writes('ccSnapshot').length;
	};
	assert.equal(await send(0.3), 1);
	assert.equal(await send(0.3), 1);
	assert.equal(await send(0.6), 2);
	assert.ok(app.writes('ccSnapshot').at(-1).usage.buckets.some((b) => b.pct === 60));
});

test('tokenizer arriving late: the estimate is recounted once, unless superseded', async () => {
	let exact = false;
	const loads = [];
	const app = await startMain({
		compute: async (data) => ({ id: `${data.id}:${exact ? 'exact' : 'estimate'}`, tokenizerLoaded: exact }),
		tokenizer: { ensureLoadedIdle: () => { const d = deferred(); loads.push(d); return d.promise; } }
	});
	const send = (id) => app.handlers['cc:conversation']({ orgId: 'org-a', conversationId: 'c1', data: { id } });
	await send('old');
	await send('new');
	assert.deepEqual(app.metrics, ['old:estimate', 'new:estimate']);
	exact = true;
	for (const d of loads) d.resolve(true);
	await settle();
	assert.deepEqual(app.metrics.slice(2), ['new:exact']);
	assert.equal(loads.length, 2, 'an exact count asks for nothing more');
});

/** An open chat with a composer the test can type into. */
async function startDraft(opts = {}) {
	const app = await startMain(opts);
	const composer = { value: '', closest: () => null };
	const previews = [];
	app.ui.setPreSend = (f) => previews.push(f && plain(f));
	app.document.querySelector = (sel) => (sel.includes('contenteditable="true"][role') ? composer : null);
	return { app, composer, previews, type: async (text) => {
		composer.value = text;
		app.fire('doc:input');
		await app.clock.advance(400);
	} };
}

test('draft: the forecast goes cold when the cache expires under it', async () => {
	let cachedUntil = 0;
	const { app, previews, type } = await startDraft({
		compute: async (data) => ({ id: data.id, planningTokens: 100000, cachedUntil }) });
	cachedUntil = app.clock.now() + 90000;
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	await type('x'.repeat(3500));
	const warm = previews.at(-1);
	assert.equal(warm.cacheWarm, true);
	await app.clock.advance(3 * 60000); // untouched draft
	const cold = previews.at(-1);
	assert.equal(cold.cacheWarm, false);
	assert.ok(cold.weightedTokens > warm.weightedTokens);
});

test('draft: sending clears the preview without an input event; a kept draft returns', async () => {
	const { app, composer, previews, type } = await startDraft();
	await type('hello there');
	assert.ok(previews.at(-1));
	composer.value = ''; // emptied by script
	app.handlers['cc:generation_start']();
	assert.equal(previews.at(-1), null);
	await app.clock.advance(5000);
	assert.equal(previews.at(-1), null);
	// The reading that follows is filed under the message that was sent.
	app.handlers['cc:message_limit'](sse(0.4, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	assert.ok(app.writes('ccHistory').at(-1).at(-1).weightedTokens > 0);
	assert.equal(app.writes('ccHistory').at(-1).at(-1).effort, undefined); // "auto" is a setting, not a level
	// A retry elsewhere in the chat does not touch the composer.
	await type('still writing');
	app.handlers['cc:generation_start']();
	assert.equal(previews.at(-1), null);
	await app.clock.advance(2000);
	assert.ok(previews.at(-1));
});

test('draft: a poll before billing does not claim the send; a zero rise is recorded', async () => {
	const { app, type } = await startDraft();
	const resetMs = app.clock.now() + HOUR;
	app.usageCalls[0].resolve(body(40, resetMs));
	await settle();
	const send = async (text) => { await type(text); app.handlers['cc:generation_start'](); };
	const log = () => (app.writes('ccForecastLog').at(-1) || []).filter((o) => o.window === 'session').map((o) => Math.round(o.actualPct));
	await send('hello there');
	app.changed({ ccRefreshRequest: { newValue: 1 } });
	await settle();
	app.usageCalls[1].resolve(body(40, resetMs)); // nothing billed yet
	await settle();
	assert.deepEqual(log(), []);
	app.handlers['cc:message_limit'](sse(0.42, resetMs));
	await settle();
	await app.clock.advance(1500);
	assert.deepEqual(log(), [2]);
	await send('ok');
	app.handlers['cc:message_limit'](sse(0.42, resetMs)); // too small to show
	await settle();
	await app.clock.advance(1500);
	assert.deepEqual(log(), [2, 0]);
	assert.deepEqual(plain(app.writes('ccHistory').at(-1)).slice(-2).map((p) => [Math.round(p.session), p.weightedTokens > 0]), [[42, true], [42, true]]);
});

test('draft: real token counts are used once the tokenizer is loaded', async () => {
	let loaded = false;
	const { previews, type } = await startDraft({ tokenizer: {
		isLoaded: () => loaded, countTokens: (t) => t.length, ensureLoadedIdle: async () => false } });
	await type('漢'.repeat(700));
	assert.equal(previews.at(-1).draftTokens, 200); // characters / 3.5
	loaded = true;
	await type('漢'.repeat(701));
	assert.ok(previews.at(-1).draftTokens >= 701);
	await type('漢'.repeat(50000)); // sampled, then scaled
	assert.ok(previews.at(-1).draftTokens >= 50000);
});

test('usage: an unchanged refresh still renews the reading', async () => {
	const app = await startMain({ path: '/new' });
	const resetMs = app.clock.now() + HOUR;
	app.usageCalls[0].resolve(body(50, resetMs));
	await app.clock.advance(60000);
	const first = app.writes('ccSnapshot').at(-1).updatedAt;
	app.changed({ ccRefreshRequest: { newValue: 1 } });
	await settle();
	app.usageCalls[1].resolve(body(50, resetMs));
	await app.clock.advance(1500);
	assert.ok(app.writes('ccSnapshot').at(-1).updatedAt > first);
	assert.equal(app.writes('ccFetchStatus').at(-1).state, 'ok');
});

test('race: a newer payload for the same chat cancels the running count', async () => {
	const runs = [];
	const app = await startMain({ compute: (data, { isStale }) => {
		const d = deferred();
		runs.push({ isStale, finish: () => d.resolve(isStale() ? null : { id: data.id }) });
		return d.promise;
	} });
	const send = (data) => app.handlers['cc:conversation']({ orgId: 'org-a', conversationId: 'c1', data });
	const first = send({ id: 'v1' });
	send({ error: 'not a tree' });
	assert.equal(runs[0].isStale(), false, 'an unusable payload cancels nothing');
	send({ id: 'v2' });
	assert.equal(runs[0].isStale(), true);
	runs[0].finish();
	await settle();
	runs[1].finish();
	await first;
	assert.deepEqual(app.metrics, ['v2']);
});

test('startup: the home page fetches usage only when nothing is stored', async () => {
	const fresh = await startMain({ path: '/new' });
	assert.equal(fresh.usageCalls.length, 1);
	const usage = (resetMs) => ({ ccSnapshot: { usage: body(50, resetMs).body, state: 'ok', updatedAt: Date.now(), orgId: 'org-a' } });
	const stored = await startMain({ path: '/new', stored: usage(Date.now() + HOUR) });
	assert.equal(stored.usageCalls.length, 0);
	// Stored numbers whose window already ended refresh at once.
	const ended = await startMain({ path: '/new', stored: usage(Date.now() - 60000) });
	assert.equal(ended.usageCalls.length, 1);
});

test('export: fetches the chat on demand and falls back to the last tree', async () => {
	const app = await startMain();
	const names = [];
	app.document.createElement = () => ({ click() { names.push(this.download); } });
	app.conversationCalls[0].resolve({ id: 't', name: 'Counted', chat_messages: [] });
	await settle();
	const online = app.ui.onExportConversation();
	app.ui.onExportConversation(); // double click: one download
	assert.equal(app.conversationCalls.length, 2);
	app.conversationCalls[1].resolve({ name: 'Fresh', chat_messages: [] });
	await online;
	const offline = app.ui.onExportConversation();
	app.conversationCalls[2].reject(new Error('offline'));
	await offline;
	assert.deepEqual(names, ['fresh.md', 'counted.md']);
});

// ---------- Preserving and replacing good readings ----------

/** A running tab on the home page holding one good endpoint reading. */
async function withReading(session = 50, weekly = 20, resetIn = HOUR, opts = {}) {
	const app = await startMain({ path: '/new', ...opts });
	const resetMs = app.clock.now() + resetIn;
	app.usageCalls[0].resolve(body(session, resetMs, weekly));
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').at(-1).usage.five_hour.utilization, session);
	return { ...app, resetMs, last: () => app.writes('ccSnapshot').at(-1),
		refresh: async (reply) => {
			const before = app.usageCalls.length;
			app.changed({ ccRefreshRequest: { newValue: app.clock.now() } });
			await settle();
			assert.equal(app.usageCalls.length, before + 1, 'refresh reached the endpoint');
			app.usageCalls.at(-1).resolve(reply);
			await app.clock.advance(1500);
		} };
}

test('readings: an unreadable frame or answer never erases the stored one', async () => {
	const app = await withReading();
	const count = app.writes('ccSnapshot').length;
	for (const frame of [{ windows: {} }, { windows: { '5h': null } }, { five_hour: { utilization: 'x' } }, { limits: [] }]) {
		app.handlers['cc:message_limit'](frame);
		await app.clock.advance(1500);
	}
	await app.refresh({ status: 200, body: { five_hour: { used: 'new shape' }, seven_day: null } });
	assert.equal(app.writes('ccSnapshot').length, count);
	assert.equal(app.shown.at(-1).five_hour.utilization, 50);
	assert.equal(app.writes('ccFetchStatus').at(-1).state, 'error');
});

test('readings: top-level stream windows count, and keep the other window', async () => {
	const app = await withReading();
	app.handlers['cc:message_limit']({ five_hour: { utilization: 0.61, resets_at: iso(app.resetMs) } });
	await app.clock.advance(1500);
	assert.equal(app.last().usage.five_hour.utilization, 61);
	assert.equal(app.last().usage.seven_day.utilization, 20);
});

test('readings: no limits after good data clears the bars, here and in other tabs', async () => {
	const app = await withReading();
	await app.refresh({ status: 200, body: { five_hour: null, seven_day: null } });
	assert.equal(app.last().state, 'no-limits');
	assert.equal(app.shown.at(-1), null);
	const other = await withReading();
	other.changed({ ccSnapshot: { newValue: { ...app.last(), updatedAt: other.clock.now() + 1 } } });
	assert.equal(other.shown.at(-1), null);
});

test('readings: a session-only zero is accepted while weekly usage is known', async () => {
	const app = await withReading();
	app.handlers['cc:message_limit'](sse(0, app.clock.now() + 5 * HOUR));
	await app.clock.advance(1500);
	assert.equal(app.last().usage.five_hour.utilization, 0);
	assert.equal(app.last().usage.seven_day.utilization, 20);
});

test('readings: an early all-zero reset is believed once the endpoint repeats it', async () => {
	const app = await withReading();
	const zero = () => body(0, app.clock.now() + 5 * HOUR, 0);
	await app.refresh(zero());
	await app.refresh(zero()); // seconds later: proves nothing
	assert.equal(app.last().usage.five_hour.utilization, 50);
	const asked = app.usageCalls.length;
	await app.clock.advance(6 * 60000);
	assert.equal(app.usageCalls.length, asked + 1, 'asks again by itself');
	app.usageCalls.at(-1).resolve(zero());
	await app.clock.advance(1500);
	assert.equal(app.last().usage.five_hour.utilization, 0);

	// A normal reading in between withdraws the suspicion.
	const glitch = await withReading();
	await glitch.refresh(zero());
	await glitch.refresh(body(51, glitch.resetMs));
	await glitch.clock.advance(6 * 60000);
	await glitch.refresh(zero());
	assert.equal(glitch.last().usage.five_hour.utilization, 51);
});

test('rollover: an answer still naming the old window is retried with growing gaps', async () => {
	const app = await withReading(50, 20, 2 * 60000);
	const at = [];
	for (let minute = 0; minute < 18; minute++) {
		await app.clock.advance(60000);
		if (app.usageCalls.length > at.length + 1) {
			at.push(minute);
			app.usageCalls.at(-1).resolve(body(50, app.resetMs));
			await settle();
		}
	}
	assert.ok(at.length >= 3 && at.length <= 6, `asked ${at.length} times`);
	assert.ok(at.at(-1) - at.at(-2) > at[1] - at[0]);
});

test('stale: visible bars refresh once they count as old, not after an hour', async () => {
	const app = await withReading(50, 20, 5 * HOUR);
	await app.clock.advance(18 * 60000);
	assert.equal(app.usageCalls.length, 1);
	await app.clock.advance(4 * 60000);
	assert.equal(app.usageCalls.length, 2);
	const old = { ccSnapshot: { usage: body(50, Date.now() + HOUR).body, state: 'ok', updatedAt: Date.now() - 30 * 60000, orgId: 'org-a' } };
	assert.equal((await startMain({ path: '/new', stored: old })).usageCalls.length, 1);
});

test('startup: a hung chat fetch does not hold up usage', async () => {
	const app = await startMain();
	assert.equal(app.conversationCalls.length, 1);
	assert.equal(app.usageCalls.length, 1);
});

test('chat fetch: transient failures retry with a bound; final ones and old chats do not', async () => {
	const fail = (status, retryAfterSec) => Object.assign(new Error(`Conversation fetch ${status}`), { status, retryAfterSec });
	const app = await startMain();
	app.conversationCalls[0].reject(fail(429, 120));
	await app.clock.advance(110000);
	assert.equal(app.conversationCalls.length, 1, 'Retry-After honoured');
	await app.clock.advance(20000);
	assert.equal(app.conversationCalls.length, 2);
	app.conversationCalls[1].reject(new Error('Bridge request timed out (conversation)'));
	await app.clock.advance(61000);
	app.conversationCalls[2].resolve({ id: 'late' });
	await settle();
	assert.deepEqual(app.metrics, ['late']);

	const gone = await startMain();
	gone.conversationCalls[0].reject(fail(404));
	await gone.clock.advance(HOUR);
	assert.equal(gone.conversationCalls.length, 1);

	const left = await startMain();
	left.conversationCalls[0].reject(fail(503));
	await settle();
	await left.navigate('/new');
	await left.clock.advance(HOUR);
	assert.equal(left.conversationCalls.length, 1);

	const down = await startMain();
	for (let i = 0; i < 6; i++) {
		down.conversationCalls.at(-1).reject(fail(503));
		await down.clock.advance(10 * 60000);
	}
	assert.equal(down.conversationCalls.length, 4);
});

test('clear history: an org switch afterwards cannot bring it back', async () => {
	const app = await withReading();
	const clearedAt = app.clock.now();
	await app.clock.advance(1000);
	app.changed({ ccHistoryClearedAt: { newValue: clearedAt }, ccHistory: { newValue: [] } });
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/recents');
	app.usageCalls.at(-1).resolve(body(5, app.clock.now() + HOUR));
	await app.clock.advance(1500);
	assert.deepEqual(app.writes('ccProfiles').at(-1)['org-a'].history, []);
	const sentFrom = app.rpc.length;
	app.document.cookie = 'lastActiveOrg=org-a';
	await app.navigate('/new');
	const replaced = app.rpc.slice(sentFrom).find((m) => m.replace);
	assert.deepEqual(replaced.write.ccHistory, []);
});

test('update: an orphaned tab says so and stops writing', async () => {
	const runtime = { id: 'ext' };
	const app = await withReading(50, 20, HOUR, { runtime });
	let notices = 0;
	app.ui.setReloadNeeded = () => { notices++; };
	const sent = app.rpc.length;
	delete runtime.id; // what Chrome does when the extension is replaced
	app.handlers['cc:message_limit'](sse(0.7, app.resetMs));
	await app.clock.advance(3 * 60000);
	assert.equal(app.rpc.length, sent);
	assert.equal(notices, 1);
	assert.equal(app.shown.at(-1).five_hour.utilization, 70); // bars still live
});

test('chat fetch: skipped when the page\'s own tree already arrived; retries never reuse', async () => {
	const app = await startMain();
	assert.equal(app.conversationCalls[0].reuse, true);
	app.conversationCalls[0].reject(new Error('Bridge request timed out (conversation)'));
	await app.clock.advance(60000);
	assert.equal(app.conversationCalls[1].reuse, false);
	app.conversationCalls[1].resolve({ id: 't' });
	await app.navigate('/chat/c1/x'); // same chat, tree in hand
	assert.equal(app.conversationCalls.length, 2);
	await app.navigate('/chat/c2');
	assert.equal(app.conversationCalls.length, 3);
});

test('tokenizer: not loaded while nothing on the page counts tokens, then on demand', async () => {
	let loads = 0;
	const off = { ccSettings: { showTokens: false, showPreSendForecast: false } };
	const app = await startMain({ stored: off,
		compute: async (data) => ({ id: data.id, tokenizerLoaded: loads > 0 }),
		tokenizer: { ensureLoadedIdle: async () => { loads++; return true; } } });
	app.conversationCalls[0].resolve({ id: 't' });
	await settle();
	assert.equal(loads, 0);
	app.changed({ ccSettings: { newValue: { showTokens: true, showPreSendForecast: false } } });
	await settle();
	assert.equal(loads, 1);
	assert.deepEqual(app.metrics, ['t', 't']);
});

test('draft: typing stores at most one preview a second and sends nothing else early', async () => {
	const { app, type } = await startDraft();
	const sent = () => app.rpc.filter((m) => m.write && 'ccDraft' in m.write).length;
	for (let i = 1; i <= 10; i++) await type('word '.repeat(100 * i)); // 4 seconds
	assert.ok(sent() >= 1 && sent() <= 4, `${sent()} writes`);
	await app.clock.advance(1500);
	assert.ok(app.writes('ccDraft').at(-1).forecast.draftTokens > 1000);
});

// ---------- Bridge client ----------

function startBridgeClient(respond) {
	const clock = makeClock();
	const sent = [];
	let onMessage, source;
	const deliver = (data) => onMessage({ source, origin: 'https://claude.ai', data });
	const context = makeContext(clock, {
		location: { origin: 'https://claude.ai' }, crypto: globalThis.crypto,
		addEventListener: (type, fn) => { onMessage = fn; },
		postMessage: (msg) => {
			sent.push(msg);
			const reply = respond(sent.length);
			if (reply) deliver({ cc: 'ClaudeCounter', type: 'cc:response', requestId: msg.requestId, ...reply });
		}
	});
	source = vm.runInContext('window', context);
	runSource('src/content/bridge-client.js', context);
	return { clock, sent, deliver, bridge: context.ClaudeCounter.bridge };
}
const LIMITED = { ok: false, error: 'Rate limited or replayed bridge request' };

test('bridge client: spacing refusals retry with a bound, and stop when superseded', async () => {
	const ok = startBridgeClient((n) => (n === 1 ? LIMITED : { ok: true, payload: { id: 'x' } }));
	const result = ok.bridge.requestConversation('org-a', 'c1');
	await ok.clock.advance(1000);
	assert.equal((await result).id, 'x');
	assert.notEqual(ok.sent[0].requestId, ok.sent[1].requestId);

	const always = startBridgeClient(() => LIMITED);
	const bounded = assert.rejects(always.bridge.requestUsage('org-a'), /Rate limited/);
	await always.clock.advance(60000);
	await bounded;
	assert.equal(always.sent.length, 3);

	const gone = startBridgeClient(() => LIMITED);
	const superseded = assert.rejects(
		gone.bridge.requestConversation('org-a', 'c1', { isCurrent: () => false }), /superseded/);
	await gone.clock.advance(60000);
	await superseded;
	assert.equal(gone.sent.length, 1);

	const failed = startBridgeClient(() => ({ ok: false, error: 'Conversation fetch 500' }));
	await assert.rejects(failed.bridge.requestConversation('org-a', 'c1'), /500/);
	assert.equal(failed.sent.length, 1); // upstream errors are not retried here
});

test('bridge client: unreadable response rejects now, not at the timeout', async () => {
	const app = startBridgeClient(() => ({ ok: true, payload: { blob: 'x'.repeat(2000000) } }));
	await assert.rejects(app.bridge.requestUsage('org-a'), /Invalid bridge response/);
});

test('bridge client: failures carry status and Retry-After; big chats fit, big usage does not', async () => {
	const limited = startBridgeClient(() => ({ ok: false, payload: { status: 429, retryAfterSec: 90 }, error: 'Conversation fetch 429' }));
	await assert.rejects(limited.bridge.requestConversation('org-a', 'c1'), { status: 429, retryAfterSec: 90 });
	const chat = { chat_messages: [{ attachments: [{ extracted_content: 'x'.repeat(3 * 1048576) }] }] };
	const big = startBridgeClient(() => ({ ok: true, payload: chat }));
	assert.equal(await big.bridge.requestConversation('org-a', 'c1'), chat);
	const huge = startBridgeClient(() => ({ ok: true, payload: { parts: Array(20).fill('x'.repeat(1048576)) } }));
	await assert.rejects(huge.bridge.requestConversation('org-a', 'c1'), /over budget/);
});

test('bridge client: over the rate limit the newest reading arrives late, not never', async () => {
	const app = startBridgeClient(() => null);
	const seen = [];
	app.bridge.on('cc:message_limit', (p) => seen.push(p.limits[0].n));
	for (let n = 1; n <= 50; n++) app.deliver({ cc: 'ClaudeCounter', type: 'cc:message_limit', payload: { limits: [{ n }] } });
	assert.deepEqual(seen, [1, 2]);
	await app.clock.advance(10000);
	assert.deepEqual(seen, [1, 2, 50]);
});

// ---------- Background worker ----------

function startBackground({ store = {}, quotaBytes = Infinity, createNotification = async () => {} } = {}) {
	const messageListeners = [];
	const changeListeners = [];
	const event = { addListener() {} };
	const chrome = {
		storage: {
			local: {
				get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, plain(store[k])])),
				set: async (values) => {
					const next = { ...store, ...plain(values) };
					if (JSON.stringify(next).length > quotaBytes) throw new Error('QUOTA_BYTES quota exceeded');
					Object.assign(store, next);
				}
			},
			onChanged: { addListener: (fn) => changeListeners.push(fn) }
		},
		runtime: { id: 'ext', getURL: (p) => p, onInstalled: event, onStartup: event,
			onMessage: { addListener: (fn) => messageListeners.push(fn) } },
		action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
		notifications: { create: createNotification, onClicked: event },
		permissions: { contains: async () => true }
	};
	const context = makeContext(makeClock(), { chrome, navigator: { language: 'en' } });
	runSource('src/background.js', context);
	return {
		store,
		changed: (changes) => changeListeners.forEach((fn) => fn(changes, 'local')),
		write: (write, extra = {}) => new Promise((resolve) => {
			messageListeners[0]({ type: 'cc:storage-write', write, ...extra },
				{ id: 'ext', url: 'https://claude.ai/new' }, resolve);
		})
	};
}
const points = (n, end = Date.now()) => Array.from({ length: n }, (_, i) =>
	({ t: end - (n - i) * 600000, session: i % 100, weekly: 5 }));

test('quota: background sheds oldest history, keeps the new snapshot, and stays writable', async () => {
	const history = points(1500);
	const bg = startBackground({ store: { ccHistory: history, ccSettings: { theme: 'dark' } }, quotaBytes: 40000 });
	const snap = { usage: { five_hour: { utilization: 42 } }, state: 'ok', updatedAt: Date.now(), orgId: 'org-a' };
	const res = await bg.write({ ccSnapshot: snap });
	assert.equal(res.ok, true);
	assert.equal(bg.store.ccSnapshot.usage.five_hour.utilization, 42);
	assert.equal(bg.store.ccSettings.theme, 'dark');
	assert.equal(bg.store.ccHistory.length, 500);
	assert.equal(bg.store.ccHistory.at(-1).t, history.at(-1).t);
	// Hopeless quota reports failure, and the write chain survives it.
	const full = startBackground({ quotaBytes: 10 });
	assert.equal((await full.write({ ccSnapshot: snap })).ok, false);
	assert.match((await full.write({ ccSnapshot: snap })).error, /quota/i);
});

test('worker restart: a fresh worker merges with storage instead of overwriting it', async () => {
	const store = {};
	const [older, newer] = points(2);
	await startBackground({ store }).write({ ccHistory: [older] }, { orgId: 'org-a' });
	await startBackground({ store }).write({ ccHistory: [newer] }, { orgId: 'org-a' });
	assert.deepEqual(store.ccHistory.map((p) => p.t), [older.t, newer.t]);
});

test('alerts: one failed notification does not swallow the next', async () => {
	const attempted = [];
	const bg = startBackground({
		store: { ccSettings: { alerts: true, alertThresholds: [80, 95] } },
		createNotification: async (id) => { attempted.push(id); if (attempted.length === 1) throw new Error('boom'); }
	});
	const snap = (u) => ({ usage: { five_hour: { utilization: u } }, orgId: 'org-a', updatedAt: Date.now() });
	bg.changed({ ccSnapshot: { oldValue: snap(50), newValue: snap(97) } });
	await settle();
	assert.deepEqual(attempted, ['cc-five_hour-80', 'cc-five_hour-95']);
});

test('clear history and profiles-off also reach the profiles a tab holds in memory', async () => {
	const t = Date.now();
	const profile = (id) => ({ accountId: id, updatedAt: t, usage: null, history: [{ t: t - 5000, session: 9, weekly: 9 }] });
	const start = () => startMain({ path: '/new', stored: { ccProfiles: { 'org-a': profile('org-a'), 'org-b': profile('org-b') } } });
	const switchTo = async (app) => {
		app.document.cookie = 'lastActiveOrg=org-b';
		await app.navigate('/recents');
		app.usageCalls.at(-1).resolve(body(5, app.clock.now() + HOUR));
		await app.clock.advance(1500);
	};
	const reading = (app) => app.handlers['cc:message_limit'](sse(0.4, app.clock.now() + HOUR));

	const cleared = await start();
	reading(cleared);
	cleared.changed({ ccHistoryClearedAt: { newValue: t - 1000 } });
	await switchTo(cleared);
	const { write } = cleared.rpc.find((m) => m.replace);
	assert.deepEqual(write.ccHistory, []);

	const off = await start();
	reading(off);
	off.changed({ ccSettings: { newValue: { keepAccountProfiles: false } } });
	off.changed({ ccSettings: { newValue: { keepAccountProfiles: true } } });
	reading(off);
	await switchTo(off);
	assert.equal(JSON.stringify(off.writes('ccProfiles').at(-1)).includes(String(t - 5000)), false);
});

test('limit refused: the stored reset time comes from the error, not a page-supplied field', async () => {
	const app = await startMain({ path: '/new' });
	app.handlers['cc:limit_refused']({ error: { type: 'rate_limit_error', resets_at: 'junk' }, status: null, resetsAtMs: 8e15 });
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').at(-1).resetsAtMs, null);
});

test('limit refused: an unrelated error is not saved as a reached limit', async () => {
	const app = await startMain({ path: '/new' });
	for (const error of ['boom', { type: 'overloaded_error', message: 'Overloaded' }]) {
		app.handlers['cc:limit_refused']({ error, status: null });
	}
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').length, 0);
	app.handlers['cc:limit_refused']({ error: { resets_at: new Date(app.clock.now() + 3600000).toISOString() }, status: null });
	await app.clock.advance(1500);
	assert.equal(app.writes('ccSnapshot').at(-1).state, 'limit-refused');
});

test('limit refused: the page is told at once, other tabs follow, an account switch drops it', async () => {
	const refusals = (app) => { const seen = []; app.ui.setRefused = (r) => seen.push(r && plain(r)); return seen; };
	const app = await startMain({ path: '/new' });
	const seen = refusals(app);
	const resetsAtMs = app.clock.now() + HOUR;
	app.handlers['cc:limit_refused']({ error: { resets_at: iso(resetsAtMs) }, status: null });
	assert.deepEqual(seen, [{ at: app.clock.now(), resetsAtMs }]);
	app.document.cookie = 'lastActiveOrg=org-b';
	await app.navigate('/recents');
	assert.equal(seen.at(-1), null);
	// Another tab's refusal arrives through storage, for this account only.
	const snap = (orgId) => ({ ccSnapshot: { newValue: { usage: null, state: 'limit-refused', updatedAt: 1, fetchedAt: 5, resetsAtMs, orgId } } });
	app.changed(snap('org-a'));
	assert.equal(seen.at(-1), null);
	app.changed(snap('org-b'));
	assert.deepEqual(seen.at(-1), { at: 5, resetsAtMs });
});

test('export: no data at all is reported on the page', async () => {
	const app = await startMain();
	let failed = 0;
	app.ui.showExportFailed = () => { failed++; };
	const done = app.ui.onExportConversation();
	await settle();
	app.conversationCalls.at(-1).reject(new Error('offline'));
	await done;
	assert.equal(failed, 1);
});

test('branch switch: the watcher goes on change, navigation or timeout, and recounts only on change', async () => {
	const app = await startMain();
	const click = () => {
		const indicator = { textContent: '1 / 2' };
		const button = { closest: (sel) => (sel === '.inline-flex' ? { querySelectorAll: () => [indicator] } : button) };
		app.fire('doc:click', { target: button });
		return { indicator, watch: app.watches.at(-1) };
	};
	const live = () => app.watches.filter((w) => w.live).length;
	const calls = app.conversationCalls.length;
	const first = click();
	const second = click();
	assert.equal(first.watch.live, false, 'one watcher at a time');
	second.indicator.textContent = '2 / 2';
	second.watch.callback();
	await settle();
	assert.equal(live(), 0);
	assert.equal(app.conversationCalls.length, calls + 1);
	click();
	await app.clock.advance(59000);
	assert.equal(live(), 1);
	await app.clock.advance(1000);
	assert.equal(live(), 0);
	click();
	await app.navigate('/chat/c2');
	assert.equal(live(), 0, 'the old chat is not kept in memory');
});

test('clear history: an open tab forgets the chat ID it was holding', async () => {
	const t = Date.now() - 60000;
	const context = { updatedAt: t, orgId: 'org-a', conversationId: 'c1' };
	const app = await startMain({ stored: {
		ccSnapshot: { updatedAt: t, orgId: 'org-a', usage: { five_hour: { utilization: 5, resets_at: iso(t + HOUR) } } },
		ccContext: context, ccProfiles: { 'org-a': { accountId: 'org-a', updatedAt: t, history: [], context } }
	} });
	const measured = () => app.handlers['cc:measured_usage']({ orgId: 'org-a', conversationId: 'c1', input_tokens: 10 });
	measured();
	await settle();
	assert.equal(app.writes('ccContext').length, 1, 'held before the clear');
	app.changed({ ccHistoryClearedAt: { newValue: t + 1 }, ccContext: { newValue: null } });
	measured();
	app.usageCalls[0]?.resolve(body(6, t + HOUR));
	app.handlers['cc:message_limit']({ orgId: 'org-a', windows: { '5h': { utilization: 0.07, resets_at: iso(t + HOUR) } } });
	await app.clock.advance(2000);
	assert.equal(app.writes('ccContext').length, 1);
	const profiles = app.writes('ccProfiles');
	assert.ok(profiles.length);
	assert.equal(profiles.at(-1)['org-a'].context, null);
});

test('settings: a claude.ai tab sends only the setting changed there', async () => {
	const app = await startMain({ stored: { ccSettings: { recordHistory: false } } });
	app.ui.onCompactChange(true);
	app.ui.onSponsoredDismiss();
	await settle();
	assert.deepEqual(app.writes('ccSettings'), [{ compactRow: true }, { sponsoredDismissed: true }]);
	assert.ok(app.rpc.filter((m) => m.type === 'cc:storage-write').every((m) => m.fromPage === true));
});

test('navigation: the chat header is only searched for when a chat is open', async () => {
	const app = await startMain();
	app.waits.length = 0;
	await app.navigate('/new');
	assert.deepEqual(app.waits, ['composer']);
	app.waits.length = 0;
	await app.navigate('/chat/c2');
	assert.deepEqual(app.waits, ['composer', 'header']);
});
