import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import './helpers/fixed-clock.mjs';
import { runSource, makeClock, settle } from './helpers/vm-app.mjs';
import { load, makeContext, uiHarness } from './helpers/fake-dom.mjs';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');

const usage = (session, weekly) => ({
	five_hour: { utilization: session, resets_at: null },
	seven_day: { utilization: weekly, resets_at: null }
});

test('normalizeHistory memoizes by identity but sees in-place push', () => {
	const raw = [{ t: 1000, session: 10, weekly: 5 }];
	const a = shared.normalizeHistory(raw);
	assert.equal(shared.normalizeHistory(raw), a);
	assert.equal(shared.normalizeHistory(a), a); // fixed point
	raw.push({ t: 2000, session: 20, weekly: 6 });
	const b = shared.normalizeHistory(raw);
	assert.notEqual(b, a);
	assert.equal(b.length, 2);
});

test('appendHistory fast path on trusted history stays correct + capped', () => {
	const now = Date.now();
	let h = shared.compactHistory(
		Array.from({ length: 500 }, (_, i) => ({ t: now - (500 - i) * 3600000, session: i % 90, weekly: i % 40 })), now);
	for (let i = 1; i <= 50; i++) {
		h = shared.appendHistory(h, usage(50 + i * 0.1, 30), now + i * 600000, {});
	}
	assert.ok(h.length <= shared.HISTORY_MAX_POINTS);
	assert.ok(JSON.stringify(h).length <= 200 * 1024 + 512);
	assert.equal(h[h.length - 1].t, now + 50 * 600000);
	// Sorted ascending throughout
	for (let i = 1; i < h.length; i++) assert.ok(h[i].t >= h[i - 1].t);
});

test('appendHistory throttled skip returns same array (no storage write signal)', () => {
	const now = Date.now();
	const h = shared.normalizeHistory([{ t: now, session: 50, weekly: 30 }]);
	assert.equal(shared.appendHistory(h, usage(50.1, 30.1), now + 60000, {}), h);
});

// ---------- content-script DOM + tokenizer behaviour ----------

function domWatchHarness(extra = {}) {
	const observers = [];
	class FakeObserver {
		constructor(cb) { this.cb = cb; this.live = false; observers.push(this); }
		observe(target, options) { Object.assign(this, { target, options, live: true }); }
		disconnect() { this.live = false; }
	}
	const timers = new Map();
	let nextTimer = 1;
	let found = null;
	const context = makeContext({
		MutationObserver: FakeObserver,
		document: { body: { nodeType: 1 } },
		setTimeout: (fn) => { timers.set(nextTimer, fn); return nextTimer++; },
		clearTimeout: (id) => timers.delete(id),
		...extra
	});
	const CC = load(context, 'dom-watch.js');
	CC.queryFirst = () => found;
	return { CC, observers, timers, setFound: (el) => { found = el; },
		live: () => observers.filter((o) => o.live) };
}
const node = (own = false) => ({ nodeType: 1, closest: () => (own ? {} : null) });
const record = (target, added = [], removed = []) => ({ target, addedNodes: added, removedNodes: removed });

test('dom-watch: each watcher has its own observer; dropping one leaves others alone', () => {
	const { CC, observers, live } = domWatchHarness();
	const html = node();
	const main = node();
	let theme = 0;
	CC.domWatch.observe(html, { attributes: true }, () => { theme++; });
	const stop = CC.domWatch.observe(main, { childList: true, subtree: true }, () => {});
	assert.equal(observers.length, 2);
	observers[1].cb([record(main, [node()])]);
	assert.equal(theme, 0, 'page churn must not reach the theme watcher');
	stop();
	assert.deepEqual(live(), [observers[0]]);
	assert.equal(observers.length, 2, 'no observer rebuilt on unregister');
	observers[0].cb([record(html)]);
	assert.equal(theme, 1);
});

test('dom-watch: own-UI mutations ignored, anchor bursts coalesce to one search', () => {
	const { CC, observers, timers } = domWatchHarness();
	let hits = 0;
	CC.domWatch.observe(node(), {}, () => { hits++; }, { anchorSearch: true });
	const [{ cb }] = observers;
	cb([record(node(true), [node()])]); // inside our UI
	cb([record(node(), [node(true)])]); // our root inserted into the page
	cb([record(node(), [], [{ ...node(true), isConnected: true }])]); // our root moved
	assert.equal(hits, 0);
	cb([record(node(), [node(true), node()])]); // mixed counts as external
	assert.equal(hits, 1);
	let inspected = 0;
	const probe = { nodeType: 1, closest: () => { inspected++; return null; } };
	for (let i = 0; i < 500; i++) cb([record(probe)]);
	assert.equal(hits, 1);
	assert.equal(timers.size, 1);
	assert.equal(inspected, 1, 'records skipped while a search is queued');
	[...timers.values()][0]();
	assert.equal(hits, 2);
});

test('dom-watch: the page removing only our root triggers a re-attach check', () => {
	const { CC, observers } = domWatchHarness();
	let hits = 0;
	CC.domWatch.observe(node(), {}, () => { hits++; }, { anchorSearch: true });
	observers[0].cb([record(node(), [], [{ ...node(true), isConnected: false }])]);
	assert.equal(hits, 1);
});

test('dom-watch: waitForAny resolves, and abort releases observer and timeout', async () => {
	const { CC, observers, timers, setFound, live } = domWatchHarness();
	const ac = new AbortController();
	const aborted = CC.domWatch.waitForAny(['x'], 60000, { signal: ac.signal });
	assert.equal(CC.domWatch.registrationCount(), 1);
	ac.abort();
	assert.equal(await aborted, null);
	assert.equal(CC.domWatch.registrationCount(), 0);
	assert.equal(live().length, 0);
	assert.equal(timers.size, 0);
	assert.equal(await CC.domWatch.waitForAny(['x'], 1, { signal: ac.signal }), null);

	const waiting = CC.domWatch.waitForAny(['x'], 60000);
	const el = node();
	setFound(el);
	observers.at(-1).cb([record(node())]);
	assert.equal(await waiting, el);
	assert.equal(CC.domWatch.registrationCount(), 0);
	assert.equal(timers.size, 0);
});

test('tokenizer idle load is queued once however often it is requested', () => {
	const idle = [];
	const context = makeContext({ requestIdleCallback: (fn) => idle.push(fn) });
	const CC = load(context, 'tokenizer-loader.js');
	for (let i = 0; i < 5; i++) CC.tokenizer.ensureLoadedIdle();
	assert.equal(idle.length, 1);
	idle[0]();
	CC.tokenizer.ensureLoadedIdle(); // nothing loaded: may queue again
	assert.equal(idle.length, 2);
});

test('tokenizer: a failed import is not retried for a minute, and counts stay estimates', async () => {
	const clock = makeClock();
	let asked = 0;
	const runtime = { getURL: (path) => { asked++; return `chrome-extension://ext/${path}`; } };
	// A vm context refuses import(), as an older Firefox does.
	const context = makeContext({ Date: clock.FakeDate, chrome: { runtime } });
	const { tokenizer } = load(context, 'tokenizer-loader.js');
	const first = tokenizer.ensureLoaded();
	assert.equal(tokenizer.ensureLoaded(), first, 'concurrent calls share one import');
	assert.equal(await first, false);
	assert.equal(await tokenizer.ensureLoaded(), false);
	assert.equal(asked, 1);
	await clock.advance(60000);
	assert.equal(await tokenizer.ensureLoaded(), false);
	assert.equal(asked, 2);
	assert.equal(tokenizer.countTokens(''), 0);
	assert.equal(tokenizer.countTokens('x'.repeat(35)), 10);
	context.GPTTokenizer_o200k_base = { countTokens: () => { throw new Error('broken'); } };
	assert.equal(await tokenizer.ensureLoaded(), true);
	assert.equal(tokenizer.countTokens('x'.repeat(35)), 10, 'a tokenizer that throws falls back too');
});

test('tokenizer: without requestIdleCallback it waits on a timer', async () => {
	const clock = makeClock();
	const { tokenizer } = load(makeContext({ Date: clock.FakeDate, setTimeout: clock.setTimeout }), 'tokenizer-loader.js');
	let result = null;
	tokenizer.ensureLoadedIdle().then((loaded) => { result = loaded; });
	await clock.advance(1999);
	assert.equal(result, null);
	await clock.advance(1);
	assert.equal(result, false);
});

test('queryFirst: first selector that matches wins, invalid ones are skipped', () => {
	const found = { b: 'B', c: 'C' };
	const document = { querySelector: (selector) => {
		if (selector === '[[') throw new SyntaxError('bad selector');
		return found[selector] ?? null;
	} };
	const CC = load(makeContext({ document }), 'constants.js');
	assert.equal(CC.queryFirst(['a', '[[', 'b', 'c']), 'B');
	assert.equal(CC.queryFirst(['a', '[[']), null);
	assert.equal(CC.queryFirst(null), null);
});

test('token counting yields between slices and stops once superseded', async () => {
	let clock = 0;
	let yields = 0;
	class FakeDate extends Date { static now() { return clock; } }
	const context = makeContext({ Date: FakeDate, scheduler: { yield: async () => { yields++; } } });
	const CC = load(context, 'constants.js', 'tokens.js');
	let counted = 0;
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => { counted++; clock += 5; return t.length; } };
	const conversation = (prefix) => ({
		current_leaf_message_uuid: `${prefix}29`,
		chat_messages: Array.from({ length: 30 }, (_, i) => ({
			uuid: `${prefix}${i}`, parent_message_uuid: i ? `${prefix}${i - 1}` : null,
			sender: 'human', content: [{ type: 'text', text: 'abcd' }]
		}))
	});
	const metrics = await CC.tokens.computeConversationMetrics(conversation('a'));
	assert.equal(metrics.totalTokens, 120);
	assert.equal(counted, 30);
	assert.ok(yields >= 8, `expected regular yields, got ${yields}`);
	await CC.tokens.computeConversationMetrics(conversation('a'));
	assert.equal(counted, 30, 'unchanged messages come from the cache');
	const stale = await CC.tokens.computeConversationMetrics(conversation('b'), { isStale: () => true });
	assert.equal(stale, null);
	assert.ok(counted < 40, 'superseded run stops at the first yield');
});

test('tokenizer: a background tab loads it only once it is looked at', async () => {
	const idle = [];
	const listeners = new Set();
	const document = { hidden: true,
		addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn) };
	const CC = load(makeContext({ document, requestIdleCallback: (fn) => idle.push(fn) }), 'tokenizer-loader.js');
	const loaded = CC.tokenizer.ensureLoadedIdle();
	assert.equal(CC.tokenizer.ensureLoadedIdle(), loaded, 'one shared wait');
	assert.equal(idle.length, 0);
	document.hidden = false;
	for (const fn of listeners) fn();
	assert.equal(idle.length, 1);
	assert.equal(listeners.size, 0);
	idle[0]();
	assert.equal(await loaded, false); // no extension runtime here
});

const chat = (...texts) => ({
	current_leaf_message_uuid: `m${texts.length - 1}`,
	chat_messages: texts.map((text, i) => ({
		uuid: `m${i}`, parent_message_uuid: i ? `m${i - 1}` : null,
		sender: i % 2 ? 'assistant' : 'human', created_at: new Date(1e12 + i * 1000).toISOString(),
		content: [{ type: 'text', text }]
	}))
});

test('one huge message (or system prompt) is counted in chunks that yield and can be cancelled', async () => {
	let clock = 0, yields = 0, longest = 0, counted = 0;
	class FakeDate extends Date { static now() { return clock; } }
	const CC = load(makeContext({ Date: FakeDate, scheduler: { yield: async () => { yields++; } } }), 'constants.js', 'tokens.js');
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => {
		counted++; clock += 20; longest = Math.max(longest, t.length); return t.length;
	} };
	const huge = 'lorem ipsum '.repeat(20000);
	assert.equal((await CC.tokens.computeConversationMetrics(chat(huge))).totalTokens, huge.length);
	assert.ok(longest <= 8192, `longest synchronous chunk ${longest}`);
	assert.ok(yields >= 25, `yields ${yields}`);
	const before = counted;
	assert.equal(await CC.tokens.computeConversationMetrics(
		{ ...chat('hi'), system_prompt: huge }, { isStale: () => true }), null);
	assert.equal(counted, before + 1, 'a superseded run stops after one chunk');
});

test('chunked counts equal whole counts with the real tokenizer', async () => {
	const tokenizer = require('../src/vendor/o200k_base.js');
	const CC = load(makeContext(), 'constants.js', 'tokens.js');
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => tokenizer.countTokens(t) };
	const text = readFileSync(new URL('../README.md', import.meta.url), 'utf8').repeat(4);
	assert.ok(text.length > 30000);
	assert.equal((await CC.tokens.computeConversationMetrics(chat(text))).totalTokens, tokenizer.countTokens(text));
	// Unspaced text has no exact cut: close, and never a split emoji.
	const emoji = 'x' + '😀'.repeat(10000);
	const whole = tokenizer.countTokens(emoji);
	const { totalTokens } = await CC.tokens.computeConversationMetrics(chat(emoji));
	assert.ok(Math.abs(totalTokens - whole) <= 6, `${totalTokens} vs ${whole}`);
});

test('over budget, the oldest text is estimated and the newest still counted', async () => {
	const CC = load(makeContext(), 'constants.js', 'tokens.js');
	const seen = [];
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => { seen.push(t); return t.length; } };
	const m = await CC.tokens.computeConversationMetrics(chat('a'.repeat(3500000), 'b'.repeat(1000000), 'c', 'newest'));
	assert.ok(seen.includes('newest'));
	assert.equal(m.lastAssistantMs, 1e12 + 3000);
	const kept = 4000000;
	assert.equal(m.totalTokens, kept + Math.ceil((4500007 - kept) / 3.5));
});

test('ui: repeating the same usage or header render writes nothing to the DOM', () => {
	const { ui, root, stats } = uiHarness();
	const u = usage(40, 20);
	ui.setUsage(u, Date.now());
	ui.setConversationMetrics({ totalTokens: 1000 });
	Object.assign(stats, { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 });
	ui.setUsage(u, Date.now());
	ui._renderHeader();
	assert.deepEqual(stats, { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 });
	assert.match(ui.headerContainer.textContent, /1,000 tokens/);
	root.dataset.mode = 'light';
	ui.applyTheme();
	assert.equal(ui.usageLine.attrs['data-cc-theme'], 'light');
	assert.ok(stats.attrWrites > 0, 'theme change still repaints');
});

test('ui: header layout still updates when the cache timer appears and expires', () => {
	const { ui } = uiHarness();
	ui.setConversationMetrics({ totalTokens: 1000, cachedUntil: Date.now() + 60000 });
	assert.match(ui.headerContainer.textContent, /cached for/);
	ui.lastCachedUntilMs = 1;
	ui.tick();
	assert.doesNotMatch(ui.headerContainer.textContent, /cached for/);
	ui.setConversationMetrics();
	assert.equal(ui.headerContainer.textContent, '');
});

test('ui: a detached watch scope is replaced and its observer released', () => {
	const { ui, watched, document, El } = uiHarness();
	const scope = watched.at(-1);
	ui.ensureDomScope();
	assert.equal(watched.at(-1), scope, 'connected scope is left alone');
	scope.target.isConnected = false;
	document.body = new El();
	ui.ensureDomScope();
	assert.equal(scope.live, false);
	assert.equal(watched.at(-1).target, document.body);
});

test('ui: new metrics update the token count, bar and timer in place', () => {
	const { ui, stats } = uiHarness();
	const cachedUntil = Date.now() + 100000;
	ui.setConversationMetrics({ totalTokens: 1000, cachedUntil });
	const { lengthBar, _cacheText: cacheText } = ui;
	stats.rebuilds = 0;
	ui.setConversationMetrics({ totalTokens: 100000, cachedUntil: cachedUntil + 60000 });
	assert.equal(stats.rebuilds, 0);
	assert.equal(ui.lengthBar, lengthBar);
	assert.equal(ui._cacheText, cacheText);
	assert.equal(lengthBar.children[0].style.width, '50%');
	assert.match(ui.headerContainer.textContent, /100,000 tokens.*cached for 3m/);
	ui.setConversationMetrics({ totalTokens: 230000 }); // full: the bar stays, full
	assert.equal(ui.lengthBar, lengthBar);
	assert.equal(lengthBar.children[0].style.width, '100%');
	ui.setConversationMetrics({ totalTokens: 1000, cachedUntil });
	assert.equal(ui.lengthBar, lengthBar);
	assert.equal(ui.lengthGroup.children.length, 2);
	assert.match(ui.headerContainer.textContent, /cached for/);
});

test('ui: a header that attaches does not hide the pill while the usage row is lost', () => {
	const { ui } = uiHarness();
	const pill = [];
	ui.floating = { hide: () => pill.push('hide'), show: () => pill.push('show'),
		setDark() {}, update() {}, isVisible: () => false };
	ui.setUsage(usage(40, 20), Date.now());
	ui.attachHeader = () => true;
	ui.attachUsageLine = () => false;
	assert.equal(ui.attach(), false);
	assert.deepEqual(pill, []);
	ui.attachUsageLine = () => true;
	assert.equal(ui.attach(), true);
	assert.deepEqual(pill, ['hide']);
});

test('claude.ai pages carry every string they use, and not the popup ones', () => {
	const all = require('../src/shared/i18n-extension.js').STRINGS.en;
	const manifest = JSON.parse(readFileSync(new URL('../manifest_chrome.json', import.meta.url), 'utf8'));
	const scripts = manifest.content_scripts.flatMap((cs) => cs.js);
	assert.ok(!scripts.includes('src/shared/i18n-extension.js'));
	const page = load(makeContext(), '../shared/core.js', '../shared/usage.js', '../shared/i18n.js').shared.STRINGS;
	const need = (key, file) => {
		if (!(key in all)) return;
		for (const loc of Object.keys(page)) assert.ok(page[loc][key], `${file} uses ${loc}.${key}: move it to i18n.js`);
	};
	for (const file of scripts) {
		const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
		// Content files pass keys around as plain literals; shared modules
		// only name them in t()/tf() calls.
		const re = file.startsWith('src/content/') ? /'(\w+)'/g : /\b(?:t|tf|i18nT|i18nTf)\([^'()]*'(\w+)'(?: : '(\w+)')?/g;
		for (const m of src.matchAll(re)) for (const key of m.slice(1)) if (key) need(key, file);
	}
	assert.equal(page.en.welcomeHeadline, undefined);
});

test('ui: a replaced body gets the tooltips and live region, without waiting for a tick', () => {
	const { ui, watched, document, El, root } = uiHarness();
	const html = watched.find((w) => w.target === root);
	assert.equal(html.options.childList, true);
	document.contains = (el) => document.body.children.includes(el);
	document.body = new El();
	html.callback();
	for (const el of [ui.liveSpan, ui.sessionTooltip, ui.weeklyTooltip, ui.cacheTooltip, ui.lengthTooltip, ui.bucketTooltip]) {
		assert.ok(document.body.children.includes(el));
	}
	assert.equal(watched.at(-1).target, document.body);
});

test('ui: the reset countdown moves with the clock, without new usage', async () => {
	const clock = makeClock();
	const { ui } = uiHarness({ Date: clock.FakeDate });
	const u = usage(40, 20);
	u.five_hour.resets_at = new Date(clock.now() + 64 * 60000).toISOString();
	ui.setUsage(u, clock.now());
	const before = ui.sessionUsageSpan.textContent;
	await clock.advance(30 * 60000);
	ui.tick();
	assert.notEqual(ui.sessionUsageSpan.textContent, before);
	assert.match(ui.sessionUsageSpan.textContent, /34m/);
});

test('token cache: switching between chats recounts neither, and it stays bounded', async () => {
	const CC = load(makeContext(), 'constants.js', 'tokens.js');
	let counted = 0;
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => { counted++; return t.length; } };
	const make = (id, n) => ({ current_leaf_message_uuid: `${id}${n - 1}`, chat_messages: Array.from({ length: n }, (_, i) => ({
		uuid: `${id}${i}`, parent_message_uuid: i ? `${id}${i - 1}` : null, sender: 'human', content: [{ type: 'text', text: 'abcd' }] })) });
	const count = (c) => CC.tokens.computeConversationMetrics(c);
	await count(make('a', 50));
	await count(make('b', 50));
	assert.equal(counted, 100);
	assert.equal((await count(make('a', 50))).totalTokens, 200);
	assert.equal(counted, 100);
	await count(make('c', 4000)); // two huge chats push the oldest out
	await count(make('d', 4000));
	counted = 0;
	await count(make('b', 50));
	assert.equal(counted, 50);
});

test('hashing a huge unchanged message yields and can be cancelled', async () => {
	let clock = 0, yields = 0;
	class FakeDate extends Date { static now() { return (clock += 5); } }
	const CC = load(makeContext({ Date: FakeDate, scheduler: { yield: async () => { yields++; } } }), 'constants.js', 'tokens.js');
	CC.tokenizer = { isLoaded: () => true, countTokens: (t) => t.length };
	const big = chat('x'.repeat(3000000));
	const { totalTokens } = await CC.tokens.computeConversationMetrics(big);
	yields = 0;
	assert.equal((await CC.tokens.computeConversationMetrics(big)).totalTokens, totalTokens);
	assert.ok(yields >= 3 && yields < 30, `cached recount yields while hashing: ${yields}`);
	let polls = 0;
	assert.equal(await CC.tokens.computeConversationMetrics(big, { isStale: () => ++polls > 1 }), null);
});

test('claude.ai pages: every shared helper a page script names is loaded there', () => {
	const manifest = JSON.parse(readFileSync(new URL('../manifest_chrome.json', import.meta.url), 'utf8'));
	const scripts = manifest.content_scripts.flatMap((cs) => cs.js);
	const sharedFiles = scripts.filter((f) => f.startsWith('src/shared/'));
	const page = load(makeContext(), ...sharedFiles.map((f) => f.replace('src/', '../'))).shared;
	const missing = new Set();
	for (const file of scripts) {
		const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
		for (const [, name] of src.matchAll(/\b(?:CC\.shared|base|shared)\??\.(\w+)/g)) if (!(name in page)) missing.add(`${file}: ${name}`);
	}
	assert.deepEqual([...missing], []);
	// Popup/background-only helpers live in events.js.
	for (const name of ['weeklyForecast', 'periodComparison', 'workingPace']) {
		assert.equal(page[name], undefined);
		assert.equal(typeof shared[name], 'function');
	}
});

test('bridge: opening a chat shares the page\'s own tree download', async () => {
	const clock = makeClock();
	const posted = [], fetched = [];
	let listener, reply;
	const context = makeContext({ Date: clock.FakeDate, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
		URL, Request, CustomEvent, AbortController, TextDecoder,
		location: { origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		fetch: (url) => { fetched.push(url); return reply(); },
		postMessage: (m) => posted.push(m), addEventListener: (_t, fn) => { listener = fn; } });
	runSource('src/injected/bridge.js', context);
	const source = vm.runInContext('window', context);
	const tree = (name) => new globalThis.Response(JSON.stringify({ name }));
	const own = (id) => context.fetch(`/api/organizations/o/chat_conversations/${id}?tree=True`);
	let n = 0;
	const ask = (id, extra = { reuse: true }) => listener({ source, origin: 'https://claude.ai',
		data: { cc: 'ClaudeCounter', type: 'cc:request', requestId: `r${++n}`, kind: 'conversation', payload: { orgId: 'o', conversationId: id, ...extra } } });
	const drain = async (ms = 0) => { for (let i = 0; i < 5; i++) { await new Promise((r) => { setTimeout(r, 1); }); await settle(); } await clock.advance(ms); };

	// Asked first, as on navigation; the page starts and finishes later.
	let land;
	reply = () => new Promise((r) => { land = r; });
	ask('c1');
	const page = own('c1');
	await clock.advance(500);
	land(tree('one'));
	assert.equal((await (await page).json()).name, 'one', 'the page still gets its body');
	await drain();
	assert.equal(fetched.length, 1);
	assert.deepEqual(posted.map((m) => [m.type, m.payload.name]), [['cc:response', 'one']], 'delivered once');

	// Without reuse (branch switch, export) it is always a new download.
	await clock.advance(1000);
	reply = async () => tree('two');
	await ask('c1', {});
	assert.equal(fetched.length, 2);
	assert.equal(posted.at(-1).payload.name, 'two');

	// A failed page download falls back to our own.
	await clock.advance(6000);
	let calls = 0;
	reply = async () => { if (!calls++) throw new Error('aborted'); return tree('three'); };
	const failed = assert.rejects(own('c2'), /aborted/);
	const asked = ask('c2');
	await failed;
	await drain(500);
	await asked;
	assert.equal(posted.at(-1).payload.name, 'three');

	// Nobody asked: the event delivers it, and the copy is let go.
	posted.length = 0;
	reply = async () => tree('four');
	await own('c3');
	await drain(6000);
	assert.deepEqual(posted.map((m) => m.type), ['cc:conversation']);
	const late = ask('c3');
	await clock.advance(500);
	await late;
	assert.equal(fetched.length, 6);
});

test('ui: an idle tick writes nothing for any account shape or note', () => {
	const now = Date.now();
	const reset = new Date(now + 3600000).toISOString();
	const win = (utilization) => ({ utilization, resets_at: reset });
	const cap = [{ key: 'opus', label: 'Opus', pct: 85, resets_at: reset, window: 'weekly', window_hours: 168 }];
	const cases = {
		both: [{ five_hour: win(40), seven_day: win(20) }, now],
		'session only': [{ five_hour: win(40) }, now],
		'weekly only': [{ seven_day: win(20) }, now],
		'cap only': [{ buckets: cap }, now],
		old: [{ five_hour: win(40), seven_day: win(20) }, now - 86400000],
		none: [null, now]
	};
	const { ui, stats } = uiHarness();
	const idle = (name) => {
		ui.tick();
		for (const k of Object.keys(stats)) stats[k] = 0;
		ui.tick();
		assert.deepEqual(stats, { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 }, name);
	};
	for (const [name, args] of Object.entries(cases)) { ui.setUsage(...args); idle(name); }
	ui.setUsage(...cases.both);
	ui.setRefused({ at: now + 1, resetsAtMs: now + 3600000 });
	idle('refused');
	ui.setReloadNeeded();
	idle('reload needed');
	assert.equal(ui.staleSpan.classList.contains('cc-hidden'), false);
});

test('ui: a tooltip goes away with its trigger, key listener included', () => {
	const { ui, document } = uiHarness();
	const keys = new Set();
	document.addEventListener = (_type, fn) => keys.add(fn);
	document.removeEventListener = (_type, fn) => keys.delete(fn);
	const { sessionGroup: trigger, sessionTooltip: tip } = ui;
	const [show] = trigger.listeners.focus;
	show();
	assert.equal(tip.style.visibility, 'visible');
	ui._checkAttached();
	assert.equal(tip.style.visibility, 'visible', 'left alone while its trigger is there');
	trigger.isConnected = false;
	ui._checkAttached();
	assert.equal(tip.style.visibility, 'hidden');
	assert.equal(keys.size, 0);
	show(); // the hover delay ended after the removal
	assert.equal(tip.style.visibility, 'hidden');
	assert.equal(keys.size, 0);
});

test('a clock set back stalls neither anchor searches nor yielding', async () => {
	const clock = makeClock();
	const { CC, observers, timers } = domWatchHarness({ Date: clock.FakeDate });
	let hits = 0;
	CC.domWatch.observe(node(), {}, () => { hits++; }, { anchorSearch: true });
	observers[0].cb([record(node())]);
	clock.shift(-3600000);
	observers[0].cb([record(node())]);
	assert.equal(hits, 2, 'searched at once, not in an hour');
	assert.equal(timers.size, 0);

	let now = 1e12, yields = 0;
	class FakeDate extends Date { static now() { return now; } }
	const page = load(makeContext({ Date: FakeDate, scheduler: { yield: async () => { yields++; } } }), 'constants.js', 'tokens.js');
	let counted = 0;
	page.tokenizer = { isLoaded: () => true, countTokens: (t) => { now += counted++ ? 5 : -3600000; return t.length; } };
	await page.tokens.computeConversationMetrics(chat(...Array.from({ length: 30 }, (_, i) => `text ${i}`)));
	assert.ok(yields >= 8, `yields ${yields}`);
});

test('claude.ai pages stay within the page payload budget', () => {
	for (const name of ['manifest_chrome.json', 'manifest_firefox.json']) {
		const manifest = JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));
		const files = manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]);
		const report = shared.perfBudget(files.map((f) => ({ name: f, bytes: readFileSync(new URL(`../${f}`, import.meta.url)).length })));
		assert.ok(report.ok, `${name}: ${report.text}`);
	}
});

test('tokenizer: long unbroken runs are cut into pieces, other text is counted whole', () => {
	const real = require('../src/vendor/o200k_base.js');
	const pieces = [];
	const CC = load(makeContext({ GPTTokenizer_o200k_base: { countTokens: (t) => { pieces.push(t); return real.countTokens(t); } } }), 'tokenizer-loader.js');
	const count = (t) => { pieces.length = 0; return CC.tokenizer.countTokens(t); };
	const prose = 'Plain words, 日本語の文章。 '.repeat(500);
	assert.equal(count(prose), real.countTokens(prose));
	assert.equal(pieces.length, 1);
	for (const run of ['漢字仮名'.repeat(500), 'a'.repeat(2000), '-'.repeat(2000), ' '.repeat(2000), '😀'.repeat(1000)]) {
		const text = `intro ${run} outro`;
		const got = count(text);
		const whole = real.countTokens(text);
		assert.equal(pieces.join(''), text, 'nothing lost or counted twice');
		assert.ok(pieces.every((p) => p.length <= 6 + 512), 'no piece is long');
		assert.ok(pieces.every((p) => p.isWellFormed?.() ?? true), 'no emoji is split');
		assert.ok(Math.abs(got - whole) <= 2 * pieces.length, `${got} vs ${whole}`);
	}
});

test('floating pill: showing the same state again writes nothing, and hidden tabs do not retry', () => {
	const { stats, document, El } = uiHarness();
	class ShadowEl extends El { attachShadow() { this.shadow = new El(); return this.shadow; } }
	document.createElement = () => new ShadowEl();
	let tickRetry, retries = 0;
	const context = makeContext({ document, setInterval: (fn) => { tickRetry = fn; return 1; }, clearInterval() {} });
	const pill = load(context, 'ui-floating.js').floating.createFloatingPill({ onRetry: () => { retries++; } });
	const show = (text) => { pill.show(text, 'Retry', 'en', 'low'); pill.setDark(true); pill.update(text, 'low'); };
	const quiet = { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 };
	show('Session 9% left');
	Object.assign(stats, quiet);
	show('Session 9% left');
	assert.deepEqual(stats, quiet);
	show('Session 8% left');
	assert.equal(stats.textWrites, 1, 'a new number is still painted');

	document.hidden = true;
	tickRetry();
	assert.equal(retries, 0);
	document.hidden = false;
	tickRetry();
	assert.equal(retries, 1);
});
