import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/core.js');
require('../src/shared/usage.js');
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

const load = (context, ...files) => {
	for (const f of files) {
		vm.runInContext(readFileSync(new URL(`../src/content/${f}`, import.meta.url), 'utf8'), context);
	}
	return context.ClaudeCounter;
};
const makeContext = (extra = {}) => {
	const context = vm.createContext({ console, setTimeout, clearTimeout, ...extra });
	context.globalThis = context;
	context.window = context;
	return context;
};

function domWatchHarness() {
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
		clearTimeout: (id) => timers.delete(id)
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

function uiHarness() {
	const stats = { textWrites: 0, styleWrites: 0, rebuilds: 0 };
	class El {
		constructor() {
			this.children = []; this.attrs = {}; this.title = ''; this.className = ''; this._text = '';
			this.tabIndex = -1; this.isConnected = true; this.dataset = {};
			this.style = { setProperty() { stats.styleWrites++; } };
			this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		}
		get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
		set textContent(v) { stats.textWrites++; this._text = String(v); this.children = []; }
		appendChild(c) { this.children.push(c); return c; }
		replaceChildren(...kids) { stats.rebuilds++; this._text = ''; this.children = kids; }
		setAttribute(k, v) { this.attrs[k] = v; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener() {}
	}
	const root = new El();
	root.dataset.mode = 'dark';
	const document = { documentElement: root, body: new El(), createElement: () => new El(),
		createTextNode: (t) => { const e = new El(); e._text = t; return e; },
		querySelector: () => null, contains: () => true };
	const CC = load(makeContext({ document }), '../shared/core.js', '../shared/usage.js', '../shared/i18n.js', 'constants.js', 'ui.js');
	const watched = [];
	CC.domWatch = { observe: (target) => {
		const w = { target, live: true }; watched.push(w); return () => { w.live = false; };
	} };
	const ui = new CC.ui.CounterUI();
	ui.initialize();
	return { ui, root, stats, watched, document, El };
}

test('ui: repeating the same usage or header render writes nothing to the DOM', () => {
	const { ui, root, stats } = uiHarness();
	const u = usage(40, 20);
	ui.setUsage(u, Date.now());
	ui.setConversationMetrics({ totalTokens: 1000 });
	Object.assign(stats, { textWrites: 0, styleWrites: 0, rebuilds: 0 });
	ui.setUsage(u, Date.now());
	ui._renderHeader();
	assert.deepEqual(stats, { textWrites: 0, styleWrites: 0, rebuilds: 0 });
	assert.match(ui.headerContainer.textContent, /1,000 tokens/);
	root.dataset.mode = 'light';
	ui.refreshProgressChrome();
	assert.ok(stats.styleWrites > 0, 'theme change still repaints');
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
