import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import './helpers/fixed-clock.mjs';
import { runSource } from './helpers/vm-app.mjs';

// First-run, empty/stale states, alerts permission, clear and import
// feedback: the popup/welcome scripts run against a small DOM shim
// and a fake extension API, so the real handlers are exercised.
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SHARED = ['core', 'usage', 'i18n', 'i18n-extension', 'analytics', 'advanced', 'reliability', 'storage', 'transfer', 'events'];
const now = Date.now();
const clone = (v) => JSON.parse(JSON.stringify(v));
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => { setTimeout(r, 0); }); };

class El {
	constructor(tag = 'div') {
		Object.assign(this, {
			tagName: tag.toUpperCase(), children: [], style: {}, dataset: {}, attributes: {},
			listeners: {}, hidden: false, checked: false, disabled: false, value: '', _text: '', _classes: new Set()
		});
		this.classList = {
			add: (c) => this._classes.add(c), remove: (c) => this._classes.delete(c),
			contains: (c) => this._classes.has(c),
			toggle: (c, on = !this._classes.has(c)) => { if (on) this._classes.add(c); else this._classes.delete(c); }
		};
	}
	get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
	set textContent(v) { this._text = String(v); this.children = []; }
	set className(v) { this._classes = new Set(String(v).split(/\s+/)); }
	get className() { return [...this._classes].join(' '); }
	appendChild(c) { this.children.push(c); return c; }
	replaceChildren(...kids) { this._text = ''; this.children = kids; }
	addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
	setAttribute(k, v) { this.attributes[k] = String(v); }
	getAttribute(k) { return this.attributes[k] ?? null; }
	removeAttribute(k) { delete this.attributes[k]; }
	toggleAttribute(k, on) { if (k === 'hidden') this.hidden = !!on; }
	after(el) { this.followedBy = el; }
	async fire(type, event = {}) { for (const fn of this.listeners[type] || []) await fn({ target: this, ...event }); }
}

async function openPopup({ stored = {}, permissions, sendMessage, language = 'en-US', readFails = false } = {}) {
	const html = read('src/popup/popup.html');
	const byId = new Map([...html.matchAll(/id="([^"]+)"/g)].map((m) => [m[1], new El()]));
	const inputs = [...html.matchAll(/data-setting="([^"]+)"/g)].map((m) => {
		const el = new El('input');
		el.dataset.setting = m[1];
		return el;
	});
	const store = clone(stored);
	const changeListeners = [], frames = [];
	const chrome = {
		runtime: { getManifest: () => ({ version: '0.0.0' }), sendMessage },
		permissions: { contains: async () => false, request: async () => true, ...permissions },
		storage: {
			local: { get: async () => { if (readFails) throw new Error('disk'); return clone(store); }, set: async (w) => { Object.assign(store, clone(w)); } },
			onChanged: { addListener: (fn) => changeListeners.push(fn) }
		}
	};
	const warnings = [];
	const context = vm.createContext({
		console: { ...console, warn: (...args) => warnings.push(args.map(String).join(' ')) },
		setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; }, clearTimeout,
		setInterval: () => 0, requestAnimationFrame: (fn) => frames.push(fn), URL, Blob, Intl, Date, Math, JSON, chrome,
		navigator: { language },
		document: {
			activeElement: null, getElementById: (id) => byId.get(id) || null,
			createElement: (tag) => new El(tag),
			querySelectorAll: (sel) => (sel === '[data-setting]' ? inputs : [])
		}
	});
	for (const f of SHARED) runSource(`src/shared/${f}.js`, context);
	runSource('src/popup/details-text.js', context);
	runSource('src/popup/popup.js', context);
	await flush();
	const focused = [];
	for (const [id, el] of byId) el.focus = () => focused.push(id);
	return { $: (id) => byId.get(id), ids: [...byId.keys()], focused, setting: (k) => inputs.find((i) => i.dataset.setting === k), store, warnings, shared: context.ClaudeCounter.shared,
		/** Deliver a storage change; returns how many renders it caused. */
		changed: (changes) => {
			for (const fn of changeListeners) fn(clone(changes), 'local');
			const due = frames.splice(0);
			for (const fn of due) fn();
			return due.length;
		} };
}
const file = (data) => ({ target: { files: [{ size: 100, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) }] } });
const usageSnap = (session, weekly, updatedAt = now) => ({
	usage: {
		five_hour: session === null ? null : { utilization: session, resets_at: new Date(now + 3600000).toISOString() },
		seven_day: weekly === null ? null : { utilization: weekly, resets_at: new Date(now + 86400000).toISOString() }
	},
	state: 'ok', updatedAt, source: 'usage', orgId: 'org-a'
});

test('first run: one sentence and one button, no dashed bars', async () => {
	const { $ } = await openPopup();
	assert.equal($('empty').hidden, false);
	assert.equal($('open-claude').hidden, false);
	for (const id of ['session-block', 'weekly-block', 'binding-block', 'hero', 'reset-alert', 'freshness', 'no-limits']) {
		assert.equal($(id).hidden, true, id);
	}
});

test('no-limits plan and single-window plans show only what exists', async () => {
	const free = await openPopup({ stored: { ccSnapshot: { usage: null, state: 'no-limits', updatedAt: now } } });
	assert.equal(free.$('no-limits').hidden, false);
	assert.equal(free.$('open-claude').hidden, true);
	assert.equal(free.$('session-block').hidden, true);
	const weeklyOnly = await openPopup({ stored: { ccSnapshot: usageSnap(null, 40) } });
	assert.equal(weeklyOnly.$('session-block').hidden, true);
	assert.equal(weeklyOnly.$('weekly-block').hidden, false);
});

test('stale numbers link straight to claude.ai; fresh ones do not', async () => {
	const stale = await openPopup({ stored: { ccSnapshot: usageSnap(30, 40, now - 86400000) } });
	const link = stale.$('freshness').children[0];
	assert.equal(link.href, 'https://claude.ai');
	assert.match(link.textContent, /open claude\.ai to refresh/);
	const fresh = await openPopup({ stored: { ccSnapshot: usageSnap(30, 40) } });
	assert.equal(fresh.$('freshness').children.length, 0);
	assert.equal(fresh.$('freshness').textContent, 'Updated just now');
});

test('reset alert is offered when low even before any history exists', async () => {
	const { $, store } = await openPopup({ stored: { ccSnapshot: usageSnap(90, 40) } });
	assert.equal($('reset-alert').hidden, false);
	await $('reset-alert').fire('click');
	assert.equal(store.ccSettings.queueReminder, true);
	assert.equal($('reset-alert').attributes['aria-pressed'], 'true');
});

test('refused or throwing permission prompt: alert stays off and says why', async () => {
	for (const request of [async () => false, async () => { throw new Error('user gesture'); }]) {
		const { $, setting, store } = await openPopup({ stored: { ccSnapshot: usageSnap(90, 40) }, permissions: { request } });
		await $('reset-alert').fire('click');
		assert.equal(store.ccSettings, undefined);
		assert.equal($('notify-status').hidden, false);
		assert.equal($('reset-alert').followedBy, $('notify-status'));
		assert.equal($('live').textContent, $('notify-status').textContent);
		const alerts = setting('alerts');
		alerts.checked = true;
		await alerts.fire('change');
		assert.equal(alerts.checked, false);
		assert.equal(alerts.followedBy, $('notify-status'));
	}
});

test('clear history needs a second click; leaving the button cancels', async () => {
	const { $, store } = await openPopup({ stored: { ccHistory: [{ t: now - 1000, session: 5, weekly: 5 }] } });
	const clear = $('clear-history');
	await clear.fire('click');
	assert.equal(clear.textContent, 'Clear all history?');
	assert.equal(store.ccHistory.length, 1);
	await clear.fire('blur');
	assert.equal(clear.textContent, 'Clear');
	await clear.fire('click');
	assert.equal(store.ccHistory.length, 1);
	await clear.fire('click');
	assert.equal(store.ccHistory.length, 0);
	assert.equal($('history-status').textContent, 'History cleared.');
});

test('a write the background refuses is never forced or reported as done', async () => {
	const { $, store, warnings } = await openPopup({
		stored: { ccHistory: [{ t: now - 1000, session: 5, weekly: 5 }], ccSettings: { effortLevel: 'low' } },
		sendMessage: async () => ({ ok: false, error: 'disk' })
	});
	const before = clone(store);
	await $('clear-history').fire('click');
	await $('clear-history').fire('click');
	assert.notEqual($('history-status').textContent, 'History cleared.');
	await $('import-history').fire('change', file([{ t: now - 500, session: 2, weekly: 2 }]));
	assert.match($('history-status').textContent, /Could not save the import/);
	assert.equal($('live').textContent, $('history-status').textContent);
	$('effort-level').value = 'high';
	await $('effort-level').fire('change');
	assert.equal($('effort-level').value, 'low'); // shows what is in force
	assert.equal($('save-status').textContent, 'Could not save. Nothing was changed.');
	assert.equal($('effort-level').followedBy, $('save-status'));
	assert.deepEqual(warnings, ['Claude Counter: settings not saved Error: Storage write refused: disk']);
	assert.deepEqual(store, before);
});

test('history import reports bad files and points skipped by an earlier clear', async () => {
	const { $, store } = await openPopup({ stored: { ccHistoryClearedAt: now - 5000 } });
	const spoken = [];
	for (const bad of ['not json', { points: [] }]) {
		await $('import-history').fire('change', file(bad));
		assert.match($('history-status').textContent, /not a Claude Counter history export/);
		spoken.push($('live').textContent);
	}
	assert.match(spoken[0], /not a Claude Counter history export/);
	assert.notEqual(spoken[1], spoken[0], 'a repeated error is announced again');
	await $('import-history').fire('change', file([{ t: now - 9000, session: 1, weekly: 1 }, { t: now - 1000, session: 2, weekly: 2 }]));
	assert.deepEqual(store.ccHistory.map((p) => p.t), [now - 1000]);
	assert.equal($('history-status').textContent, 'History imported. Points from before your last clear were skipped.');
	assert.equal($('live').textContent, $('history-status').textContent);
});

test('backup import survives a refused prompt; held permission is not re-asked', async () => {
	const backup = { kind: 'claude-counter-backup', version: 1, settings: { alerts: true, theme: 'dark' }, history: [{ t: now - 1000, session: 2, weekly: 2 }] };
	const refused = await openPopup({ permissions: { request: async () => { throw new Error('user gesture'); } } });
	await refused.$('import-backup').fire('change', file(backup));
	await refused.$('import-confirm').fire('click');
	assert.equal(refused.store.ccSettings.alerts, false);
	assert.equal(refused.store.ccSettings.theme, 'dark');
	assert.equal(refused.store.ccHistory.length, 1);
	assert.match(refused.$('details-status').textContent, /^Backup imported.*alerts stay off\.$/);
	const held = await openPopup({ permissions: { contains: async () => true, request: async () => assert.fail('asked again') } });
	await held.$('import-backup').fire('change', file(backup));
	await held.$('import-confirm').fire('click');
	assert.equal(held.store.ccSettings.alerts, true);
});

test('settings: unusable thresholds keep the old ones; dependents follow their parent', async () => {
	const { $, setting, store } = await openPopup({ stored: { ccSettings: { alerts: true, alertThresholds: [60], showBadge: false, peakMode: 'off' } } });
	$('alert-thresholds').value = 'abc';
	await $('alert-thresholds').fire('change');
	assert.deepEqual(store.ccSettings.alertThresholds, [60]);
	assert.equal($('alert-thresholds').value, 'abc'); // left to be corrected
	assert.equal($('alert-thresholds').attributes['aria-invalid'], 'true');
	assert.match($('thresholds-status').textContent, /^Not saved/);
	assert.equal($('live').textContent, $('thresholds-status').textContent);
	$('alert-thresholds').value = '50, 70';
	await $('alert-thresholds').fire('change');
	assert.deepEqual(store.ccSettings.alertThresholds, [50, 70]);
	assert.equal($('alert-thresholds').attributes['aria-invalid'], 'false');
	assert.equal($('thresholds-status').hidden, true);
	for (const id of ['badge-mode', 'peak-start', 'peak-end', 'peak-multiplier']) assert.equal($(id).disabled, true, id);
	// "Off" used to be a choice in the list too: one switch now.
	assert.equal($('peak-mode').disabled, true);
	assert.equal(setting('showPeak').checked, false);
	setting('showPeak').checked = true;
	await setting('showPeak').fire('change');
	assert.equal(store.ccSettings.peakMode, 'pacific');
	assert.equal($('peak-mode').disabled, false);
});

test('backup import: nothing is written before Import, and Cancel leaves no trace', async () => {
	const backup = { kind: 'claude-counter-backup', version: 1, settings: { theme: 'dark' }, history: [{ t: now - 1000, session: 2, weekly: 2 }] };
	const { $, store } = await openPopup();
	await $('import-backup').fire('change', file(backup));
	assert.equal($('import-preview').hidden, false);
	assert.match($('import-summary').textContent, /1 history point\./);
	assert.deepEqual(store, {});
	await $('import-cancel').fire('click');
	assert.equal($('import-preview').hidden, true);
	await $('import-confirm').fire('click');
	assert.deepEqual(store, {}, 'a cancelled file cannot be imported');
	await $('import-backup').fire('change', file(backup));
	await $('import-confirm').fire('click');
	assert.equal(store.ccSettings.theme, 'dark');
	assert.equal(store.ccHistory.length, 1);
	assert.equal($('import-preview').hidden, true);
	assert.match($('details-status').textContent, /^Backup imported/);
	assert.equal($('settings-undo').hidden, false);
});

test('limit refused: the hero says so until the reset, whatever the old numbers were', async () => {
	const refusedSnap = (extra) => ({ ...usageSnap(40, 20), state: 'limit-refused', fetchedAt: now, resetsAtMs: now + 3600000, ...extra });
	const { $ } = await openPopup({ stored: { ccSnapshot: refusedSnap() } });
	assert.equal($('hero').hidden, false);
	assert.equal($('messages-left').hidden, true);
	assert.match($('verdict-text').textContent, /^Limit reached · Resets in 1h/);
	assert.equal($('freshness').textContent, 'Updated just now');
	const bare = await openPopup({ stored: { ccSnapshot: refusedSnap({ usage: null }) } });
	assert.equal(bare.$('hero').hidden, false);
	assert.equal(bare.$('empty').hidden, true);
	assert.equal(bare.$('freshness').hidden, true);
	const over = await openPopup({ stored: { ccSnapshot: refusedSnap({ resetsAtMs: now - 1000 }) } });
	assert.doesNotMatch(over.$('verdict-text').textContent, /Limit reached/);
});

test('reset alert is not offered when no reset is known', async () => {
	const snap = usageSnap(95, 40);
	snap.usage.five_hour.resets_at = null;
	snap.usage.seven_day.resets_at = null;
	const { $ } = await openPopup({ stored: { ccSnapshot: snap, ccSettings: { queueReminder: true } } });
	assert.equal($('reset-alert').hidden, true);
});

test('import pickers stay keyboard reachable', () => {
	const inputs = read('src/popup/popup.html').match(/<input[^>]*type="file"[^>]*>/g);
	assert.equal(inputs.length, 2);
	for (const tag of inputs) {
		assert.match(tag, /(?:visually-hidden|sr-only)/);
		assert.doesNotMatch(tag, /\shidden/);
	}
	assert.match(read('src/popup/popup.css'), /\.import-label:focus-within/);
});

test('welcome: ticks live, counts no-limits plans, shows the real shortcut', async () => {
	const steps = Object.fromEntries(['pin', 'open', 'alerts'].map((k, i) => {
		const li = new El('li');
		const badge = new El('span');
		badge.textContent = String(i + 1);
		li.querySelector = () => badge;
		return [k, li];
	}));
	const line = new El('p');
	const store = {};
	let onChanged;
	const context = vm.createContext({
		navigator: { language: 'en-US' },
		document: {
			documentElement: {}, querySelectorAll: () => [], getElementById: () => line,
			querySelector: (sel) => { const m = sel.match(/"(\w+)"/); return m ? steps[m[1]] : null; }
		},
		chrome: {
			commands: { getAll: async () => [{ name: '_execute_action', shortcut: 'Ctrl+Shift+9' }] },
			storage: { local: { get: async () => store }, onChanged: { addListener: (fn) => { onChanged = fn; } } }
		}
	});
	for (const f of ['core', 'usage', 'i18n', 'i18n-extension']) runSource(`src/shared/${f}.js`, context);
	runSource('src/welcome/welcome.js', context);
	await flush();
	assert.equal(line.textContent, 'Press Ctrl+Shift+9 to open the popup.');
	const badge = steps.open.querySelector();
	assert.equal(badge.textContent, '2');
	store.ccSnapshot = { usage: null, state: 'no-limits' };
	onChanged({ ccSnapshot: {} }, 'local');
	await flush();
	assert.equal(badge.textContent, '✓');
	delete store.ccSnapshot;
	onChanged({ ccSnapshot: {} }, 'local');
	await flush();
	assert.equal(badge.textContent, '2');
});

test('floating pill: shows, retries on click and timer, and stays closed once closed', () => {
	const attached = [];
	const intervals = new Map();
	class Node extends El {
		attachShadow({ mode }) { this.mode = mode; this.root = new El(); return this.root; }
	}
	const context = vm.createContext({
		setInterval: (fn, ms) => { intervals.set(1, { fn, ms }); return 1; }, clearInterval: (id) => intervals.delete(id),
		document: { body: { appendChild: (el) => attached.push(el) }, contains: (el) => attached.includes(el), createElement: (tag) => new Node(tag) }
	});
	runSource('src/content/ui-floating.js', context);
	let retries = 0;
	const pill = context.ClaudeCounter.floating.createFloatingPill({ onRetry: () => { retries++; throw new Error('no anchor'); }, hideLabel: () => 'Close' });
	assert.equal(pill.isVisible(), false);
	pill.show('Session 27% left');
	pill.show('Session 26% left');
	assert.equal(attached.length, 1);
	const [host] = attached;
	assert.equal(host.mode, 'closed');
	assert.equal(host.attributes['data-cc'], 'floating');
	const [text, close] = host.root.children[1].children;
	assert.equal(text.textContent, 'Session 26% left');
	assert.equal(text.attributes['aria-label'], 'Session 26% left. Claude Counter');
	pill.show('Sitzung 26 % übrig', 'Zurücksetzen', 'de');
	assert.equal(host.attributes.lang, 'de');
	assert.equal(text.attributes['aria-label'], 'Sitzung 26 % übrig. Zurücksetzen');
	assert.equal(close.attributes['aria-label'], 'Close');
	assert.equal(intervals.get(1).ms, 30000);
	intervals.get(1).fn(); // a failing retry must not throw
	assert.equal(retries, 1);
	pill.setDark(true);
	assert.equal(host.attributes['data-theme'], 'dark');
	pill.hide();
	assert.equal(pill.isVisible(), false);
	assert.equal(intervals.size, 0, 'no polling while hidden');
	pill.update('ignored while hidden');
	pill.show('Weekly 5% left');
	assert.equal(text.textContent, 'Weekly 5% left');
	close.listeners.click[0]();
	pill.show('again');
	assert.equal(pill.isVisible(), false, 'closed until the page reloads');
});

test('floating pill: marks low and limit states, and yields to a side panel', () => {
	let under;
	const block = (left, right, panel = false) => ({ closest: () => (panel ? {} : null), getBoundingClientRect: () => ({ left, right }) });
	class Node extends El {
		attachShadow() { this.root = new El(); return this.root; }
		getBoundingClientRect() { return { left: 1388, right: 1588, top: 860, bottom: 888, width: 200 }; }
	}
	let made = null;
	const context = vm.createContext({
		innerWidth: 1600, setInterval: () => 1, clearInterval() {},
		document: { body: { appendChild: (el) => { made = el; } }, contains: () => true, createElement: (tag) => new Node(tag),
			elementsFromPoint: () => [made, under] }
	});
	runSource('src/content/ui-floating.js', context);
	const pill = context.ClaudeCounter.floating.createFloatingPill();
	const visibility = (el) => { under = el; pill.show('Session 5% left', '', '', 'low'); return made.style.visibility; };
	assert.equal(visibility(block(288, 1600)), ''); // the page's own backdrop
	assert.equal(made.attributes['data-level'], 'low');
	assert.equal(visibility(block(900, 1600)), 'hidden'); // a right-hand panel
	assert.equal(visibility(block(0, 1600, true)), 'hidden'); // something interactive
	assert.equal(visibility(block(460, 1400)), 'hidden'); // message text
	assert.equal(visibility(block(0, 1585)), ''); // free again, beside a scrollbar
	pill.update('Session · Limit reached', 'limit');
	assert.equal(made.attributes['data-level'], 'limit');
	pill.update('Session 90% left');
	assert.equal(made.attributes['data-level'], '');
});

test('early bridge: injects the packaged page script once', () => {
	const added = [];
	const context = vm.createContext({
		chrome: { runtime: { getURL: (p) => `chrome-extension://ext/${p}` } },
		document: { getElementById: (id) => added.find((el) => el.id === id) || null, createElement: (tag) => new El(tag),
			head: null, documentElement: { appendChild: (el) => added.push(el) } }
	});
	runSource('src/content/early-bridge.js', context);
	runSource('src/content/early-bridge.js', context);
	assert.equal(added[0].tagName, 'SCRIPT');
	assert.equal(added[0].src, 'chrome-extension://ext/src/injected/bridge.js');
	assert.equal(typeof added[0].onload, 'function');
});

test('floating pill respects the bars toggle and % used, and is never empty', () => {
	const context = vm.createContext({ navigator: { language: 'en-US' }, Date, Math, Intl });
	for (const f of ['core', 'usage', 'i18n']) runSource(`src/shared/${f}.js`, context);
	runSource('src/content/ui.js', context);
	const CC = context.ClaudeCounter;
	const calls = [];
	CC.floating = { createFloatingPill: () => ({ show: (t) => calls.push(t), hide: () => calls.push(null) }) };
	const ui = new CC.ui.CounterUI();
	ui._showFloating();
	assert.deepEqual(calls, []);
	ui.lastUsage = usageSnap(73, 41).usage;
	ui._showFloating();
	ui.settings = { ...ui.settings, usageDisplay: 'used' };
	ui._showFloating();
	ui.settings = { ...ui.settings, showUsageBars: false };
	ui._showFloating();
	assert.deepEqual(calls, ['Session 27% left', 'Session 73% used', null]);
});

/** The real CounterUI on the small DOM above, with controllable time. */
function openRow({ pathname } = {}) {
	const attached = [];
	const timers = [];
	const keyListeners = new Set();
	let at = now;
	class Clock extends Date { static now() { return at; } }
	class Node extends El {
		constructor(tag) { super(tag); this.tabIndex = -1; }
		hasAttribute(k) { return k in this.attributes; }
		getAttribute(k) { return this.attributes[k] ?? null; }
	}
	const body = new Node('body');
	const context = vm.createContext({
		navigator: { language: 'en-US' }, Date: Clock, Math, Intl, ...(pathname && { location: { pathname } }),
		setTimeout: (fn) => timers.push(fn), clearTimeout() {},
		document: { body, documentElement: new Node('html'), querySelector: () => null,
			addEventListener: (_, fn) => keyListeners.add(fn), removeEventListener: (_, fn) => keyListeners.delete(fn),
			contains: (el) => attached.includes(el), createElement: (tag) => new Node(tag), createElementNS: (_, tag) => new Node(tag) }
	});
	context.window = context;
	for (const f of ['core', 'usage', 'i18n']) runSource(`src/shared/${f}.js`, context);
	runSource('src/content/constants.js', context);
	runSource('src/content/ui.js', context);
	const CC = context.ClaudeCounter;
	const pill = [];
	CC.floating = { createFloatingPill: () => ({ show: (t) => pill.push(t), hide: () => pill.push(null), setDark() {}, isVisible: () => false }) };
	const ui = new CC.ui.CounterUI();
	ui.initialize();
	return { ui, pill, timers, page: context, advance: (ms) => { at += ms; }, keydown: (e) => { for (const fn of [...keyListeners]) fn(e); } };
}
const isShown = (el) => !el.classList.contains('cc-hidden') && !el.classList.contains('cc-outranked');

test('in-page: a refused message says Limit reached with one reset, until a newer reading', () => {
	const { ui, advance } = openRow();
	ui.setUsage(usageSnap(40, 20).usage, now);
	assert.match(ui.sessionUsageSpan.textContent, /Resets in/);
	advance(1000);
	ui.setRefused({ at: now + 1000, resetsAtMs: now + 7200000 });
	assert.ok(isShown(ui.staleSpan));
	assert.match(ui.staleSpan.textContent, /^Limit reached · Resets in (?:1h 59m|2h 00m)$/);
	assert.match(ui.staleSpan.title, /\(.*\d.*\)$/); // the clock time is one hover away
	assert.equal(ui.sessionUsageSpan.textContent, 'Session 60% left');
	assert.match(ui.liveSpan.textContent, /^Limit reached/);
	ui.setUsage(ui.lastUsage, now + 2000);
	assert.ok(!isShown(ui.staleSpan));
	// Without any reading the row still appears; the reset clears it.
	const bare = openRow();
	bare.ui.setRefused({ at: now, resetsAtMs: now + 60000 });
	assert.ok(isShown(bare.ui.usageLine));
	bare.advance(61000);
	bare.ui.setUsage(null);
	assert.ok(!isShown(bare.ui.usageLine));
	// A window already at its limit is not told twice.
	const full = openRow();
	full.ui.setUsage(usageSnap(100, 20).usage, now);
	full.ui.setRefused({ at: now, resetsAtMs: null });
	assert.ok(!isShown(full.ui.staleSpan));
});

test('in-page: failed refresh and failed export say so, then go quiet', async () => {
	const { ui, timers } = openRow();
	ui.setUsage(usageSnap(40, 20).usage, now);
	ui.onUsageRefresh = async () => false;
	await ui._refresh();
	assert.ok(isShown(ui.staleSpan));
	assert.match(ui.staleSpan.textContent, /^Could not refresh/);
	assert.match(ui.liveSpan.textContent, /^Could not refresh/);
	timers.pop()();
	assert.ok(!isShown(ui.staleSpan));
	ui.setConversationMetrics({ totalTokens: 1000 });
	ui.showExportFailed();
	assert.match(ui.headerContainer.textContent, /Export failed/);
	timers.pop()();
	assert.doesNotMatch(ui.headerContainer.textContent, /Export failed/);
});

test('in-page: an account with only model caps gets a bar, never a row of bare buttons', () => {
	const { ui } = openRow();
	ui.setUsage({ buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 12, resets_at: null }] }, now);
	assert.ok(isShown(ui.usageLine));
	assert.ok(isShown(ui.bucketGroup));
	assert.equal(ui.bucketUsageSpan.textContent, 'Opus weekly 88% left');
	ui.setUsage({ buckets: [{ key: 'x', label: 'X', pct: null }] }, now);
	assert.ok(!isShown(ui.usageLine));
});

test('floating pill: waits out page load and stays off pages without a message box', () => {
	const chat = openRow({ pathname: '/chat/abc' });
	chat.ui.setUsage(usageSnap(73, 41).usage, now);
	chat.ui._checkAttached();
	assert.deepEqual(chat.pill, []);
	chat.advance(10000);
	chat.ui._checkAttached();
	assert.deepEqual(chat.pill, ['Session 27% left']);
	const list = openRow({ pathname: '/recents' });
	list.ui.setUsage(usageSnap(73, 41).usage, now);
	list.ui._checkAttached();
	list.advance(10000);
	list.ui._checkAttached();
	assert.deepEqual(list.pill, []);
	// Narrow windows have no free corner to float in.
	assert.match(read('src/content/ui-floating.js'), /max-width:1399px\)\{:host\{display:none\}/);
});

test('welcome: turning alerts on confirms it and moves focus; the saved theme applies', async () => {
	const els = { 'alerts-status': new El('p'), 'enable-alerts': new El('button'), shortcut: new El('p') };
	let focused = null;
	els['alerts-status'].focus = () => { focused = 'alerts-status'; };
	const root = new El('html');
	const store = { ccSettings: { theme: 'dark' } };
	const context = vm.createContext({
		navigator: { language: 'en-US' },
		document: { documentElement: root, querySelectorAll: () => [], querySelector: () => null, getElementById: (id) => els[id] || null },
		chrome: {
			permissions: { request: async () => true },
			runtime: { sendMessage: async ({ write }) => { Object.assign(store, clone(write)); return { ok: true }; } },
			storage: { local: { get: async () => clone(store) }, onChanged: { addListener() {} } }
		}
	});
	for (const f of ['core', 'usage', 'i18n', 'i18n-extension']) runSource(`src/shared/${f}.js`, context);
	runSource('src/welcome/welcome.js', context);
	await flush();
	assert.equal(root.dataset.theme, 'dark');
	await els['enable-alerts'].fire('click');
	assert.equal(store.ccSettings.alerts, true);
	assert.equal(els['alerts-status'].textContent, 'Done · Alerts at 80% / 95% used');
	assert.equal(focused, 'alerts-status');
});

test('popup: Details recomputes only for data it shows; our own settings echo renders nothing', async () => {
	const { $, setting, shared, store, changed } = await openPopup({ stored: { ccSnapshot: usageSnap(30, 40) } });
	let passes = 0;
	const original = shared.weeklyForecast;
	shared.weeklyForecast = (...args) => { passes++; return original(...args); };
	assert.equal(changed({ ccFetchStatus: { newValue: { state: 'ok', at: now } } }), 1);
	assert.equal(passes, 0, 'nothing in Details depends on the fetch status');
	assert.equal(changed({ ccSnapshot: { newValue: usageSnap(35, 45) } }), 1);
	assert.equal(passes, 1);
	const toggle = setting('showPace');
	toggle.checked = false;
	await toggle.fire('change');
	await flush();
	assert.equal(passes, 2);
	assert.equal(changed({ ccSettings: { newValue: store.ccSettings } }), 0);
	assert.equal(changed({ ccSettings: { newValue: { ...store.ccSettings, showPace: true } } }), 1, 'another page changed it');
	assert.equal(passes, 3);
	assert.ok($('details'));
});

test('settings undo and refused fields: focus, announcements and error links', async () => {
	const { $, store, focused } = await openPopup({ stored: { ccSettings: { theme: 'dark' } } });
	$('peak-start').value = '20';
	$('peak-end').value = '3';
	await $('peak-start').fire('change');
	$('work-start').value = '9';
	$('work-end').value = '17';
	await $('work-start').fire('change');
	// Saving one group leaves the other group's error in place.
	assert.equal($('peak-start').attributes['aria-invalid'], 'true');
	assert.equal($('peak-hours-status').hidden, false);
	assert.equal($('work-hours-status').hidden, true);
	await $('reset-settings').fire('click');
	await $('reset-settings').fire('click');
	assert.equal(store.ccSettings.theme, 'auto');
	assert.equal($('live').textContent, 'Settings reset to defaults.');
	assert.equal($('peak-start').attributes['aria-invalid'], 'false');
	assert.equal($('peak-hours-status').hidden, true);
	await $('settings-undo').fire('click');
	assert.equal(store.ccSettings.theme, 'dark');
	assert.equal($('settings-undo').hidden, true);
	assert.equal(focused.at(-1), 'reset-settings');
	assert.equal($('live').textContent, 'Previous settings restored.');
	const html = read('src/popup/popup.html');
	for (const [field, status] of [['alert-thresholds', 'thresholds-status'], ['peak-start', 'peak-hours-status'], ['peak-end', 'peak-hours-status'],
		['peak-multiplier', 'multiplier-status'], ['work-start', 'work-hours-status'], ['work-end', 'work-hours-status'], ['plan-price', 'price-status']]) {
		assert.match(html.match(new RegExp(`<input id="${field}"[^>]*>`))[0], new RegExp(`aria-describedby="${status}"`));
		assert.ok(html.includes(`<p id="${status}"`));
	}
});

test('popup: messages already on screen follow a language change', async () => {
	const { $ } = await openPopup({ permissions: { request: async () => false } });
	$('alert-thresholds').value = 'abc';
	await $('alert-thresholds').fire('change');
	await $('reset-alert').fire('click'); // refused: leaves the note
	assert.match($('thresholds-status').textContent, /^Not saved/);
	assert.match($('notify-status').textContent, /^Notifications are not allowed/);
	$('language').value = 'de';
	await $('language').fire('change');
	assert.match($('thresholds-status').textContent, /^Nicht gespeichert/);
	assert.equal($('thresholds-status').hidden, false);
	assert.equal($('alert-thresholds').value, 'abc');
	assert.match($('notify-status').textContent, /^Benachrichtigungen sind nicht erlaubt/);
	assert.match(read('src/popup/popup.html'), /<button id="reset-alert"[^>]*aria-describedby="reset-alert-note"/);
});

test('settings undo that cannot be saved stays available', async () => {
	let fail = false;
	const { $, store } = await openPopup({
		stored: { ccSettings: { theme: 'dark' } },
		sendMessage: async ({ write }) => { if (fail) return { ok: false, error: 'disk' }; Object.assign(store, clone(write)); return { ok: true, merged: write }; }
	});
	await $('reset-settings').fire('click');
	await $('reset-settings').fire('click');
	fail = true;
	await $('settings-undo').fire('click');
	assert.equal($('settings-undo').hidden, false);
	assert.match($('live').textContent, /^Could not save/);
	fail = false;
	await $('settings-undo').fire('click');
	assert.equal(store.ccSettings.theme, 'dark');
});

test('popup: no English left in Japanese, and percentages follow its word order', async () => {
	const history = Array.from({ length: 30 }, (_, i) => ({ t: now - (30 - i) * 3600000, session: (i * 7) % 90, weekly: 10 + i }));
	const snapshot = usageSnap(92, 60);
	Object.assign(snapshot.usage, { routines: { used: 1, limit: 5 }, buckets: [{ key: 'five_hour_x', label: '特別', pct: 30, window_hours: 5 }] });
	const { $, ids } = await openPopup({ language: 'ja-JP', stored: { ccSnapshot: snapshot, ccHistory: history } });
	assert.equal($('session-pct').textContent, '残り8%');
	assert.deepEqual($('session-pct').children.map((c) => c.textContent), ['残り', '8%']);
	assert.match($('buckets').textContent, /ルーティン：1 \/ 5 回/);
	assert.ok($('heatmap-rows').children.length > 0);
	for (const id of ids) {
		for (const s of [$(id).textContent, $(id).attributes['aria-label'] || '', $(id).attributes['aria-valuetext'] || '']) {
			const left = s.replace(/Claude( Counter)?|claude\.ai|API|CSV|JSON/g, '').match(/[A-Za-z]{3,}/g) || [];
			assert.deepEqual(left, [], `${id}: ${s}`);
		}
	}
});

const sends = (extra = {}) => Array.from({ length: 11 }, (_, i) => ({ t: now - (11 - i) * 60000, session: i * 4, weekly: 10 + i, ...extra }));

test('hero: names the week when it runs out first, and the open chat when it is large', async () => {
	const week = await openPopup({ stored: { ccSnapshot: usageSnap(40, 97), ccHistory: sends() } });
	assert.equal(week.$('messages-left').textContent, 'About 3 messages left this week.');
	const history = sends({ contextTokens: 20000 });
	const context = (updatedAt) => ({ planningTokens: 80000, updatedAt });
	const large = await openPopup({ stored: { ccSnapshot: usageSnap(40, 20), ccHistory: history, ccContext: context(now) } });
	assert.equal(large.$('messages-left').textContent, 'About 4 messages left this session.');
	assert.equal(large.$('hero-sub').textContent, 'In your open chat. About 15 in a new one.');
	const old = await openPopup({ stored: { ccSnapshot: usageSnap(40, 20), ccHistory: history, ccContext: context(now - 5 * 3600000) } });
	assert.equal(old.$('hero-sub').textContent, 'At your usual length.');
});

test('hero: one whole sentence, in the word order of each language', async () => {
	const left = async (language, session) => (await openPopup({
		stored: { ccSettings: { language }, ccSnapshot: usageSnap(session, 20), ccHistory: sends() }
	})).$('messages-left').textContent;
	assert.match(await left('en', 40), /^About \d+(–\d+)? messages left this session\.$/);
	assert.match(await left('es', 40), /^Quedan unos \d+(–\d+)? mensajes en esta sesión\.$/);
	assert.match(await left('ja', 40), /^このセッションで送れるのは約\d+(–\d+)?通です。$/);
	assert.equal(await left('en', 100), 'No messages left this session.');
	assert.equal(await left('de', 100), 'Keine Nachrichten in dieser Sitzung übrig.');
});

test('settings: an unusable price is refused by name, and currency saves on its own', async () => {
	const { $, store } = await openPopup({ stored: { ccSettings: { planPrice: 20, planCurrency: 'USD' } } });
	$('plan-price').value = '-5';
	await $('plan-price').fire('change');
	assert.equal(store.ccSettings.planPrice, 20);
	assert.equal($('plan-price').value, '-5'); // left to be corrected
	assert.equal($('plan-price').attributes['aria-invalid'], 'true');
	assert.match($('price-status').textContent, /^Not saved/);
	assert.equal($('live').textContent, $('price-status').textContent);
	$('plan-currency').value = 'EUR';
	await $('plan-currency').fire('change');
	assert.equal(store.ccSettings.planCurrency, 'EUR');
	assert.equal(store.ccSettings.planPrice, 20);
	$('plan-price').value = '';
	await $('plan-price').fire('change');
	assert.equal(store.ccSettings.planPrice, null);
	assert.equal($('plan-price').attributes['aria-invalid'], 'false');
	assert.equal($('price-status').hidden, true);
});

test('popup: a window past its reset shows "Reset due", not the old number', async () => {
	const snap = usageSnap(97, 30);
	snap.usage.five_hour.resets_at = new Date(now - 1000).toISOString();
	const { $ } = await openPopup({ stored: { ccSnapshot: snap, ccHistory: sends() } });
	assert.equal($('session-block').hidden, false);
	assert.equal($('session-pct').textContent, '—');
	assert.match($('session-reset').textContent, /Reset due/);
	assert.match($('weekly-pct').textContent, /70%/);
	assert.ok($('messages-left').hidden && $('estimate-note').hidden && $('empty').hidden);
});

test('popup: a limit getting low, then used up, is announced; both used up names the later reset', async () => {
	const { $, changed } = await openPopup({ stored: { ccSnapshot: usageSnap(40, 20) } });
	const spokenAfter = (session, weekly) => {
		$('live').textContent = '';
		changed({ ccSnapshot: { newValue: usageSnap(session, weekly) } });
		return $('live').textContent;
	};
	assert.equal(spokenAfter(50, 20), '');
	assert.match(spokenAfter(95, 20), /^Session.*: 5% left$/);
	assert.equal(spokenAfter(96, 20), '');
	assert.match(spokenAfter(100, 100), /^Weekly.*: Limit reached$/);
	assert.ok($('weekly-fill').classList.contains('binding') && !$('session-fill').classList.contains('binding'));
});

test('breakdown: by model, chat or project; chat rows open the chat', async () => {
	const id = '11111111-2222-3333-4444-555555555555';
	const history = sends({ model: 'claude-opus-4', project: 'Thesis' }).map((p, i) => ({ ...p, conversationId: i % 2 ? id : 'aaaaaaaa-0000' }));
	const { $ } = await openPopup({ stored: { ccSnapshot: usageSnap(40, 20), ccHistory: history, ccContext: { conversationId: id, updatedAt: now } } });
	const pick = async (by) => {
		$('attribution-by').value = by;
		await $('attribution-by').fire('change');
		return $('attribution').children.map((row) => row.textContent);
	};
	assert.match((await pick('model'))[0], /^opus: 10\.0pt/);
	assert.match((await pick('project'))[0], /^Thesis: /);
	const chats = await pick('conversation');
	assert.ok(chats.some((t) => t.startsWith('Last open chat: ')) && chats.some((t) => t.startsWith('Chat aaaaaaaa: ')));
	assert.ok($('attribution').children.some((row) => row.children[0].href === `https://claude.ai/chat/${id}`));
});

test('clear history is offered while anything it removes is stored', async () => {
	const point = { t: now - 1000, session: 5, weekly: 5 };
	for (const [stored, disabled] of [
		[{}, true],
		[{ ccProfiles: { b: { accountId: 'b', updatedAt: now, history: [] } } }, true],
		[{ ccProfiles: { b: { accountId: 'b', updatedAt: now, history: [point] } } }, false],
		[{ ccProfiles: { b: { accountId: 'b', updatedAt: now, history: [], context: { updatedAt: now, conversationId: 'c' } } } }, false],
		[{ ccForecastLog: [{ t: now - 1000, window: 'session' }] }, false],
		[{ ccContext: { updatedAt: now, conversationId: 'c' } }, false]
	]) {
		const { $ } = await openPopup({ stored });
		assert.equal($('clear-history').disabled, disabled, JSON.stringify(stored));
	}
});

test('settings reset that cannot be saved says so beside its button', async () => {
	const { $, store } = await openPopup({
		stored: { ccSettings: { theme: 'dark' } }, sendMessage: async () => ({ ok: false, error: 'disk' })
	});
	$('settings-undo').hidden = true; // as in popup.html; the shim reads ids only
	await $('reset-settings').fire('click');
	await $('reset-settings').fire('click');
	assert.equal($('reset-settings').followedBy, $('save-status'));
	assert.equal($('save-status').hidden, false);
	assert.match($('save-status').textContent, /^Could not save/);
	assert.equal($('settings-undo').hidden, true);
	assert.equal(store.ccSettings.theme, 'dark');
});

test('popup: signed out is said at once, with a link, even over recent numbers', async () => {
	const at = now - 60000;
	const open = (state) => openPopup({ stored: { ccSnapshot: usageSnap(40, 20, at), ccFetchStatus: { state, at: now } } });
	const out = (await open('signed-out')).$('freshness');
	assert.match(out.textContent, /Not signed in to claude\.ai/);
	assert.equal(out.children[0].href, 'https://claude.ai');
	// One failed fetch over recent numbers stays quiet.
	const blip = (await open('error')).$('freshness');
	assert.match(blip.textContent, /^Updated/);
	assert.equal(blip.children.length, 0);
});

test('in-page: with both limits used up, the one that resets last leads', () => {
	const { ui, pill } = openRow();
	ui.setUsage(usageSnap(100, 100).usage, now);
	assert.ok(ui.weeklyGroup.classList.contains('cc-tightest'));
	assert.ok(!ui.sessionGroup.classList.contains('cc-tightest'));
	ui._showFloating();
	assert.equal(pill.at(-1), 'Weekly · Limit reached');
	const usage = usageSnap(100, 100).usage;
	usage.seven_day.resets_at = new Date(now + 60000).toISOString();
	ui.setUsage(usage, now);
	assert.ok(ui.sessionGroup.classList.contains('cc-tightest'));
});

test('in-page: a collapsed row is never blank once every window has reset', () => {
	const { ui, advance } = openRow();
	ui.applySettings({ compactRow: true });
	ui.setUsage(usageSnap(40, 20).usage, now);
	advance(2 * 3600000); // session over, weekly still live
	ui.tick();
	assert.ok(!ui.sessionGroup.classList.contains('cc-tightest'));
	assert.ok(ui.weeklyGroup.classList.contains('cc-tightest'));
	advance(2 * 86400000);
	ui.tick();
	assert.ok(ui.sessionGroup.classList.contains('cc-tightest'));
	assert.ok(!ui.weeklyGroup.classList.contains('cc-tightest'));
	assert.match(ui.sessionUsageSpan.textContent, /Reset due/);
	assert.ok(isShown(ui.sessionGroup));
});

test('in-page: a collapsed row keeps red notes, and refresh while the numbers need one', () => {
	const css = read('src/styles.css');
	assert.match(css, /\.cc-usageRow--compact \.cc-pace:not\(\.cc-pace--risk\)/);
	// Not while it has the keyboard focus: hiding it would drop that.
	assert.match(css, /\.cc-usageRow--compact:not\(\.cc-usageRow--refreshDue\) \.cc-refresh:not\(:focus-visible\)/);
	const { ui, advance } = openRow();
	const due = () => ui.usageLine.classList.contains('cc-usageRow--refreshDue');
	ui.applySettings({ compactRow: true });
	ui.setUsage(usageSnap(40, 20).usage, now);
	assert.ok(!due());
	advance(3 * 86400000); // every window over
	ui.setUsage(ui.lastUsage, now + 3 * 86400000); // fresh, so only the reset asks
	assert.ok(due());
	const failed = openRow().ui;
	failed.setUsage(usageSnap(40, 20).usage, now);
	failed._setRefreshFailed(true);
	assert.ok(failed.usageLine.classList.contains('cc-usageRow--refreshDue'));
});

test('in-page tooltips: without room below they clear the whole message box', () => {
	const { ui, page } = openRow();
	const { sessionGroup: group, sessionTooltip: tip } = ui;
	const rect = (top, height) => ({ left: 100, top, bottom: top + height, width: 100, height });
	group.getBoundingClientRect = () => rect(740, 20);
	tip.getBoundingClientRect = () => rect(0, 60);
	group.matches = () => true;
	const composer = { getBoundingClientRect: () => rect(600, 170) };
	group.closest = () => ({ closest: () => composer });
	const topAt = (innerHeight) => {
		Object.assign(page, { innerHeight, innerWidth: 1200 });
		group.listeners.blur[0]();
		group.listeners.focus[0]();
		return tip.style.top;
	};
	assert.equal(topAt(900), '768px'); // room below the row
	assert.equal(topAt(800), '532px'); // above the draft, not on it
});

test('in-page tooltips: not for clicks, drags or a return to the tab; typing closes them', () => {
	const { ui, timers, keydown } = openRow();
	const { sessionGroup: group, sessionTooltip: tip } = ui;
	const box = { left: 0, top: 0, bottom: 0, width: 0, height: 0 };
	group.getBoundingClientRect = tip.getBoundingClientRect = () => box;
	let focusVisible = false;
	group.matches = () => focusVisible;
	const on = (type, e = {}) => { for (const fn of group.listeners[type]) fn(e); };
	const visible = () => tip.style.visibility === 'visible';
	timers.length = 0;
	on('pointerenter', { pointerType: 'mouse', buttons: 1 });
	assert.equal(timers.length, 0);
	on('pointerdown', { pointerType: 'mouse' });
	on('focus');
	assert.ok(!visible());
	focusVisible = true;
	on('focus');
	assert.ok(visible());
	keydown({ key: ' ', target: group });
	keydown({ key: 'Control', target: {} });
	assert.ok(visible());
	keydown({ key: 'a', target: {} });
	assert.ok(!visible());
	on('pointerenter', { pointerType: 'mouse', buttons: 0 });
	timers.pop()();
	assert.ok(visible());
});

test('Copy summary: localized, and linked only while the box is ticked', async () => {
	const { $, shared } = await openPopup({ stored: { ccSnapshot: usageSnap(30, 40), ccSettings: { language: 'de' } } });
	const calls = [];
	const original = shared.summaryText;
	shared.summaryText = (...args) => { calls.push(original(...args)); return calls.at(-1); };
	await $('copy-summary').fire('click');
	$('summary-link').checked = true;
	await $('copy-summary').fire('click');
	assert.match(calls[0], /Zusammenfassung/);
	assert.doesNotMatch(calls[0], /https?:/);
	assert.equal(calls[1], `${calls[0]}\nhttps://github.com/pauljones0/claude-counter`);
});

test('backup import: a repeated error is announced again', async () => {
	const { $ } = await openPopup();
	const spoken = [];
	for (let i = 0; i < 2; i++) {
		await $('import-backup').fire('change', file('not json'));
		spoken.push($('live').textContent);
	}
	assert.match(spoken[0], /not a Claude Counter backup/);
	assert.notEqual(spoken[1], spoken[0]);
});

test('backup import: the preview says what this file holds', async () => {
	const base = { kind: 'claude-counter-backup', version: 1 };
	const history = [{ t: now - 2000, session: 1, weekly: 1 }, { t: now - 1000, session: 2, weekly: 2 }];
	const preview = async (data) => {
		const { $ } = await openPopup();
		await $('import-backup').fire('change', file({ ...base, ...data }));
		return $('import-summary').textContent;
	};
	const historyOnly = await preview({ history });
	assert.match(historyOnly, /2 history points\. No settings in this file; yours stay\./);
	assert.doesNotMatch(historyOnly, /replaced|Accounts/);
	const full = await preview({ history, settings: { theme: 'dark' }, profiles: { 'org-a': { usage: usageSnap(1, 1).usage, history, updatedAt: now } } });
	assert.match(full, /Accounts: 1\. Your settings will be replaced\. Anything else is added/);
	assert.match(await preview({ settings: {} }), /replaced\.$/);
});

test('settings undo keeps what was changed elsewhere in the meantime', async () => {
	const { $, store, changed } = await openPopup({ stored: { ccSettings: { theme: 'dark', alertThresholds: [60] } } });
	await $('reset-settings').fire('click');
	await $('reset-settings').fire('click');
	store.ccSettings = { ...store.ccSettings, compactRow: true }; // collapsed on claude.ai
	changed({ ccSettings: { newValue: store.ccSettings } });
	await $('settings-undo').fire('click');
	assert.equal(store.ccSettings.theme, 'dark');
	assert.deepEqual(store.ccSettings.alertThresholds, [60]);
	assert.equal(store.ccSettings.compactRow, true);
});

test('popup: storage that cannot be read is explained, and defaults are not offered for saving', async () => {
	const { $, changed } = await openPopup({ readFails: true });
	assert.match($('empty').textContent, /^Could not read your saved data/);
	assert.equal($('empty').hidden, false);
	assert.equal($('live').textContent, $('empty').textContent);
	assert.equal($('settings-details').hidden, true);
	assert.equal(changed({ ccSnapshot: { newValue: usageSnap(10, 10) } }), 0);
	const html = read('src/popup/popup.html');
	for (const id of ['session-block', 'weekly-block']) assert.match(html, new RegExp(`id="${id}"[^>]* hidden>`));
});

test('hero: a spent limit says wait, never "shorter messages"', async () => {
	const ccHistory = Array.from({ length: 30 }, (_, i) => ({ t: now - (30 - i) * 300000, session: 40 + i * 2, weekly: 10 + i / 5, model: 'claude-sonnet-4-5', orgId: 'org-a' }));
	const at = async (pct) => {
		const { $ } = await openPopup({ stored: { ccSnapshot: usageSnap(pct, 16), ccHistory } });
		return $('hero-sub');
	};
	const spent = await at(100);
	assert.equal(spent.hidden, false);
	assert.equal(spent.textContent, 'Wait for the reset to continue.');
	assert.match((await at(92)).textContent, /^Shorter messages/);
});

test('welcome: Firefox gets its own pin steps, and reloading is its own line', async () => {
	const run = async (runtime) => {
		const pin = new El('p');
		pin.dataset.i18n = 'welcomePinBody';
		const context = vm.createContext({
			navigator: { language: 'en-US' },
			document: { documentElement: {}, getElementById: () => new El(), querySelectorAll: (sel) => (sel === '[data-i18n]' ? [pin] : []),
				querySelector: (sel) => (sel === '[data-i18n="welcomePinBody"]' ? pin : null) },
			chrome: { runtime }
		});
		for (const f of ['core', 'usage', 'i18n', 'i18n-extension']) runSource(`src/shared/${f}.js`, context);
		runSource('src/welcome/welcome.js', context);
		return pin.textContent;
	};
	assert.match(await run({ getBrowserInfo() {} }), /gear .*Pin to Toolbar/);
	assert.doesNotMatch(await run({}), /gear/);
	assert.match(read('src/welcome/welcome.html'), /<p class="reload-note" data-i18n="noUsageReload">/);
});

test('in-page: a failed refresh with no reading yet is shown and spoken', async () => {
	const { ui, timers } = openRow();
	ui.setRefused({ at: now, resetsAtMs: now + 7200000 });
	ui.onUsageRefresh = async () => false;
	await ui._refresh();
	assert.equal(ui.staleSpan.textContent, 'Could not refresh');
	assert.ok(isShown(ui.staleSpan));
	assert.match(ui.liveSpan.textContent, /^Could not refresh\. Limit reached/);
	timers.pop()();
	assert.match(ui.staleSpan.textContent, /^Limit reached/);
});

test('in-page: cautions stay on their line with the full text in the title; urgent notes may wrap', () => {
	const { ui, advance } = openRow();
	const quiet = () => ui.rowEnd.classList.contains('cc-rowEnd--quiet');
	ui.setUsage(usageSnap(40, 20).usage, now);
	advance(30 * 60000);
	ui.tick();
	assert.match(ui.staleSpan.textContent, /^Old numbers/);
	assert.equal(ui.staleSpan.title, ui.staleSpan.textContent);
	assert.ok(quiet());
	ui._setRefreshFailed(true);
	assert.ok(!quiet());
	ui._setRefreshFailed(false);
	ui.setReloadNeeded();
	assert.ok(!quiet());
});

test('in-page: the context bar waits until the chat fills half of it', () => {
	const { ui } = openRow();
	const bar = (totalTokens) => { ui.setConversationMetrics({ totalTokens, contextLimit: 200000 }); return isShown(ui._mini.wrap); };
	assert.equal(bar(60000), false);
	assert.equal(bar(120000), true);
});

test('floating pill: a click that finds nothing says so; a resize re-checks the corner', () => {
	const listeners = new Set(), timers = [];
	class Node extends El { attachShadow() { this.root = new El(); return this.root; }
		getBoundingClientRect() { return { left: 1388, right: 1588, top: 860, bottom: 888, width: 200 }; } }
	let made, panel = false;
	const context = vm.createContext({
		innerWidth: 1600, setInterval: () => 1, clearInterval() {}, setTimeout: (fn) => timers.push(fn), clearTimeout() {},
		addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
		document: { body: { appendChild: (el) => { made = el; } }, contains: () => true, createElement: (tag) => new Node(tag),
			elementsFromPoint: () => [{ closest: () => (panel ? {} : null), getBoundingClientRect: () => ({ left: 0, right: 1600 }) }] }
	});
	runSource('src/content/ui-floating.js', context);
	let found = false;
	const pill = context.ClaudeCounter.floating.createFloatingPill({ onRetry: () => found, failedLabel: () => 'Not found' });
	pill.show('Session 27% left');
	const [text] = made.root.children[1].children;
	text.listeners.click[0]();
	assert.equal(text.textContent, 'Not found');
	pill.show('Session 26% left'); // a routine update does not wipe the answer
	assert.equal(text.textContent, 'Not found');
	timers.pop()();
	assert.equal(text.textContent, 'Session 26% left');
	found = true;
	text.listeners.click[0]();
	assert.equal(text.textContent, 'Session 26% left');
	panel = true;
	for (const fn of listeners) fn();
	assert.equal(made.style.visibility, 'hidden');
	pill.hide();
	assert.equal(listeners.size, 0);
});
