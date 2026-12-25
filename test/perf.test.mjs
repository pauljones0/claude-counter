import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import './helpers/fixed-clock.mjs';
import { runSource } from './helpers/vm-app.mjs';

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

const load = (context, ...files) => {
	for (const f of files) {
		runSource(`src/content/${f}`, context);
	}
	return context.ClaudeCounter;
};
const makeContext = (extra = {}) => {
	const context = vm.createContext({ console, setTimeout, clearTimeout, Date, ...extra });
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

function uiHarness() {
	const stats = { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 };
	class El {
		constructor() {
			this.children = []; this.attrs = {}; this.title = ''; this.className = ''; this._text = '';
			this.tabIndex = -1; this.isConnected = true; this.dataset = {};
			// Direct writes (style.width = …) count like setProperty().
			this.style = new Proxy({ setProperty() { stats.styleWrites++; } },
				{ set: (t, k, v) => { stats.styleWrites++; t[k] = v; return true; } });
			this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		}
		get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
		set textContent(v) { stats.textWrites++; this._text = String(v); this.children = []; }
		appendChild(c) { this.children.push(c); return c; }
		replaceChildren(...kids) { stats.rebuilds++; this._text = ''; this.children = kids; }
		setAttribute(k, v) { stats.attrWrites++; this.attrs[k] = v; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener() {}
	}
	const root = new El();
	root.dataset.mode = 'dark';
	const document = { documentElement: root, body: new El(), createElement: () => new El(), createElementNS: () => new El(),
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
