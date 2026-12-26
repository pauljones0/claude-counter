import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import './helpers/fixed-clock.mjs';
import { runSource } from './helpers/vm-app.mjs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const popupHtml = read('src/popup/popup.html');
const welcomeHtml = read('src/welcome/welcome.html');
const popupCss = read('src/popup/popup.css');
const contentCss = read('src/styles.css');
const LOCALES = ['en', 'de', 'fr', 'es', 'pt', 'ja'];
const SHARED = ['core', 'usage', 'i18n', 'i18n-extension', 'analytics', 'advanced', 'reliability', 'storage', 'transfer', 'events'];

const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const lum = (hex) => channels(hex).map((c) => c / 255)
	.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
	.reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => {
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};
/** Colour `top` at `alpha` over `under`. */
const mix = (top, under, alpha) => `#${channels(top).map((c, i) =>
	Math.round(c * alpha + channels(under)[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;

class El {
	constructor(tag) {
		Object.assign(this, { tagName: tag, children: [], attributes: {}, listeners: {}, dataset: {}, tabIndex: tag === 'button' ? 0 : -1, className: '', id: '', title: '', _text: '' });
		this.style = { setProperty() {} };
		const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
		const write = (s) => { this.className = [...s].join(' '); };
		this.classList = {
			add: (c) => write(names().add(c)),
			remove: (c) => { const s = names(); s.delete(c); write(s); },
			contains: (c) => names().has(c),
			toggle: (c, on = !names().has(c)) => (on ? this.classList.add(c) : this.classList.remove(c))
		};
	}
	get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
	set textContent(v) { this._text = String(v); this.children = []; }
	appendChild(c) { this.children.push(c); return c; }
	replaceChildren(...c) { this._text = ''; this.children = c; }
	setAttribute(k, v) { this.attributes[k] = String(v); }
	getAttribute(k) { return this.attributes[k] ?? null; }
	hasAttribute(k) { return k in this.attributes; }
	addEventListener(t, fn) { (this.listeners[t] ??= []).push(fn); }
	getBoundingClientRect() { return { left: 0, top: 50, bottom: 60, width: 10, height: 10 }; }
	all() { return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))]; }
}

function makeUi(language, opts = {}) {
	const document = {
		documentElement: new El('html'), body: new El('body'),
		createElement: (t) => new El(t), createElementNS: (ns, t) => new El(t),
		createTextNode: (t) => ({ textContent: String(t) }),
		contains: () => true
	};
	const ctx = vm.createContext({ console, setTimeout, clearTimeout, Date, document, navigator: { language }, innerWidth: 800 });
	ctx.window = ctx;
	for (const f of SHARED) runSource(`src/shared/${f}.js`, ctx);
	runSource('src/content/constants.js', ctx);
	runSource('src/content/ui.js', ctx);
	const ui = new ctx.ClaudeCounter.ui.CounterUI(opts);
	ui.initialize();
	return { ui, body: document.body, shared: ctx.ClaudeCounter.shared, CC: ctx.ClaudeCounter, ctx };
}
const usageAt = (session, weekly) => ({
	five_hour: { utilization: session, resets_at: new Date(Date.now() + 3600000).toISOString(), window_hours: 5 },
	seven_day: { utilization: weekly, resets_at: new Date(Date.now() + 3 * 86400000).toISOString(), window_hours: 168 }
});

test('i18n: same keys and placeholders in every locale, no empty strings', () => {
	const { STRINGS } = makeUi('en').shared;
	const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
	const keys = Object.keys(STRINGS.en).sort();
	for (const loc of LOCALES) {
		assert.deepEqual(Object.keys(STRINGS[loc]).sort(), keys, `${loc} keys`);
		for (const k of keys) {
			assert.ok(STRINGS[loc][k].trim(), `${loc}.${k} empty`);
			assert.equal(holes(STRINGS[loc][k]), holes(STRINGS.en[k]), `${loc}.${k} placeholders`);
		}
	}
	const manifestKeys = Object.keys(JSON.parse(read('_locales/en/messages.json')));
	for (const loc of LOCALES) {
		assert.deepEqual(Object.keys(JSON.parse(read(`_locales/${loc}/messages.json`))), manifestKeys, loc);
	}
});

test('i18n: every key used by markup and UI code exists', () => {
	const { STRINGS } = makeUi('en').shared;
	for (const html of [popupHtml, welcomeHtml]) {
		for (const m of html.matchAll(/data-i18n(?:-\w+)?="([^"]+)"/g)) assert.ok(STRINGS.en[m[1]], m[1]);
	}
	for (const file of ['src/popup/popup.js', 'src/popup/details-text.js', 'src/content/ui.js', 'src/welcome/welcome.js',
		'src/background.js', 'src/shared/events.js', 'src/shared/usage.js']) {
		for (const m of read(file).matchAll(/\b(?:tr|_t|t|tf|tn)\('(\w+)'/g)) assert.ok(STRINGS.en[m[1]], `${file}: ${m[1]}`);
	}
});

test('markup: the English written in the page is the dictionary text', () => {
	const { STRINGS } = makeUi('en').shared;
	for (const html of [popupHtml, welcomeHtml]) {
		for (const m of html.matchAll(/<\w+[^>]*\sdata-i18n="([^"]+)"[^>]*>([^<]*)/g)) {
			assert.equal(m[2].replaceAll('&amp;', '&').trim(), STRINGS.en[m[1]], m[1]);
		}
	}
});

test('i18n: counted strings follow each language, limit names fit their sentence', () => {
	const { shared } = makeUi('en');
	const runs = (locale, n) => shared.tn('routinesLine', locale, n, { count: n });
	assert.equal(runs('en', 1), 'Routines: 1 run');
	assert.equal(runs('en', 2), 'Routines: 2 runs');
	assert.equal(runs('de', 1), 'Routinen: 1 Lauf');
	assert.equal(runs('fr', 0), 'Routines : 0 exécution'); // French counts zero as singular
	assert.equal(runs('en', 0), 'Routines: 0 runs');
	assert.equal(runs('ja', 1), 'ルーティン：1 回');
	for (const locale of ['de', 'fr', 'es', 'pt']) {
		for (const key of ['notifyTitle', 'notifyBody', 'resetNotifyTitle', 'switchModel']) {
			assert.match(shared.t(key, locale), /\(\{window\}\)/, `${locale}.${key}`);
		}
	}
	assert.doesNotMatch(shared.t('weekly', 'de') + shared.t('weekly', 'fr'), /7d/);
});

test('markup: each language is named in its own language', () => {
	const options = [...popupHtml.matchAll(/<option value="(\w\w)"([^>]*)>/g)];
	assert.deepEqual(options.map((m) => m[1]).sort(), [...LOCALES].sort());
	for (const [, code, attrs] of options) assert.match(attrs, new RegExp(`lang="${code}"`));
});

test('markup: labels are translatable and every control is keyboard reachable', () => {
	for (const html of [popupHtml, welcomeHtml]) {
		// The progressbars and the example figure are labelled from JS.
		for (const m of html.matchAll(/<(\w+)[^>]*\saria-label="[^"]*"[^>]*>/g)) {
			if (/role="progressbar"|class="preview"/.test(m[0])) continue;
			assert.match(m[0], /data-i18n-aria=/, m[0]);
		}
		for (const m of html.matchAll(/<[^>]*\s(title|placeholder)="([^"]*)"[^>]*>/g)) {
			if (/\d/.test(m[2]) && !/[a-z]/i.test(m[2])) continue; // "80, 95"
			assert.match(m[0], new RegExp(`data-i18n-${m[1]}=`), m[0]);
		}
	}
	const files = [...popupHtml.matchAll(/<input[^>]*type="file"[^>]*>/g)].map((m) => m[0]);
	assert.equal(files.length, 2);
	for (const f of files) assert.doesNotMatch(f, /\shidden/); // hidden removes it from the tab order
	assert.match(popupCss, /\.import-label:focus-within \{ outline:/);
	// Timed re-renders must not sit in a live region.
	assert.doesNotMatch(popupHtml, /aria-live/);
	assert.equal((popupHtml.match(/role="status"/g) || []).length, 1);
	assert.doesNotMatch(popupHtml, /<h3/); // h1 > h2 only, no skipped level
});

test('css: reduced motion, focus rings, field borders at 3:1', () => {
	for (const css of [popupCss, contentCss]) {
		assert.match(css, /prefers-reduced-motion: reduce/);
		assert.match(css, /:focus-visible/);
		assert.match(css, /forced-colors: active/);
	}
	const control = popupCss.match(/--control: (#\w{6})/)[1];
	for (const m of popupCss.matchAll(/--(?:bg|surface): (#\w{6})/g)) {
		assert.ok(contrast(control, m[1]) >= 3, `--control on ${m[1]}`);
	}
});

test('css: every bar fill is at least 3:1 on its track, in each theme', () => {
	const themes = (css, prefix) => [...css.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1])
		.filter((block) => block.includes(`--${prefix}track:`))
		.map((block) => (name) => block.match(new RegExp(`--${prefix}${name}: (#\\w{6})`))[1]);
	const check = (css, prefix, count, solid, ink) => {
		const blocks = themes(css, prefix);
		assert.equal(blocks.length, count);
		for (const token of blocks) {
			const track = token('track');
			for (const name of solid) assert.ok(contrast(token(name), track) >= 3, `--${name} ${token(name)} on ${track}`);
			assert.ok(contrast(mix(token(ink), track, 0.72), track) >= 3, `--${ink} at .72 on ${track}`);
		}
	};
	check(popupCss, '', 3, ['accent-text', 'status-risk'], 'fg');
	check(read('src/welcome/welcome.css'), '', 3, ['accent-text'], 'fg');
	check(contentCss, 'cc-', 2, ['accent', 'risk'], 'ink');
});

test('in-page UI: progressbars, tooltips and refresh are exposed to assistive tech', async () => {
	let refreshed = 0;
	const { ui, body } = makeUi('en-US', { onUsageRefresh: async () => { refreshed++; } });
	ui.setUsage(usageAt(73, 41), Date.now());
	assert.equal(ui.sessionBar.getAttribute('role'), 'progressbar');
	assert.equal(ui.sessionBar.getAttribute('aria-label'), 'Session');
	assert.equal(ui.sessionBar.getAttribute('aria-valuenow'), '27');
	assert.equal(ui.sessionBar.getAttribute('aria-valuetext'), '27% left');
	const tipIds = body.children.filter((c) => c.getAttribute('role') === 'tooltip').map((c) => c.id);
	assert.equal(new Set(tipIds).size, 5);
	assert.ok(tipIds.includes(ui.sessionGroup.getAttribute('aria-describedby')));
	// The row used to swallow Enter/Space meant for the buttons in it.
	assert.equal(ui.usageLine.listeners.keydown, undefined);
	assert.equal(ui.usageLine.tabIndex, -1);
	ui.sessionGroup.listeners.focus[0]();
	assert.equal(ui.sessionTooltip.style.visibility, 'visible');
	ui.sessionGroup.listeners.keydown[0]({ key: 'Escape' });
	assert.equal(ui.sessionTooltip.style.visibility, 'hidden');
	ui.refreshButton.listeners.click[0]({ stopPropagation() {} });
	assert.equal(ui.liveSpan.textContent, 'Refreshing…');
	assert.equal(ui.refreshButton.getAttribute('aria-disabled'), 'true');
	assert.ok(!ui.refreshButton.disabled); // disabling would drop focus
	await new Promise((r) => { setTimeout(r, 0); });
	assert.equal(refreshed, 1);
	assert.equal(ui.refreshButton.getAttribute('aria-disabled'), 'false');
	assert.equal(ui.liveSpan.textContent, 'Session 27% left, Weekly 59% left');
});

test('in-page UI: at the limit, the bar value still follows the chosen display', () => {
	const { ui } = makeUi('en-US');
	const value = () => [ui.sessionBar.getAttribute('aria-valuenow'), ui.sessionBar.getAttribute('aria-valuetext'), ui.sessionBarFill.style.width];
	ui.setUsage(usageAt(100, 41), Date.now());
	assert.deepEqual(value(), ['0', '0% left', '0%']);
	// The visible words stay "Limit reached"; the value must not.
	ui.applySettings({ usageDisplay: 'used' });
	assert.deepEqual(value(), ['100', '100% used', '100%']);
});

test('in-page UI: every keyboard stop in the row and header has a name', () => {
	const { ui } = makeUi('en-US');
	ui.setConversationMetrics({ totalTokens: 50000, contextLimit: 200000, cachedUntil: Date.now() + 60000 });
	ui.setUsage({ ...usageAt(5, 4), buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 60, window_hours: 168 }] }, Date.now());
	const all = [...ui.headerContainer.all(), ...ui.headerDisplay.all(), ...ui.usageLine.all()];
	const name = (el) => el.getAttribute('aria-label')
		|| all.find((x) => x.id && x.id === el.getAttribute('aria-labelledby'))?.textContent;
	const stops = new Set(all.filter((el) => el.tabIndex === 0));
	assert.ok(stops.size >= 7);
	for (const el of stops) assert.ok(name(el), el.className || el.tagName);
	assert.equal(name(ui.bucketGroup), 'Opus weekly');
	assert.equal(name(ui.lengthGroup), '~50,000 tokens');
	assert.match(name(ui.cachedDisplay), /^cached for 1m/);
});

test('in-page UI: the same message twice is still a change to a screen reader', () => {
	const { ui } = makeUi('en-US');
	const heard = [1, 2, 3].map(() => { ui._announce('Export failed.'); return ui.liveSpan.textContent; });
	assert.deepEqual(heard.map((x) => x.trim()), Array(3).fill('Export failed.'));
	assert.ok(heard[0] !== heard[1] && heard[1] !== heard[2]);
});

test('in-page UI: low limit is announced once, not on every update', () => {
	const { ui } = makeUi('en-US');
	ui.setUsage(usageAt(80, 41), Date.now());
	assert.equal(ui.liveSpan.textContent, '');
	ui.setUsage(usageAt(92, 41), Date.now());
	assert.equal(ui.liveSpan.textContent, 'Session: 8% left');
	ui.liveSpan.textContent = '';
	ui.setUsage(usageAt(93, 41), Date.now());
	assert.equal(ui.liveSpan.textContent, '');
	ui.setUsage(usageAt(100, 41), Date.now());
	assert.equal(ui.liveSpan.textContent, 'Session: Limit reached');
});

test('in-page UI: no English left in Japanese; language switch relabels', () => {
	const { ui, body } = makeUi('ja-JP');
	const metrics = {
		totalTokens: 50000, contextLimit: 200000, cachedUntil: Date.now() + 60000,
		calibrated: { tier: 'calibrated', estimate: 50000, low: 45000, high: 55000 },
		composition: { pct: 25, parts: [{ key: 'history', pctOfUsed: 80 }, { key: 'tools', pctOfUsed: 20 }] },
		turnsToFull: { turnsP50: 20, turnsP90: 10 }, compaction: { compacted: true }, cache: { penaltyUsd: 0.2 }
	};
	ui.setConversationMetrics(metrics);
	ui.setUsage({ ...usageAt(85, 41), credits: { pct: 90 }, routines: { pct: 90 } }, Date.now() - 6 * 3600000);
	ui.setPreSend({ session: { window: 'session', pct: 20, fits: false }, weekly: null, label: 'this message' });
	const english = (s) => (s.replace(/Claude( Counter)?|Markdown|MD\b|claude\.ai/g, '').match(/[A-Za-z]{3,}/g) || []);
	for (const el of [...ui.usageLine.all(), ...ui.headerContainer.all(), ...body.all()]) {
		for (const s of [el.textContent, el.title, el.attributes['aria-label'] || '', el.attributes['aria-valuetext'] || '']) {
			assert.deepEqual(english(s), [], s);
		}
	}
	assert.equal(ui.usageLine.getAttribute('lang'), 'ja');
	ui.applySettings({ language: 'de' });
	assert.equal(ui.usageLine.getAttribute('lang'), 'de');
	assert.equal(ui.refreshButton.title, 'Nutzung aktualisieren');
	assert.match(ui.lengthDisplay.textContent, /45\.000–55\.000 Tokens/);
	assert.match(ui.cachedDisplay.textContent, /gecacht/);
});

test('in-page UI: under 10% and at the limit, label and bar say so without the pace note', () => {
	const { ui } = makeUi('en-US');
	ui.applySettings({ showPace: false });
	const low = () => [ui.sessionUsageSpan.classList.contains('cc-lowText'), ui.sessionBar.classList.contains('cc-bar--low')];
	ui.setUsage(usageAt(73, 41), Date.now());
	assert.deepEqual(low(), [false, false]);
	ui.setUsage(usageAt(94, 41), Date.now());
	assert.deepEqual(low(), [true, true]);
	assert.match(ui.sessionUsageSpan.textContent, /^Session 6% left · Resets in/);
	ui.setUsage(usageAt(100, 41), Date.now());
	assert.deepEqual(low(), [true, true]);
	assert.match(ui.sessionUsageSpan.textContent, /^Session · Limit reached · Resets in/);
	assert.equal(ui.sessionBar.getAttribute('aria-valuetext'), '0% left');
});

test('in-page UI: one note at a time, most urgent first; low model caps add no bar', () => {
	const { ui } = makeUi('en-US');
	const shown = () => ['staleSpan', 'preSendSpan', 'paceSpan', 'bucketSpan'].filter((k) =>
		!ui[k].classList.contains('cc-hidden') && !ui[k].classList.contains('cc-outranked'));
	const burning = { ...usageAt(85, 41), credits: { pct: 90 } };
	burning.five_hour.resets_at = new Date(Date.now() + 3 * 3600000).toISOString();
	ui.setUsage(burning, Date.now());
	assert.deepEqual(shown(), ['paceSpan']);
	const draft = (fits) => ({ draftTokens: 900, session: { window: 'session', pct: 20, fits }, label: 'x' });
	ui.setPreSend(draft(true));
	assert.deepEqual(shown(), ['paceSpan']);
	ui.setPreSend(draft(false));
	assert.deepEqual(shown(), ['preSendSpan']);
	ui.setReloadNeeded();
	assert.deepEqual(shown(), ['staleSpan']);
	const cap = (pct) => ({ ...usageAt(5, 4), buckets: [{ key: 'seven_day_opus', label: 'Opus', pct, window_hours: 168 }] });
	ui.setUsage(cap(12), Date.now());
	assert.ok(ui.bucketGroup.classList.contains('cc-hidden'));
	ui.setUsage(cap(60), Date.now());
	assert.ok(!ui.bucketGroup.classList.contains('cc-hidden'));
});

test('in-page UI: the row collapses in place, reports it, and only its buttons act on click', () => {
	const { ui } = makeUi('en-US');
	const saved = [];
	ui.onCompactChange = (on) => saved.push(on);
	ui.setUsage(usageAt(73, 41), Date.now());
	assert.equal(ui.usageLine.listeners.click, undefined);
	const { compactButton } = ui;
	assert.equal(compactButton.getAttribute('aria-expanded'), 'true');
	compactButton.listeners.click[0]();
	assert.ok(ui.usageLine.classList.contains('cc-usageRow--compact'));
	assert.equal(compactButton.getAttribute('aria-expanded'), 'false');
	assert.equal(compactButton.title, 'Show all limits');
	assert.ok(ui.sessionGroup.classList.contains('cc-tightest') && !ui.weeklyGroup.classList.contains('cc-tightest'));
	compactButton.listeners.click[0]();
	assert.deepEqual(saved, [true, false]);
	ui.applySettings({ compactRow: true }); // another tab, or a reload
	assert.ok(ui.usageLine.classList.contains('cc-usageRow--compact'));
});

test('in-page UI: the usage row never leaves the composer or lands beside page regions', () => {
	const { CC, ctx } = makeUi('en-US');
	ctx.getComputedStyle = (el) => el.css || {};
	const node = (parent, props = {}) => ({
		parentElement: parent, css: {}, buttons: 0, region: false, wrapsRegion: false, isComposer: false,
		matches() { return this.region; },
		querySelector() { return this.wrapsRegion ? {} : null; },
		querySelectorAll() { return { length: this.buttons }; },
		closest() { let c = this; while (c && !c.isComposer) c = c.parentElement; return c || null; },
		...props
	});
	const row = { css: { display: 'flex', flexDirection: 'row' }, buttons: 3 };
	const page = node(null, { ...row, wrapsRegion: true });
	const main = node(page, { ...row, region: true });
	const outer = node(main, row);
	const composer = node(outer, { isComposer: true });
	const toolbar = node(composer, row);
	assert.equal(CC.ui.findComposerRow(node(node(toolbar))), toolbar);
	// No toolbar inside: stay at the composer, not the outer flex row.
	assert.equal(CC.ui.findComposerRow(node(composer)), composer);
	assert.equal(CC.ui.findComposerRow(composer), composer);
	// No composer known and only page regions around: no safe spot.
	assert.equal(CC.ui.findComposerRow(node(main)), null);
});

test('in-page row: the clock time stays in the tooltip, in every language', () => {
	for (const locale of LOCALES) {
		const { ui, shared } = makeUi(locale);
		ui.setUsage(usageAt(73, 41), Date.now());
		assert.doesNotMatch(ui.sessionUsageSpan.textContent, /[()（）]/, locale);
		assert.match(ui.sessionTooltip.textContent, /[(（].*\d.*[)）]/, locale);
		for (const hours of [1, 20, 74]) {
			const label = shared.resetLabel(Date.now() + hours * 3600000, Date.now(), locale);
			const short = shared.withoutClock(label);
			assert.ok(short && label.startsWith(short) && short !== label, `${locale}: ${label}`);
		}
		const due = shared.resetLabel(Date.now() - 1, Date.now(), locale);
		assert.equal(shared.withoutClock(due), due);
	}
});

test('in-page row: old numbers are a caution, a refused message is red', () => {
	const { ui } = makeUi('en-US');
	const red = () => ui.staleSpan.classList.contains('cc-pace--risk');
	ui.setUsage(usageAt(55, 41), Date.now() - 5 * 3600000);
	assert.match(ui.staleSpan.textContent, /^Old numbers/);
	assert.equal(red(), false);
	ui.setRefused({ at: Date.now(), resetsAtMs: Date.now() + 3600000 });
	assert.match(ui.staleSpan.textContent, /^Limit reached/);
	assert.equal(red(), true);
	ui.setRefused(null);
	assert.equal(red(), false);
});

test('css: narrow-row bars win the cascade, risk outranks caution, print is clean', () => {
	const at = (s) => { const i = contentCss.indexOf(s); assert.ok(i >= 0, s); return i; };
	assert.ok(at('@container (max-width: 420px)') > at('.cc-bar--usage { width: 64px'));
	assert.ok(at('.cc-pace--risk { color') > at('.cc-stale, .cc-pace--watch { color'));
	assert.match(contentCss, /@media print \{\s*\.cc-header, \.cc-usageRow, \.cc-tooltip \{ display: none/);
});
