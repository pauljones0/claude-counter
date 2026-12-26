import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { makeClock, runSource } from './helpers/vm-app.mjs';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
const popupHtml = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
const popupJs = readFileSync(new URL('../src/popup/popup.js', import.meta.url), 'utf8');

/** Minimal DOM shim: just enough surface for popup.js render paths. */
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
		this.title = '';
		this.listeners = {};
		this.classList = {
			add: (...c) => c.forEach((x) => this._classes.add(x)),
			remove: (...c) => c.forEach((x) => this._classes.delete(x)),
			toggle: (c, force) => {
				if (force === undefined) force = !this._classes.has(c);
				if (force) this._classes.add(c); else this._classes.delete(c);
				return force;
			},
			contains: (c) => this._classes.has(c)
		};
	}
	// Real-DOM semantics: reading aggregates children, writing replaces them.
	get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
	set textContent(v) { this._text = String(v); this.children = []; }
	set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
	get className() { return [...this._classes].join(' '); }
	appendChild(child) { this.children.push(child); return child; }
	replaceChildren(...kids) { this.children = kids; }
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

const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img', 'path']);
/** The real popup.html as a tree of El: nesting, starting text and
 * attributes included. Tags that are not properly nested fail here. */
function parsePopup() {
	const top = new El('#document');
	const open = [top];
	for (const [, close, tag, attrs, text] of popupHtml.matchAll(
		/<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-z][\w-]*)((?:"[^"]*"|[^">])*)>|([^<]+)/gi)) {
		const parent = open.at(-1);
		if (text !== undefined) {
			parent.appendChild(new El('#text')).textContent = text;
		} else if (close) {
			assert.equal(tag.toUpperCase(), open.pop().tagName, `popup.html: misplaced </${tag}>`);
		} else if (tag) {
			const el = parent.appendChild(new El(tag));
			for (const [, name, value = ''] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
				el.setAttribute(name, value);
				if (name === 'class') el.className = value;
				else if (['hidden', 'checked', 'disabled'].includes(name)) el[name] = true;
				else if (name === 'value' || name === 'title') el[name] = value;
				else if (name.startsWith('data-')) el.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = value;
			}
			if (!VOID.has(tag) && !attrs.endsWith('/')) open.push(el);
		}
	}
	assert.deepEqual(open, [top], 'popup.html: unclosed tag');
	return top;
}
const descendants = (el) => el.children.flatMap((child) => [child, ...descendants(child)]);

function makeDocument() {
	const top = parsePopup();
	const all = descendants(top);
	const withId = all.filter((el) => el.attributes.id);
	const byId = new Map(withId.map((el) => [el.attributes.id, el]));
	assert.equal(byId.size, withId.length, 'popup.html: duplicate id');
	return {
		byId, top,
		settingInputs: all.filter((el) => el.dataset.setting),
		activeElement: null,
		getElementById: (id) => byId.get(id) || null,
		createElement: (tag) => new El(tag),
		querySelectorAll: (sel) => {
			const [, attr, cls] = sel.match(/^(?:\[([\w-]+)\]|\.([\w-]+))$/) || assert.fail(`the DOM shim cannot match ${sel}`);
			return all.filter((el) => (attr ? attr in el.attributes : el.classList.contains(cls)));
		}
	};
}

const now = Date.UTC(2026, 0, 15, 12);

/** Render the popup at a fixed instant; its timers run only via clock.advance(). */
function runPopup(demo, clock = makeClock(now)) {
	const document = makeDocument();
	const context = vm.createContext({
		console, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: clock.FakeDate,
		URL, Blob, Intl, Math, JSON,
		navigator: { language: 'en-US' },
		document,
		__CC_DEMO__: demo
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

const jumps = [2, 3, 4, 6, 3, 5, 2, 4, 3, 7, 3, 4, 2, 5, 3, 6, 4, 3, 5];
let acc = 0;
const history = [{ t: now - 20 * 3600000, session: 0, weekly: 5, model: 'claude-opus-4' },
	...jumps.map((j, i) => ({
		t: now - (19 - i) * 3600000, session: (acc += j), weekly: 6 + i, model: 'claude-opus-4'
	}))];

test('popup renders limits-shape usage (both windows + buckets + peak/working rows)', () => {
	const doc = runPopup({
		snapshot: {
			usage: {
				five_hour: { utilization: 73.4, resets_at: new Date(now + 64 * 60000).toISOString(), window_hours: 5 },
				seven_day: { utilization: 41.2, resets_at: new Date(now + 74 * 3600000).toISOString(), window_hours: 168 },
				buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 55 }],
				plan: 'Max 20x'
			},
			state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'org-a'
		},
		settings: {}, history, context: null, profiles: null, draft: null, observations: []
	});
	// Whole % left is the only number; no redundant % used anywhere.
	assert.equal(doc.byId.get('session-pct').textContent, '27% left');
	assert.equal(doc.byId.get('weekly-pct').textContent, '59% left');
	assert.equal(doc.byId.get('session-used'), undefined);
	assert.equal(doc.byId.get('weekly-used'), undefined);
	// Bar fill IS the % left number. No tick, no Low pill, no
	// per-window verdicts: hero + ONE verdict say it once.
	assert.equal(doc.byId.get('session-fill').style.width, '27%');
	assert.equal(doc.byId.get('weekly-fill').style.width, '59%');
	assert.equal(doc.byId.get('session-bar').getAttribute('aria-valuenow'), '27');
	assert.match(doc.byId.get('session-bar').getAttribute('aria-valuetext'),
		/^Session: 27% left, Resets in 1h 04m/);
	for (const id of ['recommendation', 'session-binding', 'weekly-binding',
		'session-pace', 'weekly-pace', 'binding-note', 'pace-legend',
		'session-marker', 'weekly-marker', 'session-low', 'weekly-low',
		'session-verdict', 'weekly-verdict', 'session-tick-label',
		'weekly-tick-label', 'session-tick-row', 'weekly-tick-row']) {
		assert.equal(doc.byId.get(id), undefined, `${id} must not exist`);
	}
	assert.doesNotMatch(popupHtml, /On track|Runs out first|Keep going|even pace|low-label/);
	// Hero leads: one whole sentence, one verdict with its reset.
	assert.equal(doc.byId.get('hero').hidden, false);
	assert.equal(doc.byId.get('messages-left').textContent,
		'About 5–8 messages left this session.'); // 26.6 left / mean cost 3.8, varied costs
	assert.equal(doc.byId.get('messages-left').hidden, false);
	// Warning-only verdict: on pace here, so no verdict line.
	assert.equal(doc.byId.get('verdict').hidden, true);
	// Resets under their own bars, same place both windows.
	assert.equal(doc.byId.get('session-meta').hidden, false);
	assert.match(doc.byId.get('session-reset').textContent,
		/^Resets in 1h 04m \((tomorrow )?\d{1,2}:\d{2} [AP]M\)$/);
	assert.equal(doc.byId.get('weekly-meta').hidden, false);
	assert.match(doc.byId.get('weekly-reset').textContent, /^Resets \w{3} in 3d \(\d{1,2}:\d{2} [AP]M\)$/);
	assert.equal(doc.byId.get('empty').hidden, true);
	// Tiny freshness line always, when a snapshot exists.
	assert.equal(doc.byId.get('freshness').hidden, false);
	assert.equal(doc.byId.get('freshness').textContent, 'Updated just now');
	assert.equal(doc.byId.get('freshness').classList.contains('stale'), false);
	// Severity colour: session is tightest (27% left) so it alone
	// is accent; weekly is charcoal. Not low: no reset-alert button.
	assert.equal(doc.byId.get('session-fill').className, 'fill binding');
	assert.equal(doc.byId.get('weekly-fill').className, 'fill');
	assert.equal(doc.byId.get('reset-alert').hidden, true);
	assert.equal(doc.byId.get('status'), undefined);
	assert.equal(doc.byId.get('status-text'), undefined);
	assert.ok(doc.byId.get('refresh')); // visible refresh affordance
	// 04:00 Pacific on a Thursday: one hour before the peak window.
	assert.equal(doc.byId.get('peak-info').hidden, false);
	assert.match(doc.byId.get('peak-info').textContent,
		/^Peak starts at 5:00\sAM Pacific time \(heuristic\) · starts in ~1h: do heavy work first$/);
	// Rendering fills the page in; it must not throw any of it away.
	const attached = new Set(descendants(doc.top));
	assert.deepEqual([...doc.byId].filter(([, el]) => !attached.has(el)).map(([id]) => id), [], 'elements lost in render');
	assert.equal(doc.byId.get('working-pace').hidden, false);
	// Bucket (55) does not bind before session (73): no binding bar,
	// and the hero basis stays the quiet usual-length note.
	assert.equal(doc.byId.get('binding-block').hidden, true);
	assert.equal(doc.byId.get('hero-sub').textContent, 'At your usual length.');
	// Threshold input is disabled while alerts are off (default).
	assert.equal(doc.byId.get('alert-thresholds').disabled, true);
	// Sparkline legend names both lines.
	assert.equal(doc.byId.get('spark-legend').hidden, false);
	assert.match(doc.byId.get('working-pace').textContent, /counting working hours only/);
});

test('popup peak row: during, outside and without peak hours', () => {
	const row = (hour, settings = {}) => {
		const at = Date.UTC(2026, 0, 15, hour);
		const usage = { five_hour: { utilization: 20, resets_at: new Date(at + 3600000).toISOString(), window_hours: 5 }, seven_day: null };
		return runPopup({
			snapshot: { usage, state: 'ok', updatedAt: at, fetchedAt: at, source: 'usage', orgId: 'org-a' },
			settings, history: [], context: null, profiles: null, draft: null, observations: []
		}, makeClock(at)).byId.get('peak-info');
	};
	const during = row(14); // 06:00 Pacific
	assert.equal(during.hidden, false);
	assert.match(during.textContent, /^Peak hours 5:00\sAM–11:00\sAM Pacific time \(heuristic ×1\.25, not an official rule\) · ends in ~5h: /);
	assert.match(row(20).textContent, /^Off-peak now \(heuristic: peak is weekdays 5:00\sAM–11:00\sAM Pacific time\)$/);
	for (const settings of [{ showPeak: false }, { peakMode: 'off' }]) {
		const off = row(14, settings);
		assert.equal(off.hidden, true);
		assert.equal(off.textContent, '');
	}
});

test('popup renders free-plan / no-limits and null usage without zeros', () => {
	const doc = runPopup({
		snapshot: { usage: null, state: 'no-limits', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'org-free' },
		settings: {}, history: [], context: null, profiles: null, draft: null, observations: []
	});
	assert.equal(doc.byId.get('no-limits').hidden, false);
	assert.match(doc.byId.get('no-limits').textContent, /free plan/);
	assert.equal(doc.byId.get('session-pct').textContent, '—');
	assert.equal(doc.byId.get('empty').hidden, true);
	// Snapshot exists, so freshness shows even with no limits.
	assert.equal(doc.byId.get('freshness').hidden, false);
	assert.equal(doc.byId.get('freshness').textContent, 'Updated just now');
});

test('popup survives malformed snapshot/history/settings', () => {
	assert.doesNotThrow(() => runPopup({
		snapshot: { usage: { five_hour: 'junk', seven_day: { utilization: 'high' }, buckets: [null, { pct: 'x' }] }, state: 'ok', updatedAt: 'soon' },
		settings: { peakMode: 42, alertThresholds: 'nope' },
		history: [{ t: 'x' }, null, { t: now, session: 'a' }],
		context: { composition: null }, profiles: 'junk', draft: { forecast: null }, observations: null
	}));
	assert.doesNotThrow(() => runPopup({
		snapshot: null, settings: null, history: null, context: null, profiles: null, draft: null, observations: []
	}));
});

test('popup inventory: every id popup.js looks up exists in popup.html', () => {
	const htmlIds = new Set([...popupHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
	const used = new Set();
	for (const m of popupJs.matchAll(/\$\('([^']+)'\)/g)) used.add(m[1]);
	for (const m of popupJs.matchAll(/renderWindow\('([^']+)'/g)) {
		for (const suffix of ['pct', 'fill', 'bar', 'reset', 'meta']) used.add(`${m[1]}-${suffix}`);
	}
	const missing = [...used].filter((id) => !htmlIds.has(id));
	assert.deepEqual(missing, [], `popup.js references missing ids: ${missing}`);
	// Settings checkboxes map to real settings keys.
	for (const m of popupHtml.matchAll(/data-setting="([^"]+)"/g)) {
		assert.ok(m[1] in shared.DEFAULT_SETTINGS, `unknown setting ${m[1]}`);
	}
	// Script tags point at files that exist, reliability included.
	const scripts = [...popupHtml.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
	assert.ok(scripts.some((s) => s.endsWith('reliability.js')));
	for (const src of scripts) {
		assert.ok(existsSync(new URL(`../src/popup/${src}`, import.meta.url)), `missing script ${src}`);
	}
});

test('tokens smoke: computeConversationMetrics runs (TDZ regression)', async () => {
	const context = vm.createContext({ console, setTimeout, clearTimeout, Date, Math, JSON, Intl, URL });
	context.window = context;
	context.globalThis = context;
	for (const file of ['core.js', 'usage.js', 'i18n.js', 'analytics.js', 'advanced.js', 'reliability.js', 'storage.js', 'transfer.js', 'events.js']) {
		runSource(`src/shared/${file}`, context);
	}
	runSource('src/content/constants.js', context);
	runSource('src/content/tokens.js', context);
	const metrics = await context.ClaudeCounter.tokens.computeConversationMetrics({
		model: 'claude-sonnet-4',
		current_leaf_message_uuid: 'b',
		chat_messages: [
			{ uuid: 'a', sender: 'human', parent_message_uuid: null, content: [{ type: 'text', text: 'hello there, count my tokens please' }] },
			{ uuid: 'b', sender: 'assistant', parent_message_uuid: 'a', content: [{ type: 'text', text: 'sure, here is a reply with some words' }] }
		]
	});
	assert.ok(metrics && metrics.totalTokens > 0, 'metrics computed');
	assert.ok(metrics.composition && Array.isArray(metrics.composition.parts));
});

test('popup default view is minimal: extras collapsed behind Details/Settings', () => {
	// No welcome block, no open-by-default disclosures.
	assert.doesNotMatch(popupHtml, /id="welcome"/);
	assert.doesNotMatch(popupHtml, /<details[^>]*\bopen\b/);
	const detailsAt = popupHtml.indexOf('<details id="details">');
	const settingsAt = popupHtml.indexOf('<details id="settings-details">');
	assert.ok(detailsAt > 0 && settingsAt > detailsAt);
	// Default view (before Details): hero, one verdict, two quiet
	// % left bars. Hero precedes the bars.
	const head = popupHtml.slice(0, detailsAt);
	assert.ok(head.indexOf('id="messages-left"') < head.indexOf('id="session-pct"'),
		'hero must lead the default view');
	for (const id of ['hero', 'verdict',
		'verdict-text', 'reset-alert', 'session-pct', 'weekly-pct', 'refresh',
		'freshness', 'session-reset', 'weekly-reset', 'messages-left']) {
		assert.ok(head.includes(`id="${id}"`), `${id} should be in default view`);
	}
	for (const id of ['drain', 'pre-send', 'burn-split', 'daily-budget', 'reply-cost', 'peak-info',
		'working-pace', 'provenance', 'buckets', 'forecast', 'waste', 'history',
		'attribution-section', 'context', 'heatmap-section', 'settings']) {
		assert.ok(!head.includes(`id="${id}"`), `${id} must be collapsed, not default`);
		assert.ok(popupHtml.indexOf(`id="${id}"`) > detailsAt, `${id} still accessible`);
	}
	// Disclosure rows: title only, no cryptic preview.
	assert.doesNotMatch(popupHtml, /summary-sub|summary-preview|History and exports|Bars, alerts and display/);
	// Bottom padding so Settings never sits on the popup edge.
	const popupCss = readFileSync(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
	assert.match(popupCss, /main \{ padding: 20px 24px 18px;/);
});

test('secondary text clears WCAG AA in both themes (popup + welcome)', () => {
	const lum = (hex) => {
		const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
			.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
	};
	const ratio = (a, b) => {
		const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
		return (hi + 0.05) / (lo + 0.05);
	};
	// Every --var: #hex definition, in file order: light block first,
	// then dark. Check each text var against its own theme's bg/surface.
	for (const file of ['../src/popup/popup.css', '../src/welcome/welcome.css']) {
		const css = readFileSync(new URL(file, import.meta.url), 'utf8');
		const vars = {};
		for (const m of css.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)) {
			(vars[m[1]] ??= []).push(m[2].toLowerCase());
		}
		for (const theme of [0, 1]) {
			const bg = vars.bg[theme];
			const surface = vars.surface?.[theme] ?? bg;
			for (const name of ['muted', 'faint', 'accent-text', 'status-ok-text', 'status-watch-text', 'status-risk-text']) {
				if (!vars[name]?.[theme]) continue;
				for (const ground of [bg, surface]) {
					assert.ok(ratio(vars[name][theme], ground) >= 4.5,
						`${file} --${name} ${vars[name][theme]} on ${ground} (theme ${theme}) below AA`);
				}
			}
		}
		// Tracks visibly distinct from the background in both themes.
		assert.ok(ratio(vars.track[0], vars.bg[0]) >= 1.6, `${file} light track too faint`);
		assert.ok(ratio(vars.track[1], vars.bg[1]) >= 2.2, `${file} dark track too faint`);
		// Chevron stroke is strong ink, not the old washed mid-grey.
		assert.doesNotMatch(css, /stroke='%238a8578'/, `${file} chevron too faint`);
		if (vars['btn-bg']) {
			for (const theme of [0, 1]) {
				assert.ok(ratio(vars['btn-fg'][theme], vars['btn-bg'][theme]) >= 4.5,
					`${file} primary button text below AA (theme ${theme})`);
			}
		}
	}
});

test('welcome: single column, steps + CTA near top, Example mock, badge visual', () => {
	const welcome = readFileSync(new URL('../src/welcome/welcome.html', import.meta.url), 'utf8');
	const welcomeCss = readFileSync(new URL('../src/welcome/welcome.css', import.meta.url), 'utf8');
	// Example-labelled popup mock + toolbar badge visual; no composer
	// row, no recommendation.
	assert.match(welcome, /mock-popup/);
	assert.match(welcome, /example-label"[^>]*>Example</);
	assert.match(welcome, /toolbar-visual/);
	assert.match(welcome, /toolbar-badge">27</);
	assert.doesNotMatch(welcome, /mock-composer|mock-recommendation|mock-runs-out/);
	assert.doesNotMatch(welcome, /On track|Runs out first|Keep going|One number, one bar/);
	// Same canonical scenario and exact words as the popup default:
	// messages hero, one verdict, quiet bars, disclosure previews.
	for (const label of ['mock-messages">About 5 messages left this session.<',
		'Resets in 1h 04m (2:33 AM)',
		'>Session (5h)<', '>Weekly (7d)<',
		'27% <span class="mock-unit">left</span>',
		'mock-fill mock-fill-session"',
		'59% <span class="mock-unit">left</span>',
		'mock-fill mock-fill-quiet"',
		'Resets Sun in 3d (3:29 AM)',
		'<strong>Details</strong>', '<strong>Settings</strong>']) {
		assert.ok(welcome.includes(label), `welcome mock missing exact label: ${label}`);
	}
	// No tick, no Low pill, no second verdict, no freshness noise.
	assert.doesNotMatch(welcome, /even pace|mock-tick|mock-low|Updated just now/);
	assert.equal((welcome.match(/mock-verdict">/g) || []).length, 0);
	// Order: headline, one sentence, steps summary, CTA, Example
	// mock, privacy. CTA near the top, not after the mock.
	const at = (needle) => welcome.indexOf(needle);
	assert.ok(at('<h1>') < at('Pin it'));
	assert.ok(at('Pin it') < at('Open claude.ai</h2>') && at('Optional alerts') < at('>Open claude.ai</a>'));
	assert.ok(at('>Open claude.ai</a>') < at('example-label') && at('example-label') < at('mock-popup'));
	assert.ok(at('mock-popup') < at('class="privacy"'));
	assert.equal((welcome.match(/<li[ >]/g) || []).length, 3);
	// Single column, large mock.
	assert.match(welcomeCss, /main \{ max-width: 560px;/);
	// Mock bar widths match the 27% and 59% beside them.
	assert.match(welcomeCss, /\.mock-fill-session \{ width: 27%;/);
	assert.match(welcomeCss, /\.mock-fill-quiet \{ width: 59%;/);
	assert.doesNotMatch(welcomeCss, /grid-template-columns: minmax\(0, 1fr\)|repeat\(3, 1fr\)/);
	assert.match(welcomeCss, /\.mock-messages \{[^}]*font-size: 30px;/);
	const words = welcome.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '')
		.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
	assert.ok(words <= 120, `welcome is ${words} words, expected <=120 (round 5 was 126)`);
});

test('low bar turns red under 10% left; used-first still matches bar', () => {
	const base = {
		snapshot: {
			usage: {
				five_hour: { utilization: 40, resets_at: new Date(now + 3600000).toISOString(), window_hours: 5 },
				seven_day: { utilization: 50, resets_at: new Date(now + 86400000).toISOString(), window_hours: 168 },
				buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 95 }]
			},
			state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'org-a'
		},
		history, context: null, profiles: null, draft: null, observations: []
	};
	const doc = runPopup({ ...base, settings: {} });
	// Binding bucket (95 vs session 40 / weekly 50) gets its own
	// quiet bar + reset in the default view, no callout line, and
	// is not repeated in the Details bucket list.
	assert.equal(doc.byId.get('binding-note'), undefined);
	assert.equal(doc.byId.get('binding-callout'), undefined);
	assert.equal(doc.byId.get('binding-block').hidden, false);
	assert.equal(doc.byId.get('binding-label').textContent,
		'Opus weekly · runs out first');
	assert.equal(doc.byId.get('binding-pct').textContent, '5% left');
	assert.equal(doc.byId.get('binding-fill').style.width, '5%');
	// Tightest bar, and under 10% left: binding + low (red wins).
	assert.equal(doc.byId.get('binding-fill').className, 'fill binding low');
	assert.doesNotMatch(doc.byId.get('buckets').textContent, /Opus/);
	// Hero clarity when a model cap binds: switch, don't wait.
	assert.equal(doc.byId.get('hero-sub').textContent,
		'Opus weekly is the tighter limit. Switch model to keep going.');
	// Contextual reset-alert action under the hero.
	assert.equal(doc.byId.get('reset-alert').hidden, false);
	assert.equal(doc.byId.get('reset-alert').textContent, 'Notify me at reset');
	assert.equal(doc.byId.get('reset-alert').getAttribute('aria-pressed'), 'false');
	// 60/50% left and not tightest: charcoal, not accent, not red.
	assert.equal(doc.byId.get('session-fill').className, 'fill');
	assert.equal(doc.byId.get('weekly-fill').className, 'fill');
	const low = runPopup({ ...base, settings: {}, snapshot: { ...base.snapshot,
		usage: { ...base.snapshot.usage,
			five_hour: { utilization: 91, resets_at: new Date(now + 3600000).toISOString(), window_hours: 5 },
			seven_day: { utilization: 90, resets_at: new Date(now + 86400000).toISOString(), window_hours: 168 } } } });
	assert.equal(low.byId.get('session-fill').className, 'fill low'); // 9% left: red
	assert.equal(low.byId.get('weekly-fill').className, 'fill'); // exactly 10% left: charcoal
	assert.equal(low.byId.get('binding-fill').className, 'fill binding low');
	// One verdict only, for the hero (session) window: session is
	// on pace here even though weekly is burning; weekly % + reset
	// still show under its bar.
	const edge = runPopup({ ...base, settings: {}, snapshot: { ...base.snapshot,
		usage: { ...base.snapshot.usage,
			five_hour: { utilization: 70, resets_at: new Date(now + 3600000).toISOString(), window_hours: 5 },
			seven_day: { utilization: 71, resets_at: new Date(now + 6 * 86400000).toISOString(), window_hours: 168 } } } });
	assert.equal(edge.byId.get('session-low'), undefined);
	assert.equal(edge.byId.get('verdict').hidden, true);
	assert.equal(edge.byId.get('weekly-meta').hidden, false);
	// Used-first setting: headline and fill flip together.
	const flipped = runPopup({ ...base, settings: { usageDisplay: 'used' } });
	assert.equal(flipped.byId.get('session-pct').textContent, '40% used');
	assert.equal(flipped.byId.get('session-fill').style.width, '40%');
	assert.equal(flipped.byId.get('session-used'), undefined);
});

test('bars land instantly; tightest accent; reset alert arms; freshness ages', async () => {
	// No width transition anywhere a bar fill is styled: a fill
	// caught mid-transition disagrees with its label.
	const popupCss = readFileSync(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
	const contentCss = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
	assert.doesNotMatch(popupCss, /transition:[^;}]*\bwidth\b/);
	assert.doesNotMatch(contentCss, /transition:[^;}]*\bwidth\b/);
	// One severity rule in CSS: charcoal default, accent tightest,
	// red low; hero sentence neutral, no colour of its own.
	assert.match(popupCss, /\.fill \{[^}]*background: var\(--fg\); opacity: \.72;/);
	assert.match(popupCss, /\.fill\.binding \{ background: var\(--accent-text\);/);
	assert.match(popupCss, /\.fill\.low \{ background: var\(--status-risk\);/);
	assert.match(popupCss, /#messages-left \{/);
	assert.doesNotMatch(popupCss, /#messages-left[^{]*\{[^}]*[\s;]color:/);
	assert.doesNotMatch(popupCss, /#weekly-fill|#binding-fill|#verdict\.burning/);
	// Button wiring: notifications permission + queueReminder.
	assert.match(popupJs, /\$\('reset-alert'\)\.addEventListener\('click'/);
	assert.match(popupJs, /permissions\.request\(\{ permissions: \['notifications'\] \}\)/);
	assert.match(popupJs, /queueReminder: true/);

	const demo = (session, weekly, updatedAt, settings = {}) => runPopup({
		snapshot: {
			usage: {
				five_hour: { utilization: session, resets_at: new Date(now + 3600000).toISOString(), window_hours: 5 },
				seven_day: { utilization: weekly, resets_at: new Date(now + 86400000).toISOString(), window_hours: 168 }
			},
			state: 'ok', updatedAt, fetchedAt: updatedAt, source: 'usage', orgId: 'org-a'
		},
		settings, history, context: null, profiles: null, draft: null, observations: []
	});

	// Weekly tightest + low (20% left): weekly accent, session
	// charcoal, reset-alert button offered.
	const weeklyLow = demo(40, 80, now - 5 * 60000);
	assert.equal(weeklyLow.byId.get('weekly-fill').className, 'fill binding');
	assert.equal(weeklyLow.byId.get('session-fill').className, 'fill');
	assert.equal(weeklyLow.byId.get('reset-alert').hidden, false);
	assert.equal(weeklyLow.byId.get('freshness').textContent, 'Updated 5m ago');
	assert.equal(weeklyLow.byId.get('freshness').classList.contains('stale'), false);

	// Clicking arms queueReminder: pressed state flips, Settings toggle
	// follows; clicking again disarms.
	const btn = weeklyLow.byId.get('reset-alert');
	await btn.listeners.click[0]();
	assert.equal(btn.textContent, 'Notify me at reset'); // the name stays; the state is aria-pressed
	assert.equal(btn.getAttribute('aria-pressed'), 'true');
	assert.equal(btn.classList.contains('on'), true);
	assert.equal(weeklyLow.settingInputs.find((i) => i.dataset.setting === 'queueReminder').checked, true);
	await btn.listeners.click[0]();
	assert.equal(btn.textContent, 'Notify me at reset');
	assert.equal(weeklyLow.settingInputs.find((i) => i.dataset.setting === 'queueReminder').checked, false);

	// Already enabled in settings: button reads as on.
	const armed = demo(40, 80, now, { queueReminder: true });
	assert.equal(armed.byId.get('reset-alert').getAttribute('aria-pressed'), 'true');

	// Comfortable + stale snapshot: session accent, no button,
	// freshness bold with the refresh hint.
	const stale = demo(30, 20, now - 2 * 3600000);
	assert.equal(stale.byId.get('session-fill').className, 'fill binding');
	assert.equal(stale.byId.get('weekly-fill').className, 'fill');
	assert.equal(stale.byId.get('reset-alert').hidden, true);
	assert.equal(stale.byId.get('freshness').textContent,
		'Updated 2h ago — open claude.ai to refresh');
	assert.equal(stale.byId.get('freshness').classList.contains('stale'), true);
});

test('icon tile reads on dark and light toolbars (dark-icon fix)', () => {
	const svg = readFileSync(new URL('../icons/icon.svg', import.meta.url), 'utf8');
	const lum = (hex) => {
		const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
			.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
	};
	const ratio = (a, b) => {
		const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
		return (hi + 0.05) / (lo + 0.05);
	};
	assert.match(svg, /fill="#D97757"/); // brighter tile, not the old #C15F3C
	assert.ok(ratio('#d97757', '#1e1d1a') >= 4.5, 'tile vs dark toolbar');
	assert.ok(ratio('#a34a2c', '#faf9f5') >= 4.5, 'tile edge vs light toolbar');
	assert.match(svg, /fill-opacity="0\.5"/); // track survives small/dark
});

test('visual craft: in-page bars keep a width, chart colours match legends, themes stay in parity', () => {
	const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
	const content = read('../src/styles.css');
	const popup = read('../src/popup/popup.css');
	const welcome = read('../src/welcome/welcome.css');
	// Row wraps; every bar has the same fixed length.
	assert.match(content, /\.cc-bar--usage \{[^}]*flex: 0 0 64px;/);
	assert.match(content, /\.cc-usageRow \{[^}]*flex-wrap: wrap;/);
	// Risk is one colour in the popup and on the page, in both themes, and
	// an emptied bar keeps a red outline.
	const all = (css, name) => [...css.matchAll(new RegExp(`--${name}: (#\\w{6})`, 'g'))].map((m) => m[1]);
	assert.deepEqual([...new Set(all(popup, 'status-risk'))], all(content, 'cc-risk'));
	// One palette: the page row and the popup share track and accent too.
	assert.deepEqual([...new Set(all(popup, 'track'))], all(content, 'cc-track'));
	assert.deepEqual([...new Set(all(popup, 'accent-text'))], all(content, 'cc-accent'));
	assert.match(content, /\.cc-bar--low \{ box-shadow: inset [^}]*--cc-risk/);
	assert.match(popup, /\.bar:has\(> \.fill\.low\) \{ box-shadow: inset [^}]*--status-risk/);
	// Sparkline strokes use the same tokens as their legend words.
	for (const name of ['session', 'weekly']) {
		const stroke = popup.match(new RegExp(`#spark-${name} \\{ stroke: (var\\([^)]+\\))`))?.[1];
		const legend = popup.match(new RegExp(`\\.legend-${name} \\{ color: (var\\([^)]+\\))`))?.[1];
		assert.ok(stroke, `spark-${name} stroke`);
		assert.equal(stroke, legend);
	}
	// Popup OS-dark and forced-dark blocks define identical tokens.
	const tokens = (block) => Object.fromEntries(
		[...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
	const osDark = tokens(popup.match(/:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/)[1]);
	const forcedDark = tokens(popup.match(/:root\[data-theme="dark"\] \{([^}]*)\}/)[1]);
	assert.deepEqual(forcedDark, osDark);
	// The welcome mock shares the popup's palette.
	const light = tokens(popup.match(/:root \{([^}]*)\}/)[1]);
	const welcomeLight = tokens(welcome.match(/:root \{([^}]*)\}/)[1]);
	for (const k of ['bg', 'surface', 'fg', 'muted', 'track', 'line', 'hairline', 'accent-text']) {
		assert.equal(welcomeLight[k], light[k], `welcome --${k} drifted from popup`);
	}
});

test('popup: details localize, refresh keeps focus, live region stays quiet', async () => {
	const demo = {
		snapshot: {
			usage: {
				five_hour: { utilization: 73, resets_at: new Date(now + 3600000).toISOString(), window_hours: 5 },
				seven_day: { utilization: 41, resets_at: new Date(now + 3 * 86400000).toISOString(), window_hours: 168 },
				buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 90 }, { key: 'seven_day_sonnet', label: 'Sonnet', pct: 20 }],
				credits: { balance: 5, spent: 2, limit: 10, currency: 'USD' }, routines: { used: 1, limit: 5 },
				enterprise: { spent: 1, limit: 2, currency: 'USD' }, apiSpend: { spent: 1, currency: 'USD', keys: [{ name: 'k1' }] }
			},
			state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'org-a'
		},
		settings: { language: 'ja' }, history,
		context: { updatedAt: now, planningTokens: 1000, composition: { pct: 25, parts: [{ key: 'history', tokens: 10, pctOfUsed: 100, pctOfWindow: 25 }] } },
		profiles: null, draft: null, observations: []
	};
	const clock = makeClock(now);
	const doc = runPopup(demo, clock);
	const get = (id) => doc.byId.get(id);
	for (const id of ['binding-label', 'hero-sub', 'buckets', 'forecast', 'history-delta', 'freshness', 'session-reset', 'alerts-label']) {
		const text = get(id).textContent;
		assert.ok(text, `${id} rendered`);
		assert.deepEqual(text.replace(/Opus|Sonnet|Enterprise|API|USD/g, '').match(/[A-Za-z]{3,}/g), null, `${id}: ${text}`);
	}
	assert.match(get('composition').getAttribute('aria-label'), /履歴 100%/);
	assert.equal(get('session-bar').getAttribute('aria-label'), 'セッション, 残り%');
	assert.equal(get('live').textContent, ''); // nothing spoken on open
	const refresh = get('refresh');
	refresh.listeners.click[0]();
	assert.equal(refresh.disabled, false);
	assert.equal(refresh.getAttribute('aria-disabled'), 'true');
	assert.equal(get('live').textContent, '更新中…');
	await clock.advance(700);
	assert.equal(refresh.getAttribute('aria-disabled'), 'false');
});

test('popup: no "send before cache expiry" once the stored cache time has passed', () => {
	const tips = (ageMs, msLeft) => runPopup({
		snapshot: null, settings: {}, history: [], context: {
			composition: { pct: 10, parts: [] }, updatedAt: now - ageMs,
			cache: { penaltyUsd: 0.5, expired: false, msLeft, label: 'cold return' }
		}
	}).byId.get('advisor').textContent;
	assert.match(tips(60000, 240000), /Send before (the )?cache expir/);
	assert.equal(tips(600000, 240000), '');
	assert.equal(tips(60000, null), ''); // no cache time known
});
