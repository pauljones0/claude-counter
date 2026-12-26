import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { makeClock, runSource } from './helpers/vm-app.mjs';

const popupHtml = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
const now = Date.UTC(2026, 0, 15, 12);

class El {
	constructor(tag = 'div') {
		this.tagName = tag.toUpperCase();
		this.children = [];
		this.style = {};
		this.dataset = {};
		this.attributes = {};
		this._classes = new Set();
		this._text = '';
		this.hidden = false;
		this.checked = false;
		this.disabled = false;
		this.value = '';
		this.listeners = {};
		this.classList = {
			add: (...c) => c.forEach((x) => this._classes.add(x)),
			remove: (...c) => c.forEach((x) => this._classes.delete(x)),
			toggle: (c, f) => { if (f === undefined) f = !this._classes.has(c); if (f) this._classes.add(c); else this._classes.delete(c); return f; },
			contains: (c) => this._classes.has(c)
		};
	}
	get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
	set textContent(v) { this._text = String(v); this.children = []; }
	set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
	get className() { return [...this._classes].join(' '); }
	appendChild(c) { this.children.push(c); return c; }
	replaceChildren(...k) { this.children = k; }
	addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
	setAttribute(k, v) { this.attributes[k] = String(v); }
	getAttribute(k) { return this.attributes[k] ?? null; }
	removeAttribute(k) { delete this.attributes[k]; }
	toggleAttribute(k, force) {
		if (force) this.attributes[k] = ''; else delete this.attributes[k];
		if (k === 'hidden') this.hidden = !!force;
	}
	click() {}
}

function runPopup(demo) {
	const clock = makeClock(now);
	const byId = new Map();
	for (const m of popupHtml.matchAll(/id="([^"]+)"/g)) if (!byId.has(m[1])) byId.set(m[1], new El());
	const i18n = [...popupHtml.matchAll(/data-i18n="([^"]+)"/g)].map((m) => { const el = new El(); el.dataset.i18n = m[1]; return el; });
	const settingInputs = [...popupHtml.matchAll(/data-setting="([^"]+)"/g)].map((m) => { const el = new El('input'); el.dataset.setting = m[1]; return el; });
	const document = {
		byId, settingInputs, activeElement: null,
		documentElement: new El('html'),
		getElementById: (id) => byId.get(id) || null,
		createElement: (tag) => new El(tag),
		querySelectorAll: (sel) => (sel === '[data-i18n]' ? i18n : sel === '[data-setting]' ? settingInputs : [])
	};
	const context = vm.createContext({
		console, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: clock.FakeDate,
		URL, Blob, Intl, Math, JSON, navigator: { language: 'en-US' }, document, __CC_DEMO__: demo
	});
	context.window = context;
	context.globalThis = context;
	for (const file of ['core.js', 'usage.js', 'i18n.js', 'i18n-extension.js', 'analytics.js', 'advanced.js', 'reliability.js', 'storage.js', 'transfer.js', 'events.js']) {
		runSource(`src/shared/${file}`, context);
	}
	runSource('src/popup/details-text.js', context);
	runSource('src/popup/popup.js', context);
	return document;
}

const snapshot = {
	usage: {
		five_hour: { utilization: 35, resets_at: new Date(now + 144 * 60000).toISOString(), window_hours: 5 },
		seven_day: { utilization: 22, resets_at: new Date(now + 3 * 86400000).toISOString(), window_hours: 168 }
	},
	state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'org-a'
};
const render = (settings = {}) => runPopup({ snapshot, settings, history: [] }).byId;
const settle = () => new Promise((r) => { setTimeout(r, 0); });
const fire = async (doc, id, value) => {
	const el = doc.byId.get(id);
	if (value !== undefined) el.value = value;
	for (const fn of el.listeners.change || []) await fn({ target: el });
	await settle();
};
const toggle = async (doc, key, checked) => {
	const input = doc.settingInputs.find((i) => i.dataset.setting === key);
	input.checked = checked;
	for (const fn of input.listeners.change || []) await fn({ target: input });
	await settle();
};

test('settings preview: sits at the top of Settings and is decorative', () => {
	const settings = popupHtml.slice(popupHtml.indexOf('<section id="settings">'));
	assert.ok(settings.indexOf('id="settings-preview"') < settings.indexOf('data-setting="showTokens"'));
	assert.match(popupHtml, /<figure id="settings-preview"[^>]*aria-hidden="true"/);
	assert.match(popupHtml, /data-i18n="settingsPreview"/);
});

test('settings preview: default shows header counter and usage row with % left', () => {
	const el = render();
	assert.equal(el.get('preview-header').hidden, false);
	assert.equal(el.get('preview-length').hidden, false);
	assert.equal(el.get('preview-cache').hidden, false);
	assert.equal(el.get('preview-row').hidden, false);
	assert.match(el.get('preview-session').textContent, /^Session 65% left · Resets in /);
	assert.equal(el.get('preview-weekly').textContent, 'Weekly 78% left');
	assert.equal(el.get('preview-session-fill').style.width, '65%');
	assert.equal(el.get('preview-weekly-fill').style.width, '78%');
	assert.equal(el.get('preview-pace').hidden, false);
	assert.equal(el.get('preview-empty').hidden, true);
	assert.equal(el.get('preview-stage').dataset.theme, undefined);
});

test('settings preview: token counter and cache timer toggles hide their header parts', async () => {
	const doc = runPopup({ snapshot, settings: {}, history: [] });
	await toggle(doc, 'showTokens', false);
	assert.equal(doc.byId.get('preview-length').hidden, true);
	assert.equal(doc.byId.get('preview-cache').hidden, false);
	assert.equal(doc.byId.get('preview-header').hidden, false);
	await toggle(doc, 'showCacheTimer', false);
	assert.equal(doc.byId.get('preview-header').hidden, false); // export button remains
	await toggle(doc, 'showExport', false);
	assert.equal(doc.byId.get('preview-export').hidden, true);
	assert.equal(doc.byId.get('preview-header').hidden, true);
	await toggle(doc, 'showTokens', true);
	assert.equal(doc.byId.get('preview-length').hidden, false);
	assert.equal(doc.byId.get('preview-header').hidden, false);
});

test('settings preview: usage bars toggle hides the row under the message box', async () => {
	const doc = runPopup({ snapshot, settings: {}, history: [] });
	await toggle(doc, 'showUsageBars', false);
	assert.equal(doc.byId.get('preview-row').hidden, true);
	await toggle(doc, 'showUsageBars', true);
	assert.equal(doc.byId.get('preview-row').hidden, false);
});

test('settings preview: messages left and pace toggle hides the pace warning', async () => {
	const doc = runPopup({ snapshot, settings: {}, history: [] });
	assert.match(doc.byId.get('preview-pace').textContent, /May run out in ~/);
	await toggle(doc, 'showPace', false);
	assert.equal(doc.byId.get('preview-pace').hidden, true);
	await toggle(doc, 'showPace', true);
	assert.equal(doc.byId.get('preview-pace').hidden, false);
});

test('settings preview: percentages lead with % used flips labels and bar fills', async () => {
	const doc = runPopup({ snapshot, settings: {}, history: [] });
	await fire(doc, 'usage-display', 'used');
	assert.match(doc.byId.get('preview-session').textContent, /^Session 35% used · Resets in /);
	assert.equal(doc.byId.get('preview-weekly').textContent, 'Weekly 22% used');
	assert.equal(doc.byId.get('preview-session-fill').style.width, '35%');
	assert.equal(doc.byId.get('preview-weekly-fill').style.width, '22%');
	await fire(doc, 'usage-display', 'remaining');
	assert.equal(doc.byId.get('preview-weekly').textContent, 'Weekly 78% left');
});

test('settings preview: popup theme sets the preview stage theme', async () => {
	const doc = runPopup({ snapshot, settings: {}, history: [] });
	await fire(doc, 'theme-mode', 'dark');
	assert.equal(doc.byId.get('preview-stage').dataset.theme, 'dark');
	await fire(doc, 'theme-mode', 'light');
	assert.equal(doc.byId.get('preview-stage').dataset.theme, 'light');
	await fire(doc, 'theme-mode', 'auto');
	assert.equal(doc.byId.get('preview-stage').dataset.theme, undefined);
});

test('settings preview: everything off says nothing is shown', () => {
	const el = render({ showTokens: false, showCacheTimer: false, showExport: false, showUsageBars: false });
	assert.equal(el.get('preview-empty').hidden, false);
	assert.match(el.get('preview-empty').textContent, /Nothing from Claude Counter/);
});

test('settings preview: without a reading it uses sample numbers', () => {
	const el = runPopup({ snapshot: null, settings: {}, history: [] }).byId;
	assert.equal(el.get('preview-weekly').textContent, 'Weekly 78% left');
});

const withUsage = (usage, settings = {}) => runPopup({ snapshot: { ...snapshot, usage }, settings, history: [] }).byId;
const { five_hour, seven_day } = snapshot.usage;

test('settings preview: a tighter model cap gets the third bar, as on the page', () => {
	const cap = (pct) => ({ five_hour, seven_day, buckets: [{ key: 'opus', label: 'Opus', pct, resets_at: seven_day.resets_at, window_hours: 168 }] });
	const el = withUsage(cap(88));
	assert.equal(el.get('preview-cap-group').hidden, false);
	assert.match(el.get('preview-cap').textContent, /^Opus weekly 12% left · Resets /);
	assert.equal(el.get('preview-cap').className, 'preview-binding');
	assert.equal(el.get('preview-session').textContent, 'Session 65% left');
	assert.equal(el.get('preview-pace').className, 'risk');
	assert.equal(withUsage(cap(40)).get('preview-cap-group').hidden, true);
});

test('settings preview: missing, ended, low and used-up windows match the page', () => {
	let el = withUsage({ five_hour, seven_day: null });
	assert.equal(el.get('preview-weekly-group').hidden, true);
	assert.equal(el.get('preview-pace').className, 'watch');
	el = withUsage({ five_hour: { ...five_hour, resets_at: new Date(now - 60000).toISOString() }, seven_day });
	assert.equal(el.get('preview-session').textContent, 'Session · Reset due · refresh');
	assert.equal(el.get('preview-session-bar').hidden, true);
	el = withUsage({ five_hour: { ...five_hour, utilization: 95 }, seven_day });
	assert.equal(el.get('preview-session').className, 'preview-binding preview-low');
	el = withUsage({ five_hour: { ...five_hour, utilization: 100 }, seven_day });
	assert.match(el.get('preview-session').textContent, /^Session · Limit reached · Resets in /);
	assert.equal(el.get('preview-pace').hidden, true);
});

test('settings preview: a row collapsed on claude.ai is collapsed here too', () => {
	const el = render({ compactRow: true });
	assert.equal(el.get('preview-session-group').hidden, false);
	for (const id of ['session-bar', 'weekly-group', 'pace', 'refresh']) assert.equal(el.get(`preview-${id}`).hidden, true, id);
	// Same choice of limit as the page: last to reset, or an ended one.
	const compact = (five_hour, seven_day) => runPopup({ settings: { compactRow: true },
		snapshot: { ...snapshot, usage: { five_hour, seven_day } } }).byId;
	const at = (utilization, hours) => ({ utilization, resets_at: new Date(now + hours * 3600000).toISOString() });
	const full = compact(at(100, 1), at(100, 48));
	assert.equal(full.get('preview-session-group').hidden, true);
	assert.match(full.get('preview-weekly').textContent, /^Weekly · Limit reached/);
	const ended = compact(at(40, -2), at(20, -1));
	assert.equal(ended.get('preview-session-group').hidden, false);
	assert.match(ended.get('preview-session').textContent, /Reset due/);
	assert.equal(ended.get('preview-weekly-group').hidden, true);
	assert.equal(ended.get('preview-refresh').hidden, false); // "Reset due · refresh"
	const risk = compact(at(85, 1), at(20, 48));
	assert.equal(risk.get('preview-pace').hidden, false); // a red note outlives collapsing
	assert.equal(risk.get('preview-refresh').hidden, true);
});

test('settings preview: its colours are the ones the page uses', () => {
	const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
	const all = (css, prefix, name) => [...css.matchAll(new RegExp(`--${prefix}-${name}: (#\\w+)`, 'g'))].map((m) => m[1]);
	for (const name of ['ink', 'track', 'accent', 'risk', 'watch']) {
		assert.deepEqual([...new Set(all(read('popup/popup.css'), 'pv', name))], all(read('styles.css'), 'cc', name), name);
	}
});

test('in-page row: the note and the buttons share one wrapping unit', () => {
	const ui = readFileSync(new URL('../src/content/ui.js', import.meta.url), 'utf8');
	assert.match(ui, /\[this\.bucketSpan, this\.paceSpan, this\.preSendSpan, this\.staleSpan, this\.rowActions\]/);
});
