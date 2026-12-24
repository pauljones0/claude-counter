import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/usage.js');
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
	addEventListener() {}
	setAttribute(k, v) { this.attributes[k] = String(v); }
	getAttribute(k) { return this.attributes[k] ?? null; }
	removeAttribute(k) { delete this.attributes[k]; }
	toggleAttribute(k, force) {
		if (force) this.attributes[k] = ''; else delete this.attributes[k];
		if (k === 'hidden') this.hidden = !!force;
	}
	click() {}
}

function makeDocument() {
	const byId = new Map();
	for (const m of popupHtml.matchAll(/id="([^"]+)"/g)) {
		if (!byId.has(m[1])) byId.set(m[1], new El());
	}
	const i18n = [...popupHtml.matchAll(/data-i18n="([^"]+)"/g)].map((m) => {
		const el = new El();
		el.dataset.i18n = m[1];
		return el;
	});
	const settingInputs = [...popupHtml.matchAll(/data-setting="([^"]+)"/g)].map((m) => {
		const el = new El('input');
		el.dataset.setting = m[1];
		return el;
	});
	return {
		byId,
		activeElement: null,
		getElementById: (id) => byId.get(id) || null,
		createElement: (tag) => new El(tag),
		querySelectorAll: (sel) => (sel === '[data-i18n]' ? i18n
			: sel === '[data-setting]' ? settingInputs : [])
	};
}

function runPopup(demo) {
	const document = makeDocument();
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Blob, Intl, Date, Math, JSON,
		navigator: { language: 'en-US' },
		document,
		__CC_DEMO__: demo
	});
	context.window = context;
	context.globalThis = context;
	for (const file of ['usage.js', 'analytics.js', 'advanced.js', 'reliability.js', 'events.js']) {
		vm.runInContext(readFileSync(new URL(`../src/shared/${file}`, import.meta.url), 'utf8'), context);
	}
	vm.runInContext(popupJs, context);
	return document;
}

const now = Date.now();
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
	// Bar fill IS the headline (% left), tick is even pace in the same
	// direction: fill past the tick = on track. (Round 3 inverted this.)
	assert.equal(doc.byId.get('session-fill').style.width, '26.6%');
	assert.equal(doc.byId.get('weekly-fill').style.width, '58.8%');
	assert.ok(Math.abs(parseFloat(doc.byId.get('session-marker').style.left) - 21.3) < 0.1);
	assert.ok(Math.abs(parseFloat(doc.byId.get('weekly-marker').style.left) - 44) < 0.1);
	assert.equal(doc.byId.get('session-bar').getAttribute('aria-valuenow'), '27');
	assert.match(doc.byId.get('session-bar').getAttribute('aria-valuetext'), /27% left, runs out first/);
	// Tick labelled in place; no legend row exists.
	assert.equal(doc.byId.get('session-tick-label').hidden, false);
	assert.equal(doc.byId.get('weekly-tick-label').hidden, false);
	assert.equal(doc.byId.get('pace-legend'), undefined);
	assert.match(popupHtml, /id="session-tick-label" class="tick-label" hidden>even pace</);
	// Plain runs-out-first, quantified on-track verdicts.
	assert.equal(doc.byId.get('session-binding').hidden, false);
	assert.equal(doc.byId.get('weekly-binding').hidden, true);
	assert.match(popupHtml, /id="session-binding" class="runs-out" hidden>Runs out first</);
	assert.equal(doc.byId.get('session-pace').textContent, '● On track · 16m to spare');
	assert.equal(doc.byId.get('weekly-pace').textContent, '● On track · 1d to spare');
	assert.match(doc.byId.get('session-pace').title, /On track/);
	// Recommendation leads.
	assert.equal(doc.byId.get('recommendation').hidden, false);
	assert.equal(doc.byId.get('recommendation').textContent,
		"Keep going — you're on track, and session resets in 1h 04m.");
	// One status colour per window: fill and verdict share the state.
	assert.ok(doc.byId.get('session-fill').classList.contains('sev-watch'));
	assert.ok(doc.byId.get('session-pace').classList.contains('sev-watch'));
	assert.ok(doc.byId.get('weekly-fill').classList.contains('sev-ok'));
	assert.ok(doc.byId.get('weekly-pace').classList.contains('sev-ok'));
	// Absolute reset time + precise relative.
	assert.match(doc.byId.get('session-reset').textContent, /^Resets \d{1,2}:\d{2} [AP]M · in 1h 04m$/);
	assert.match(doc.byId.get('weekly-reset').textContent, /^Resets \w{3} \d{1,2}:\d{2} [AP]M · in 3d 02h$/);
	assert.equal(doc.byId.get('empty').hidden, true);
	// Freshness demoted to a quiet footer line; header has no status.
	assert.equal(doc.byId.get('freshness').hidden, false);
	assert.match(doc.byId.get('freshness').textContent, /Updated just now/);
	assert.equal(doc.byId.get('status'), undefined);
	assert.equal(doc.byId.get('status-text'), undefined);
	// Messages as a range, attributed to the session it counts down.
	assert.equal(doc.byId.get('messages-left').textContent,
		'About 4–6 messages left in this session');
	assert.ok(doc.byId.get('refresh')); // visible refresh affordance
	// Peak row renders (or is hidden only if model says so); working pace renders.
	assert.equal(typeof doc.byId.get('peak-info').hidden, 'boolean');
	assert.equal(doc.byId.get('working-pace').hidden, false);
	assert.match(doc.byId.get('working-pace').textContent, /counting working hours only/);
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
		for (const suffix of ['pct', 'binding', 'fill', 'bar', 'reset', 'pace', 'marker', 'tick-label']) used.add(`${m[1]}-${suffix}`);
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
	for (const file of ['usage.js', 'analytics.js', 'advanced.js', 'reliability.js', 'events.js']) {
		vm.runInContext(readFileSync(new URL(`../src/shared/${file}`, import.meta.url), 'utf8'), context);
	}
	vm.runInContext(readFileSync(new URL('../src/content/constants.js', import.meta.url), 'utf8'), context);
	vm.runInContext(readFileSync(new URL('../src/content/tokens.js', import.meta.url), 'utf8'), context);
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
	// Default view (before Details) carries only bars/reset/pace/messages.
	const head = popupHtml.slice(0, detailsAt);
	for (const id of ['recommendation', 'session-pct', 'weekly-pct',
		'session-binding', 'weekly-binding', 'refresh', 'freshness',
		'session-reset', 'weekly-reset', 'session-pace', 'weekly-pace',
		'session-tick-label', 'weekly-tick-label', 'messages-left']) {
		assert.ok(head.includes(`id="${id}"`), `${id} should be in default view`);
	}
	for (const id of ['pre-send', 'burn-split', 'daily-budget', 'reply-cost', 'peak-info',
		'working-pace', 'provenance', 'buckets', 'forecast', 'waste', 'history',
		'attribution-section', 'context', 'heatmap-section', 'settings']) {
		assert.ok(!head.includes(`id="${id}"`), `${id} must be collapsed, not default`);
		assert.ok(popupHtml.indexOf(`id="${id}"`) > detailsAt, `${id} still accessible`);
	}
	// Disclosure rows preview their contents.
	assert.match(popupHtml, /summary-sub">History and exports</);
	assert.match(popupHtml, /summary-sub">Bars, alerts and display</);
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
		// Dark track must be visibly distinct from the dark background.
		assert.ok(ratio(vars.track[1], vars.bg[1]) >= 1.8, `${file} dark track too faint`);
		if (vars['btn-bg']) {
			for (const theme of [0, 1]) {
				assert.ok(ratio(vars['btn-fg'][theme], vars['btn-bg'][theme]) >= 4.5,
					`${file} primary button text below AA (theme ${theme})`);
			}
		}
	}
});

test('welcome: pin as instruction, larger mock, same numbers/status as popup', () => {
	const welcome = readFileSync(new URL('../src/welcome/welcome.html', import.meta.url), 'utf8');
	const welcomeCss = readFileSync(new URL('../src/welcome/welcome.css', import.meta.url), 'utf8');
	assert.match(welcome, /mock-popup/);
	assert.match(welcome, /mock-composer/);
	assert.match(welcome, /mock-badge">27</); // toolbar badge, % left
	// Same canonical scenario as the popup test above: 27/59% left,
	// fills equal headlines, ticks at even-pace % left, same verdicts,
	// recommendation, messages range and freshness footer.
	for (const label of ['Session · 5 hours', 'Weekly · 7 days', 'Runs out first',
		"Keep going — you're on track, and session resets in 1h 04m.",
		'27% <span class="mock-unit">left</span>', '● On track · 16m to spare',
		'mock-fill sev-watch" style="width:27%"', 'mock-tick" style="left:21%"',
		'59% <span class="mock-unit">left</span>', '● On track · 1d to spare',
		'mock-fill sev-ok" style="width:59%"', 'mock-tick" style="left:44%"',
		'even pace', 'Resets 4:32 PM · in 1h 04m', 'Resets Sat 9:15 AM · in 3d 02h',
		'About 4–6 messages left in this session', 'Updated just now',
		'Details', 'History and exports', 'Settings', 'Bars, alerts and display',
		'Session 27% left', 'Weekly 59% left']) {
		assert.ok(welcome.includes(label), `welcome mock missing exact label: ${label}`);
	}
	// No redundant used %, no jargon verdicts, no legend row.
	assert.doesNotMatch(welcome, /% used|Binding|● Ahead|On pace|At risk|mock-legend/);
	// Pin is an instruction, not a fake button; the only button-shaped
	// link is the real one (Open claude.ai).
	assert.match(welcome, /class="pin-note"/);
	assert.doesNotMatch(welcome, /Pin it first|class="primary"/);
	assert.ok(welcome.indexOf('pin-note') < welcome.indexOf('Open claude.ai'));
	assert.match(welcome, /puzzle piece/);
	// Mock is larger than round 3 (340px column, 22px headline).
	assert.match(welcomeCss, /408px/);
	assert.match(welcomeCss, /\.mock-pct \{ font-size: 29px;/);
	const words = welcome.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '')
		.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
	assert.ok(words <= 190, `welcome is ${words} words, expected <=190`);
});

test('bucket that runs out first is named plainly; used-first still matches bar', () => {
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
	assert.equal(doc.byId.get('session-binding').hidden, true);
	assert.equal(doc.byId.get('binding-note').hidden, false);
	assert.equal(doc.byId.get('binding-note').textContent, 'Opus runs out first · 5% left');
	// Used-first setting: headline, fill and tick all flip together.
	const flipped = runPopup({ ...base, settings: { usageDisplay: 'used' } });
	assert.equal(flipped.byId.get('session-pct').textContent, '40% used');
	assert.equal(flipped.byId.get('session-fill').style.width, '40%');
	assert.equal(flipped.byId.get('session-used'), undefined);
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
