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
const SHARED = ['core', 'usage', 'i18n', 'i18n-extension', 'analytics', 'advanced', 'reliability', 'storage', 'events'];
const now = Date.now();
const clone = (v) => JSON.parse(JSON.stringify(v));
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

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
	removeAttribute(k) { delete this.attributes[k]; }
	toggleAttribute(k, on) { if (k === 'hidden') this.hidden = !!on; }
	after(el) { this.followedBy = el; }
	async fire(type, event = {}) { for (const fn of this.listeners[type] || []) await fn({ target: this, ...event }); }
}

async function openPopup({ stored = {}, permissions, sendMessage } = {}) {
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
			local: { get: async () => clone(store), set: async (w) => { Object.assign(store, clone(w)); } },
			onChanged: { addListener: (fn) => changeListeners.push(fn) }
		}
	};
	const warnings = [];
	const context = vm.createContext({
		console: { ...console, warn: (...args) => warnings.push(args.map(String).join(' ')) },
		setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; }, clearTimeout,
		setInterval: () => 0, requestAnimationFrame: (fn) => frames.push(fn), URL, Blob, Intl, Date, Math, JSON, chrome,
		navigator: { language: 'en-US' },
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
	return { $: (id) => byId.get(id), setting: (k) => inputs.find((i) => i.dataset.setting === k), store, warnings, shared: context.ClaudeCounter.shared,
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
	assert.equal($('reset-alert').textContent, 'Reset alert on');
});

test('refused or throwing permission prompt: alert stays off and says why', async () => {
	for (const request of [async () => false, async () => { throw new Error('user gesture'); }]) {
		const { $, setting, store } = await openPopup({ stored: { ccSnapshot: usageSnap(90, 40) }, permissions: { request } });
		await $('reset-alert').fire('click');
		assert.equal(store.ccSettings, undefined);
		assert.equal($('notify-status').hidden, false);
		assert.equal($('reset-alert').followedBy, $('notify-status'));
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
	$('effort-level').value = 'high';
	await $('effort-level').fire('change');
	assert.equal($('effort-level').value, 'low'); // shows what is in force
	assert.deepEqual(warnings, ['Claude Counter: settings not saved Error: Storage write refused: disk']);
	assert.deepEqual(store, before);
});

test('history import reports bad files and points skipped by an earlier clear', async () => {
	const { $, store } = await openPopup({ stored: { ccHistoryClearedAt: now - 5000 } });
	for (const bad of ['not json', { points: [] }]) {
		await $('import-history').fire('change', file(bad));
		assert.match($('history-status').textContent, /not a Claude Counter history export/);
	}
	await $('import-history').fire('change', file([{ t: now - 9000, session: 1, weekly: 1 }, { t: now - 1000, session: 2, weekly: 2 }]));
	assert.deepEqual(store.ccHistory.map((p) => p.t), [now - 1000]);
	assert.equal($('history-status').textContent, 'History imported. Points from before your last clear were skipped.');
});

test('backup import survives a refused prompt; held permission is not re-asked', async () => {
	const backup = { kind: 'claude-counter-backup', version: 1, settings: { alerts: true, theme: 'dark' }, history: [{ t: now - 1000, session: 2, weekly: 2 }] };
	const refused = await openPopup({ permissions: { request: async () => { throw new Error('user gesture'); } } });
	await refused.$('import-backup').fire('change', file(backup));
	assert.equal(refused.store.ccSettings.alerts, false);
	assert.equal(refused.store.ccSettings.theme, 'dark');
	assert.equal(refused.store.ccHistory.length, 1);
	assert.match(refused.$('details-status').textContent, /^Backup imported.*alerts stay off\.$/);
	const held = await openPopup({ permissions: { contains: async () => true, request: async () => assert.fail('asked again') } });
	await held.$('import-backup').fire('change', file(backup));
	assert.equal(held.store.ccSettings.alerts, true);
});

test('settings: unusable thresholds keep the old ones; dependents follow their parent', async () => {
	const { $, store } = await openPopup({ stored: { ccSettings: { alerts: true, alertThresholds: [60], showBadge: false, peakMode: 'off' } } });
	$('alert-thresholds').value = 'abc';
	await $('alert-thresholds').fire('change');
	assert.deepEqual(store.ccSettings.alertThresholds, [60]);
	assert.equal($('alert-thresholds').value, '60');
	for (const id of ['badge-mode', 'peak-start', 'peak-end', 'peak-multiplier']) assert.equal($(id).disabled, true, id);
	assert.equal($('peak-mode').disabled, false);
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
	assert.deepEqual(calls, ['Claude · Session 27% left · Weekly 59% left', 'Claude · Session 73% used · Weekly 41% used', null]);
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
