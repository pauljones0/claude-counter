import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { settle, runSource } from './helpers/vm-app.mjs';
import './helpers/fixed-clock.mjs';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
require('../src/shared/reliability.js');
const s = require('../src/shared/storage.js');
require('../src/shared/transfer.js');
require('../src/shared/events.js');

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

// ---------- Storage merge: the multi-writer contract ----------

test('storage merge: clear-history tombstone cannot be resurrected by a stale tab', () => {
	const clearedAt = Date.now() - 60_000;
	const stored = { ccHistory: [], ccHistoryClearedAt: clearedAt };
	// Stale tab still holds pre-clear points and union-merges on write.
	const staleWrite = { ccHistory: [{ t: clearedAt - 1000, session: 50 }, { t: clearedAt + 1000, session: 55 }] };
	const merged = s.mergeStorageWrite(stored, staleWrite, { orgId: 'org-a' });
	assert.deepEqual(merged.ccHistory.map((p) => p.t), [clearedAt + 1000]);
	assert.equal('ccSchemaVersion' in merged, false); // only migrations stamp
});

test('storage merge: newer snapshot wins, replace bypasses union (org switch)', () => {
	const stored = {
		ccSnapshot: { usage: { five_hour: { utilization: 80 } }, updatedAt: 2000 },
		ccHistory: [{ t: Date.now() - 120000, session: 10 }]
	};
	const merged = s.mergeStorageWrite(stored, {
		ccSnapshot: { usage: { five_hour: { utilization: 5 } }, updatedAt: 1000 },
		ccHistory: [{ t: Date.now() - 60000, session: 20 }]
	});
	assert.equal(merged.ccSnapshot, undefined); // older write dropped
	assert.equal(merged.ccHistory.length, 2); // union
	const replaced = s.mergeStorageWrite(stored, { ccHistory: [] }, { replace: true });
	assert.deepEqual(replaced.ccHistory, []); // org switch: no resurrection
});

test('storage schema: migration stamps version, quota trim bounds profiles', () => {
	assert.deepEqual(s.migrateStored({}), { ccSchemaVersion: s.SCHEMA_VERSION });
	assert.deepEqual(s.migrateStored({ ccSchemaVersion: s.SCHEMA_VERSION }), {});
	const profiles = {};
	for (let i = 0; i < 15; i++) {
		profiles[`org-${i}`] = { updatedAt: i, history: Array.from({ length: 500 }, (_, t) => ({ t })) };
	}
	const trimmed = s.trimProfilesForQuota(profiles);
	assert.equal(Object.keys(trimmed).length, 10);
	assert.equal(trimmed['org-14'].history.length, 200);
});

// ---------- Bridge: page-world integration harness ----------

function makeBridgeContext(fetchImpl) {
	const posted = [];
	const listeners = {};
	const context = vm.createContext({
		console, setTimeout, clearTimeout, TextEncoder, TextDecoder, URL, Request, CustomEvent, AbortController,
		location: { origin: 'https://claude.ai' },
		history: { pushState() {}, replaceState() {} },
		fetch: fetchImpl,
		postMessage: (msg) => posted.push(msg),
		addEventListener: (type, fn) => { listeners[type] = fn; },
		dispatchEvent: () => true
	});
	context.window = context;
	context.globalThis = context;
	runSource('src/injected/bridge.js', context);
	return { context, posted, listeners };
}

/** A real Response needs macrotasks to hand over its body. */
const drain = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => { setTimeout(r, 1); }); };

const sseResponse = (chunks) => {
	let i = 0;
	const body = {
		getReader: () => ({
			read: async () => (i < chunks.length
				? { done: false, value: new TextEncoder().encode(chunks[i++]) }
				: { done: true }),
			cancel: async () => {}
		})
	};
	const res = {
		ok: true, status: 200,
		headers: { get: (h) => (h === 'content-type' ? 'text/event-stream' : null) },
		body, clone: () => res
	};
	return res;
};

test('bridge: SSE message_limit extracted, oversized event dropped, double-inject guarded', async () => {
	const limit = JSON.stringify({ message_limit: { five_hour: { utilization: 0.5 } } });
	const huge = `data: ${'x'.repeat(300000)}\n\n`;
	const { context, posted } = makeBridgeContext(async () => sseResponse([`data: ${limit}\n\n`, huge]));
	// Second injection must be a no-op (guard flag), not stack wrappers.
	runSource('src/injected/bridge.js', context);
	await context.fetch('https://claude.ai/api/organizations/o/chat_conversations/c/completion', { method: 'POST' });
	await settle();
	const limits = posted.filter((m) => m.type === 'cc:message_limit');
	assert.equal(limits.length, 1);
	assert.equal(limits[0].payload.five_hour.utilization, 0.5);
});

const jsonReply = (body, status, headers = {}) => new globalThis.Response(
	typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const COMPLETION = '/api/organizations/org-a/chat_conversations/c/completion';
/** What the content script makes of everything the bridge posted. */
const refusalsIn = (posted) => posted.filter((m) => m.type === 'cc:limit_refused').map((m) => {
	const sent = JSON.parse(JSON.stringify(m));
	assert.equal(s.validateBridgeEvent(sent).ok, true, JSON.stringify(sent));
	return s.parseLimitRefused(sent.payload.error, sent.payload.status);
}).filter((r) => r.refused);

test('bridge to parser: every refusal shape gets through, over HTTP and in a stream', async () => {
	const at = Math.floor(Date.now() / 1000) + 3600;
	const shapes = [
		[{ error: { type: 'rate_limit_error' } }, null],
		[{ error: { type: 'exceeded_limit', resetsAt: at } }, at],
		[{ type: 'exceeded_limit', resetsAt: at }, at],
		[{ type: 'too_many_requests' }, null],
		[{ error: { resetsAt: at } }, at],
		[{ type: 'error', error: { message: 'Usage limit reached' } }, null],
		[{ type: 'error', error: { type: 'x', message: JSON.stringify({ type: 'exceeded_limit', resetsAt: at }) } }, at]
	];
	for (const [shape, resetSec] of shapes) {
		const text = JSON.stringify(shape);
		for (const reply of [() => jsonReply(shape, 403), () => sseResponse([`data: ${text}\n\n`])]) {
			const { context, posted } = makeBridgeContext(async () => reply());
			await context.fetch(COMPLETION, { method: 'POST' });
			await drain();
			const [refused, ...rest] = refusalsIn(posted);
			assert.ok(refused, `dropped: ${text}`);
			assert.equal(rest.length, 0);
			assert.equal(refused.resetsAtMs, resetSec && resetSec * 1000, text);
		}
	}
});

test('bridge to parser: other errors are not taken for a used-up limit', async () => {
	for (const [body, status] of [
		[{ error: { type: 'invalid_request_error', message: 'Context length limit exceeded' } }, 400],
		[{ error: { type: 'conflict', message: 'Still answering. Try again in a moment' } }, 409],
		[{ error: 'nope' }, 403], ['<html>', 403], [[1], 400]
	]) {
		const { context, posted } = makeBridgeContext(async () => jsonReply(body, status));
		await context.fetch(COMPLETION, { method: 'POST' });
		await drain();
		assert.equal(refusalsIn(posted).length, 0, JSON.stringify(body));
	}
});

test('bridge to parser: a refused message keeps its Retry-After', async () => {
	const seconds = 7200;
	for (const body of ['<html>', [1], { error: { type: 'rate_limit_error' } }]) {
		const { context, posted } = makeBridgeContext(async () => jsonReply(body, 429, { 'retry-after': String(seconds) }));
		await context.fetch(COMPLETION, { method: 'POST' });
		await drain();
		const [{ resetsAtMs }] = refusalsIn(posted);
		assert.ok(Math.abs(resetsAtMs - Date.now() - seconds * 1000) < 60000, `${resetsAtMs}`);
	}
});

test('bridge to parser: bare compressed frames arrive as readings', async () => {
	const at = Math.floor(Date.now() / 1000) + 3600;
	const { context, posted } = makeBridgeContext(async () => sseResponse([`data: ${JSON.stringify({ w: { '5h': { u: 0.5, r: at } } })}\n\n`]));
	await context.fetch(COMPLETION, { method: 'POST' });
	await settle();
	const event = JSON.parse(JSON.stringify(posted.find((m) => m.type === 'cc:message_limit')));
	assert.equal(s.validateBridgeEvent(event).ok, true);
	const reading = s.parseMessageLimit(s.extractStreamLimit(event.payload));
	assert.equal(reading.five_hour.utilization, 50);
	assert.equal(Date.parse(reading.five_hour.resets_at), at * 1000);
});

test('bridge RPC: a body that is cut off is no answer; a broken or refused one keeps its status', async () => {
	const ask = async (kind, reply) => {
		const { context, posted, listeners } = makeBridgeContext(async () => reply);
		await listeners.message({ source: vm.runInContext('window', context), origin: 'https://claude.ai',
			data: { cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r', kind, payload: { orgId: 'o', conversationId: 'c' } } });
		return posted.at(-1);
	};
	const cut = (status, headers) => new globalThis.Response(new globalThis.ReadableStream({
		start(c) { c.enqueue(new TextEncoder().encode('{"five')); },
		pull(c) { c.error(new TypeError('network error')); }
	}), { status, headers });
	for (const kind of ['usage', 'conversation']) {
		const lost = await ask(kind, cut(200));
		assert.equal(lost.ok, false, kind);
		assert.equal(lost.payload, null, `${kind}: no status to back off from`);
		const limited = await ask(kind, cut(429, { 'retry-after': '90' }));
		assert.equal(limited.payload.status, 429, kind);
		assert.equal(limited.payload.retryAfterSec, 90, kind);
	}
	assert.equal((await ask('usage', jsonReply('{"five', 200))).payload.status, 502);
	assert.equal((await ask('conversation', jsonReply('{"five', 200))).payload.status, 200);
});

test('bridge RPC: conversation payload delivered exactly once (response only)', async () => {
	const conversation = { name: 'c1', chat_messages: [] };
	const { context, posted, listeners } = makeBridgeContext(async () => ({
		ok: true, status: 200,
		headers: { get: () => null },
		body: { getReader: () => {
			let sent = false;
			return { read: async () => {
				if (sent) return { done: true };
				sent = true;
				return { done: false, value: new TextEncoder().encode(JSON.stringify(conversation)) };
			}, cancel: async () => {} };
		} },
		clone() { return this; }
	}));
	await listeners.message({
		source: vm.runInContext('window', context), origin: 'https://claude.ai',
		data: { cc: 'ClaudeCounter', type: 'cc:request', requestId: 'rc1', kind: 'conversation',
			payload: { orgId: 'org1', conversationId: 'c1' } }
	});
	const responses = posted.filter((m) => m.type === 'cc:response' && m.requestId === 'rc1');
	assert.equal(responses.length, 1);
	assert.equal(responses[0].payload.name, 'c1');
	assert.equal(posted.filter((m) => m.type === 'cc:conversation').length, 0);
});

test('bridge RPC validation: forged kinds and traversal ids get no fetch', async () => {
	let fetches = 0;
	const { context, posted, listeners } = makeBridgeContext(async () => {
		fetches++;
		return { ok: true, status: 200, headers: { get: () => null }, body: null, clone() { return this; } };
	});
	const handler = listeners.message;
	const fire = (data) => handler({ source: vm.runInContext('window', context), origin: 'https://claude.ai', data });
	await fire({ cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r1', kind: 'hash', payload: { text: 'x' } });
	await fire({ cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r2', kind: 'usage', payload: { orgId: '../etc' } });
	assert.equal(fetches, 0);
	await fire({ cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r3', kind: 'ping', payload: {} });
	const pong = posted.find((m) => m.type === 'cc:response' && m.requestId === 'r3');
	assert.equal(pong.ok, true);
	assert.equal(pong.payload.bridgeVersion, 1);
	// Replay of same requestId is refused.
	await fire({ cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r3', kind: 'ping', payload: {} });
	const replay = posted.filter((m) => m.requestId === 'r3').at(-1);
	assert.equal(replay.ok, false);
});

test('storage merge: sponsored dismissal sticks, future tombstone clamped, junk forecast tolerated', () => {
	const stored = { ccSettings: { sponsoredDismissed: true }, ccForecastLog: 'junk' };
	const write = { ccSettings: { sponsoredDismissed: false }, ccForecastLog: [{ t: Date.now(), window: 'session' }] };
	assert.equal(s.mergeStorageWrite(stored, write).ccSettings.sponsoredDismissed, true);
	const future = s.mergeStorageWrite({}, { ccHistoryClearedAt: Date.now() + 10 * 365 * 86400000 });
	assert.ok(future.ccHistoryClearedAt <= Date.now() + 300000);
	assert.equal(s.migrateStored({ ccSchemaVersion: 99 }).ccSchemaVersion, undefined);
});

test('bridge validator: deep/oversized payloads rejected', () => {
	let deep = { leaf: 1 };
	for (let i = 0; i < 200; i++) deep = { child: deep };
	assert.equal(s.validateBridgeEvent({
		cc: 'ClaudeCounter', type: 'cc:conversation',
		payload: { orgId: 'o1', conversationId: 'c1', data: deep }
	}).ok, false);
	assert.equal(s.validateBridgeEvent({
		cc: 'ClaudeCounter', type: 'cc:response', requestId: 'r', ok: true,
		payload: { blob: 'x'.repeat(2000000) }
	}).ok, false);
});

test('storage merge: a context from another org than the live snapshot is dropped', () => {
	const stored = { ccSnapshot: { orgId: 'org-b', updatedAt: 1 }, ccContext: { orgId: 'org-a', updatedAt: 900 } };
	assert.equal('ccContext' in s.mergeStorageWrite(stored, { ccContext: { orgId: 'org-a', updatedAt: 999 } }), false);
	// The live org's context wins even over a newer foreign one.
	assert.equal(s.mergeStorageWrite(stored, { ccContext: { orgId: 'org-b', updatedAt: 5 } }).ccContext.orgId, 'org-b');
});

test('storage schema: migrations run in order, each seeing the previous result', () => {
	const steps = [() => ({ a: 1 }), (st) => ({ b: st.a + 1 }), (st) => ({ c: st.b + 1 })];
	assert.deepEqual(s.migrateStored({}, steps), { a: 1, b: 2, c: 3, ccSchemaVersion: 3 });
	assert.deepEqual(s.migrateStored({ ccSchemaVersion: 2, b: 7 }, steps), { c: 8, ccSchemaVersion: 3 });
	assert.deepEqual(s.migrateStored({ ccSchemaVersion: 4 }, steps), {});
	assert.equal(s.migrateStored({ ccSchemaVersion: NaN }, steps).ccSchemaVersion, 3);
});

test('org tags: queue reminder and forecast log stay with their account', () => {
	const now = Date.now();
	const settings = { queueReminder: true };
	const armed = { resetMs: now - 1000, notifiedForMs: null, orgId: 'org-a' };
	assert.equal(s.queueReminderState(null, settings, armed, now, 'org-a').shouldNotify, true);
	const other = s.queueReminderState(null, settings, armed, now, 'org-b');
	assert.equal(other.shouldNotify, false);
	assert.equal(other.armed, null);
	const log = s.recordForecastObservation([], { t: now, weightedTokens: 10, actualPct: 1, accountId: 'org-a' });
	assert.equal(s.observationsForOrg(log, 'org-a').length, 1);
	assert.equal(s.observationsForOrg(log, 'org-b').length, 0);
});

test('bridge: a chunk of many complete events survives, tagged with the request org', async () => {
	const event = (u) => `data: ${JSON.stringify({ message_limit: { five_hour: { utilization: u } }, pad: 'x'.repeat(100000) })}\n\n`;
	const { context, posted } = makeBridgeContext(async () => sseResponse([event(0.1) + event(0.2) + event(0.3)]));
	await context.fetch('/api/organizations/org-a/chat_conversations/c/completion', { method: 'POST' });
	await settle();
	const limits = posted.filter((m) => m.type === 'cc:message_limit').map((m) => m.payload);
	assert.deepEqual(limits.map((l) => l.five_hour.utilization), [0.1, 0.2, 0.3]);
	assert.ok(limits.every((l) => l.orgId === 'org-a'));
});

test('bridge: request validation matches validateBridgeRequest', async () => {
	const base = { cc: 'ClaudeCounter', type: 'cc:request', requestId: 'r', kind: 'ping', payload: {} };
	const ids = { orgId: 'o', conversationId: 'c' };
	const cases = [
		null, 'x', [], {}, base, { ...base, cc: 'x' }, { ...base, type: 'cc:response' },
		{ ...base, requestId: 1 }, { ...base, requestId: 'x'.repeat(128) }, { ...base, requestId: 'x'.repeat(129) },
		{ ...base, kind: 'hash' }, { ...base, kind: ['ping'] }, { ...base, payload: null }, { ...base, payload: [] },
		{ ...base, kind: 'usage' }, { ...base, kind: 'usage', payload: ids },
		{ ...base, kind: 'usage', payload: { orgId: ['o'] } }, { ...base, kind: 'usage', payload: { orgId: '../x' } },
		{ ...base, kind: 'conversation', payload: ids }, { ...base, kind: 'conversation', payload: { orgId: 'o' } },
		{ ...base, kind: 'conversation', payload: { orgId: 'o', conversationId: 'a'.repeat(129) } }
	];
	for (const data of cases) {
		const { context, posted, listeners } = makeBridgeContext(async () => { throw new Error('offline'); });
		await listeners.message({ source: vm.runInContext('window', context), origin: 'https://claude.ai', data });
		// Any answer, even an error, means the request was accepted.
		assert.equal(posted.length === 1, s.validateBridgeRequest(data).ok, JSON.stringify(data)?.slice(0, 120));
	}
});

test('bridge events: every type has its own shape check', () => {
	const ok = (type, payload) => s.validateBridgeEvent({ cc: 'ClaudeCounter', type, payload }).ok;
	assert.equal(ok('cc:generation_start', {}), true);
	assert.equal(ok('cc:generation_start', { x: 1 }), false);
	const error = { type: 'rate_limit_error' };
	assert.equal(ok('cc:limit_refused', { error, status: null, orgId: null }), true);
	assert.equal(ok('cc:limit_refused', { error, status: 429, orgId: 'o' }), true);
	for (const bad of [{}, { error: 5 }, { error, status: 'x' }, { error, orgId: '../x' }, { error, resetsAtMs: 8e15 }]) {
		assert.equal(ok('cc:limit_refused', bad), false);
	}
	assert.equal(ok('cc:message_limit', { windows: {}, orgId: ['o'] }), false);
});

test('events.js and transfer.js fail loudly when loaded before core.js', () => {
	for (const name of ['events', 'transfer']) {
		assert.throws(() => vm.runInContext(read(`src/shared/${name}.js`), vm.createContext({})), /before core\.js/);
	}
});

test('companion MCP server: answers over stdio, survives junk, reloads the export', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'cc-mcp-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const snapshot = join(dir, 'snapshot.json');
	writeFileSync(snapshot, JSON.stringify({ usage: { five_hour: { utilization: 73 } } }));
	const lines = [
		'not json', '',
		JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
		JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
		JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_statusline', arguments: {} } })
	];
	const run = spawnSync(process.execPath, [fileURLToPath(new URL('../companion/mcp-server.mjs', import.meta.url)), snapshot],
		{ input: `${lines.join('\n')}\n`, encoding: 'utf8', timeout: 20000 });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stderr, '');
	const [init, status, ...rest] = run.stdout.trim().split('\n').map((line) => JSON.parse(line));
	assert.deepEqual(rest, [], 'junk and notifications get no reply');
	assert.equal(init.id, 1);
	assert.equal(init.result.serverInfo.name, 'claude-counter');
	assert.equal(status.id, 2);
	assert.match(status.result.content[0].text, /session 73%/);
});
