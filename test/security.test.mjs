import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const SHARED = ['core', 'usage', 'i18n', 'analytics', 'advanced', 'reliability', 'storage', 'events'];
const flush = () => new Promise((r) => setTimeout(r, 5));

function makeContext(extra) {
	const context = vm.createContext({ console, setTimeout, clearTimeout, URL, Intl, Date, Math, JSON, ...extra });
	context.window = context;
	context.globalThis = context;
	for (const name of SHARED) vm.runInContext(read(`src/shared/${name}.js`), context);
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
	vm.runInContext(read('src/background.js'), context);
	const send = async (write, sender, opts = {}) => {
		let reply;
		for (const fn of handlers) fn({ type: 'cc:storage-write', write, ...opts }, sender, (r) => { reply = r; });
		await flush();
		return reply;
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
		{ ccRefreshRequest: 'x' }, { ccDigestLastWeek: { a: 1 } }, { ccDigestLastWeek: 'x'.repeat(41) }
	]) {
		const res = await send(write, POPUP);
		assert.ok(res === undefined || res?.ok === false);
	}
	assert.deepEqual(Object.keys(stored).filter((k) => k !== 'ccSchemaVersion'), []);
});

test('background: only an extension page can undo a sponsored dismissal', async () => {
	const { send, stored } = loadBackground({ ccSettings: { sponsoredDismissed: true } });
	const write = { ccSettings: { sponsoredDismissed: false } };
	await send(write, TAB, { allowSponsoredReset: true });
	assert.equal(stored.ccSettings.sponsoredDismissed, true);
	await send(write, POPUP, { allowSponsoredReset: true });
	assert.equal(stored.ccSettings.sponsoredDismissed, false);
});

/** Load bridge-client.js with a capturable message channel. */
function loadClient() {
	let handler;
	const sent = [];
	const context = makeContext({
		crypto: globalThis.crypto, location: { origin: 'https://claude.ai' },
		addEventListener: (_type, fn) => { handler = fn; },
		postMessage: (msg, target) => sent.push({ msg, target })
	});
	vm.runInContext(read('src/content/bridge-client.js'), context);
	const win = vm.runInContext('window', context);
	const fire = (data, over = {}) => handler({ source: win, origin: 'https://claude.ai', data, ...over });
	return { bridge: context.ClaudeCounter.bridge, sent, fire };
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
	vm.runInContext(read('src/injected/bridge.js'), context);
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
	assert.equal(directives['connect-src'], "'self'");
	assert.doesNotMatch(policies[0], /https?:|\*|unsafe-eval/);
	for (const page of ['src/popup/popup.html', 'src/welcome/welcome.html']) {
		assert.doesNotMatch(read(page), /<script(?![^>]*\bsrc=)|\son[a-z]+\s*=/i, `${page}: inline script`);
	}
});

test('sponsored slot: disabled, plain text only, and strict about enabling', () => {
	const { shared } = makeContext({}).ClaudeCounter;
	assert.equal(shared.SPONSORED.enabled, false);
	assert.deepEqual(Object.keys(shared.SPONSORED), ['enabled', 'text']);
	assert.ok(Object.isFrozen(shared.SPONSORED));
	const full = { five_hour: { utilization: 100 } };
	assert.equal(shared.shouldShowSponsored(full, {}, { enabled: 'true', text: 'Ad' }), false);
	assert.equal(shared.shouldShowSponsored(full, {}, { enabled: true, text: ' \n ' }), false);
	assert.equal(shared.sponsoredText({ text: 'One\nline\u202e only' }), 'One line only');
	assert.equal(shared.sponsoredText({ text: 'x'.repeat(500) }).length, 140);
	for (const f of ['src/content/ui.js', 'src/popup/popup.js']) {
		assert.doesNotMatch(read(f), /SPONSORED\.(url|text)/, `${f}: must render via sponsoredText()`);
	}
});

test('privacy policy: both copies match and keep the core promises', () => {
	const policy = read('PRIVACY.md');
	assert.equal(read('docs/PRIVACY.md'), policy);
	const flat = policy.replace(/\s+/g, ' ');
	for (const phrase of [
		'claudecounter@pauljones0.uk', 'single plain-text line labeled "Sponsored"',
		'only after a usage limit is used up', 'No user data will be shared with the sponsor'
	]) assert.ok(flat.includes(phrase), phrase);
});
