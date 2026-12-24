import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as lib from '../companion/lib.mjs';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
require('../src/shared/reliability.js');
require('../src/shared/i18n-extension.js');
require('../src/shared/storage.js');
const s = require('../src/popup/details-text.js');

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const now = Date.now();

test('weekly digest is opt-in: default off, explicit true preserved', () => {
	assert.equal(s.DEFAULT_SETTINGS.weeklyDigest, false);
	assert.equal(s.normalizeSettings({}).weeklyDigest, false);
	assert.equal(s.normalizeSettings(null).weeklyDigest, false);
	assert.equal(s.normalizeSettings({ weeklyDigest: true }).weeklyDigest, true);
	assert.equal(s.normalizeSettings({ weeklyDigest: false }).weeklyDigest, false);
	const monday = Date.parse('2026-12-21T09:00:00');
	assert.equal(new Date(monday).getDay(), 1);
	assert.equal(s.shouldSendWeeklyDigest(null, monday, {}), false);
	assert.equal(s.shouldSendWeeklyDigest(null, monday, { weeklyDigest: true }), true);
	assert.equal(s.shouldSendWeeklyDigest(s.weekKey(monday), monday, { weeklyDigest: true }), false);
});

test('theme setting normalizes to auto/light/dark', () => {
	assert.equal(s.normalizeSettings({}).theme, 'auto');
	assert.equal(s.normalizeSettings({ theme: 'dark' }).theme, 'dark');
	assert.equal(s.normalizeSettings({ theme: 'light' }).theme, 'light');
	assert.equal(s.normalizeSettings({ theme: 'neon' }).theme, 'auto');
});

test('binding callout only when a model bucket binds first', () => {
	const usage = (session, weekly, buckets) => ({
		five_hour: session === null ? null : { utilization: session },
		seven_day: weekly === null ? null : { utilization: weekly },
		...(buckets ? { buckets } : {})
	});
	assert.equal(
		s.bindingCallout(usage(40, 50, [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }])),
		'Opus weekly runs out first, 12% left.');
	// Main window binds: no second line.
	assert.equal(s.bindingCallout(usage(95, 50, [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }])), null);
	// Tie is not binding on its own.
	assert.equal(s.bindingCallout(usage(88, 50, [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }])), null);
	// No buckets / no main windows / junk.
	assert.equal(s.bindingCallout(usage(40, 50)), null);
	assert.equal(s.bindingCallout(usage(null, null, [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }])), null);
	assert.equal(s.bindingCallout(null), null);
	assert.equal(s.bindingCallout(usage(40, 50, [{ key: 'x', label: 'Evil\nLabel', pct: 'high' }])), null);
	// Session-shaped bucket says session.
	assert.equal(
		s.bindingCallout(usage(40, 50, [{ key: 'five_hour_opus', label: 'Opus', pct: 90, window_hours: 5 }])),
		'Opus session runs out first, 10% left.');
	// bindingBucket carries pct + reset for the popup bar.
	const bucket = s.bindingBucket(usage(40, 50,
		[{ key: 'seven_day_opus', label: 'Opus', pct: 88, resets_at: '2026-12-27T00:00:00Z' }]));
	assert.equal(bucket.label, 'Opus');
	assert.equal(bucket.window, 'weekly');
	assert.equal(bucket.pct, 88);
	assert.equal(bucket.resets_at, '2026-12-27T00:00:00Z');
	assert.equal(s.bindingBucket(usage(95, 50, [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }])), null);
});

/** Run background.js in a vm with a mocked extension API. */
function runBackground(stored) {
	const created = [];
	const tabsCreated = [];
	let storageListener = null;
	let clickedListener = null;
	const ext = {
		runtime: {
			id: 'test-ext',
			getURL: (p) => `chrome-extension://test/${p}`,
			onMessage: { addListener() {} },
			onInstalled: { addListener() {} },
			onStartup: { addListener() {} }
		},
		storage: {
			local: {
				get: async (keys) => Object.fromEntries(
					(Array.isArray(keys) ? keys : [keys]).filter((k) => k in stored).map((k) => [k, stored[k]])),
				set: async (values) => { Object.assign(stored, values); }
			},
			onChanged: { addListener(fn) { storageListener = fn; } }
		},
		action: {
			setBadgeText: async () => {},
			setBadgeBackgroundColor: async () => {},
			setTitle: async () => {}
		},
		permissions: { contains: async () => true },
		notifications: {
			create: async (id, opts) => { created.push({ id, ...opts }); },
			clear: async () => {},
			onClicked: { addListener(fn) { clickedListener = fn; } }
		},
		tabs: { create: async (opts) => { tabsCreated.push(opts); } }
	};
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Intl, Date, Math, JSON,
		chrome: ext
	});
	context.window = context;
	context.globalThis = context;
	for (const file of ['core.js', 'usage.js', 'i18n.js', 'i18n-extension.js', 'analytics.js', 'advanced.js', 'reliability.js', 'storage.js', 'events.js']) {
		vm.runInContext(read(`src/shared/${file}`), context);
	}
	vm.runInContext(read('src/background.js'), context);
	return { created, tabsCreated, fireStorage: (c) => storageListener(c, 'local'), click: (id) => clickedListener(id) };
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const snap = (session, weekly) => ({
	usage: {
		five_hour: { utilization: session, resets_at: new Date(now + 3600000).toISOString() },
		seven_day: { utilization: weekly, resets_at: new Date(now + 86400000).toISOString() }
	},
	state: 'ok', updatedAt: now, source: 'usage', orgId: 'org-a'
});

test('reset alerts fire without threshold alerts (and vice versa)', async () => {
	// Reset-only user: session drops 80 -> 10 (a reset), alerts off.
	const resetOnly = runBackground({ ccSettings: { alerts: false, resetAlerts: true }, ccSnapshot: snap(10, 20) });
	await flush();
	resetOnly.fireStorage({ ccSnapshot: { oldValue: snap(80, 20), newValue: snap(10, 20) } });
	await flush();
	assert.equal(resetOnly.created.length, 1);
	assert.match(resetOnly.created[0].id, /^cc-reset-five_hour-/);

	// Threshold-only user: crosses 80, reset alerts off, then a reset
	// must not notify.
	const thresholdOnly = runBackground({ ccSettings: { alerts: true, resetAlerts: false }, ccSnapshot: snap(85, 20) });
	await flush();
	thresholdOnly.fireStorage({ ccSnapshot: { oldValue: snap(70, 20), newValue: snap(85, 20) } });
	await flush();
	assert.equal(thresholdOnly.created.length, 1);
	assert.match(thresholdOnly.created[0].id, /^cc-five_hour-80$/);
	thresholdOnly.fireStorage({ ccSnapshot: { oldValue: snap(85, 20), newValue: snap(10, 20) } });
	await flush();
	assert.equal(thresholdOnly.created.length, 1);

	// Neither on: silence.
	const neither = runBackground({ ccSettings: { alerts: false, resetAlerts: false }, ccSnapshot: snap(10, 20) });
	await flush();
	neither.fireStorage({ ccSnapshot: { oldValue: snap(80, 20), newValue: snap(10, 20) } });
	await flush();
	assert.equal(neither.created.length, 0);
});

test('clicking a notification opens claude.ai', async () => {
	const bg = runBackground({ ccSettings: {}, ccSnapshot: snap(10, 20) });
	await flush();
	bg.click('cc-five_hour-80');
	await flush();
	assert.equal(bg.tabsCreated.length, 1);
	assert.equal(bg.tabsCreated[0].url, 'https://claude.ai');
});

test('backup round-trips settings/history/profiles, dropping context and org', () => {
	const history = [
		{ t: now - 7200000, session: 20, weekly: 10 },
		{ t: now - 3600000, session: 40, weekly: 12 }
	];
	const backup = s.buildBackup({
		settings: { alerts: true, theme: 'dark', weeklyDigest: true },
		history,
		profiles: {
			'org-secret-123': {
				accountId: 'org-secret-123', label: 'Work', updatedAt: now,
				usage: { five_hour: { utilization: 40 }, seven_day: { utilization: 12 }, plan: 'Max', org: { name: 'Secret Org' } },
				history, context: { conversationId: 'chat-secret', model: 'claude-opus-4' }
			}
		}
	}, now);
	const text = JSON.stringify(backup);
	assert.doesNotMatch(text, /chat-secret|Secret Org/);
	const parsed = s.parseBackup(text);
	assert.equal(parsed.settings.alerts, true);
	assert.equal(parsed.settings.theme, 'dark');
	assert.equal(parsed.settings.weeklyDigest, true);
	assert.equal(parsed.history.length, 2);
	assert.equal(parsed.profiles['org-secret-123'].usage.plan, 'Max');
	assert.equal(parsed.profiles['org-secret-123'].context, undefined);
});

test('backup import validation: kind, version, shapes, size cap', () => {
	assert.equal(s.parseBackup('not json'), null);
	assert.equal(s.parseBackup('{}'), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: 'other', version: 1, history: [] })), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: s.BACKUP_KIND, version: 2, history: [] })), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: s.BACKUP_KIND, version: 1 })), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: s.BACKUP_KIND, version: 1, history: 'x' })), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: s.BACKUP_KIND, version: 1, settings: [] })), null);
	assert.equal(s.parseBackup(JSON.stringify({ kind: s.BACKUP_KIND, version: 1, profiles: [] })), null);
	assert.equal(s.parseBackup('x'.repeat(s.BACKUP_MAX_BYTES + 1)), null);
	assert.equal(s.parseBackup(null), null);
	// Dangerous profile keys are dropped, junk points normalized away.
	const parsed = s.parseBackup(JSON.stringify({
		kind: s.BACKUP_KIND, version: 1,
		history: [{ t: now - 1000, session: 10, weekly: 5 }, { t: 'junk' }, null],
		profiles: { __proto__: { history: [] }, constructor: { history: [] } }
	}));
	assert.equal(parsed.history.length, 1);
	assert.deepEqual(Object.keys(parsed.profiles), []);
	assert.equal(parsed.settings, null); // absent section stays absent
});

test('backup import merges through the storage contract (tombstone holds)', () => {
	const clearedAt = now - 60000;
	const parsed = s.parseBackup(JSON.stringify(s.buildBackup({
		settings: { sponsoredDismissed: false },
		history: [
			{ t: clearedAt - 3600000, session: 50, weekly: 20 },
			{ t: now - 1000, session: 10, weekly: 22 }
		],
		profiles: {}
	}, now)));
	const merged = s.mergeStorageWrite(
		{ ccHistory: [], ccHistoryClearedAt: clearedAt, ccSettings: { sponsoredDismissed: true } },
		{ ccSettings: parsed.settings, ccHistory: parsed.history, ccProfiles: parsed.profiles });
	// Pre-clear point cannot resurrect; sticky dismissal survives import.
	assert.deepEqual(merged.ccHistory.map((p) => p.t), [now - 1000]);
	assert.equal(merged.ccSettings.sponsoredDismissed, true);
});

test('diagnostics are redacted; summary leads with % left', () => {
	const snapshot = {
		usage: {
			five_hour: { utilization: 73, resets_at: new Date(now + 3600000).toISOString() },
			seven_day: { utilization: 41, resets_at: new Date(now + 86400000).toISOString() },
			buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 88 }],
			plan: 'Max 20x', org: { name: 'Secret Org' }
		},
		state: 'ok', updatedAt: now - 5 * 60000, source: 'usage', orgId: 'org-secret-123'
	};
	const diag = s.diagnosticsText({
		version: '0.6.0', snapshot,
		settings: { alerts: true, planPrice: 200, planCurrency: 'USD' },
		history: [{ t: now, session: 1 }], profiles: { a: {} }
	}, now);
	assert.match(diag, /Version: 0\.6\.0/);
	assert.match(diag, /source usage, state ok/);
	assert.match(diag, /Buckets: 1 present; plan reported/);
	assert.match(diag, /alerts=on/);
	assert.doesNotMatch(diag, /org-secret|Secret Org|Max 20x|200|73/);

	const summary = s.summaryText({ snapshot, settings: {} }, now);
	assert.match(summary, /Session \(5h\): 27% left/);
	assert.match(summary, /Weekly \(7d\): 59% left/);
	assert.match(summary, /Opus weekly: 12% left/);
	assert.match(summary, /Opus weekly runs out first, 12% left\./);
	assert.match(s.summaryText({ snapshot: null, settings: {} }, now), /no usage yet/);
});

test('manifests: _execute_action shortcut in chrome + firefox, permissions unchanged', () => {
	for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		assert.deepEqual(m.commands?._execute_action?.suggested_key,
			{ default: 'Alt+Shift+C', mac: 'Alt+Shift+C' }, name);
		assert.deepEqual(m.permissions, ['storage'], name);
		assert.deepEqual(m.optional_permissions, ['notifications'], name);
	}
});

test('popup: ~8 common settings visible, Forecast/Advanced nested collapsed', () => {
	const html = read('src/popup/popup.html');
	const settingsAt = html.indexOf('<section id="settings">');
	const forecastAt = html.indexOf('<details class="settings-nested" id="forecast-details">');
	const advancedAt = html.indexOf('<details class="settings-nested" id="advanced-details">');
	assert.ok(settingsAt > 0 && forecastAt > settingsAt && advancedAt > forecastAt,
		'Forecast/Advanced are nested details inside Settings, in order');
	for (const g of ['Show', 'Alerts']) {
		const at = html.indexOf(`>${g}<`);
		assert.ok(at > settingsAt && at < forecastAt, `${g} visible above nested rows`);
	}
	// Visible (above Forecast): exactly the 8 common toggles,
	// sponsored included in Show, not buried in Advanced.
	const visible = html.slice(settingsAt, forecastAt);
	const visibleSettings = [...visible.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(visibleSettings, ['showTokens', 'showCacheTimer', 'showUsageBars',
		'showPace', 'showSponsored', 'alerts', 'resetAlerts', 'queueReminder']);
	assert.match(visible, /Show a sponsored line at the limit/);
	assert.match(visible, /No sponsor is running now/);
	// One-line explanations for cache/pace (visible) and busy/thinking (Forecast).
	assert.match(visible, /replying while warm usually costs less/);
	assert.match(visible, /Estimates messages left from your recent usage/);
	const forecast = html.slice(forecastAt, advancedAt);
	assert.match(forecast, /heuristic, not an Anthropic-published rule/);
	assert.match(forecast, /Assumed reply effort for cost estimates/);
	// Duplicate reset controls say different things.
	assert.match(visible, /Notify after any limit resets/);
	assert.match(visible, /Remind me at the next reset to continue/);
	assert.match(visible, /Never sends a message for you/);
	// Numeric inputs are visibly labelled; currency is a select.
	for (const label of ['Start hour', 'End hour', 'Extra cost ×', 'Price', 'Currency']) {
		assert.ok(forecast.includes(label) && forecast.includes('num-label'), `${label} label`);
	}
	for (const cur of ['USD', 'CAD', 'EUR', 'GBP']) {
		assert.ok(forecast.includes(`<option value="${cur}">${cur}</option>`), cur);
	}
	assert.doesNotMatch(html, /id="plan-currency" type="text"/);
	// Every checkbox setting from before the regroup, exactly once.
	const settings = [...html.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1]);
	assert.equal(new Set(settings).size, settings.length);
	assert.equal(settings.length, 19);
	for (const id of ['badge-mode', 'usage-display', 'theme-mode', 'language', 'alert-thresholds',
		'effort-level', 'peak-mode', 'peak-start', 'peak-end', 'peak-multiplier',
		'work-start', 'work-end', 'plan-price', 'plan-currency', 'sponsored-reset',
		'binding-block', 'binding-label', 'binding-pct', 'binding-bar',
		'binding-fill', 'binding-reset', 'spark-legend', 'copy-summary', 'copy-diagnostics',
		'export-backup', 'import-backup', 'details-status']) {
		assert.ok(html.includes(`id="${id}"`), `${id} present`);
	}
	assert.doesNotMatch(html, /binding-callout/);
	assert.match(html, /legend-session">— Session</);
	assert.match(html, /legend-weekly">— Weekly</);
	assert.match(html, /mailto:claudecounter@pauljones0\.uk/);
	assert.match(html, /id="alerts-label">Alerts at 80% \/ 95%</);
	// Default view still collapsed: no open disclosures, nested included.
	assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
	// Sponsored slot stays disabled in code; default toggle unchanged.
	assert.equal(s.SPONSORED.enabled, false);
	assert.equal(s.DEFAULT_SETTINGS.showSponsored, true);
});

test('welcome: checklist steps are storage-aware, alerts opt-in noted', () => {
	const html = read('src/welcome/welcome.html');
	const js = read('src/welcome/welcome.js');
	for (const step of ['pin', 'open', 'alerts']) {
		assert.ok(html.includes(`data-step="${step}"`), step);
	}
	assert.match(html, /Alerts are opt-in in Settings\./);
	assert.match(html, /Optional alerts/);
	assert.match(js, /ccSnapshot/);
	assert.match(js, /ccSettings/);
	assert.doesNotMatch(js, /storage\.local\.set/); // read-only
});

// ---------- Companions: live Claude Code input + honest stale windows ----------
const iso = (ms) => new Date(ms).toISOString();
const runStatusline = (args, input, env = {}) => execFileSync(process.execPath,
	[fileURLToPath(new URL('../companion/statusline.mjs', import.meta.url)), ...args],
	{ input, encoding: 'utf8', env: { ...process.env, CC_SNAPSHOT_FILE: '/nonexistent/snapshot.json', ...env } }).trim();

test('companion: a window that reset since the export never shows its old %', () => {
	const snapshot = {
		exported_at: iso(now - 10 * 60000),
		usage: {
			five_hour: { utilization: 96, resets_at: iso(now - 60000) },
			seven_day: { utilization: 41, resets_at: iso(now + 26 * 3600000) },
			buckets: [null, { key: 'seven_day_opus', label: 'Opus', pct: 60, resets_at: iso(now + 26 * 3600000) }]
		}
	};
	assert.equal(lib.statuslineText(snapshot), 'Claude session reset · weekly 41% · Opus 60%');
	assert.equal(s.statuslineText(snapshot), lib.statuslineText(snapshot));
	assert.equal(lib.statuslineText(snapshot, { nowMs: now, resets: true }),
		'Claude session reset · weekly 41% (1d 2h) · Opus 60% (1d 2h)');
	const summary = lib.usageSummary(snapshot, now);
	assert.equal(summary.session_5h.pct, null);
	assert.equal(summary.session_5h.reset_since_export, true);
	assert.equal(summary.weekly_7d.pct, 41);
	assert.equal(summary.weekly_7d.resets_in, '1d 2h');
	assert.equal(summary.binding.label, 'Opus'); // not the expired session
	assert.equal(summary.buckets.length, 1);
	assert.equal(summary.export_age_minutes, 10);
});

test('companion: Claude Code stdin is live; falls back to the export', () => {
	const sec = Math.floor(Date.now() / 1000);
	const input = {
		model: { id: 'claude-opus-5-6', display_name: 'Opus' },
		context_window: { used_percentage: 8, context_window_size: 200000 },
		rate_limits: {
			five_hour: { used_percentage: 23.5, resets_at: sec + 2 * 3600 + 290 },
			seven_day: { used_percentage: 41.2, resets_at: sec + 76 * 3600 + 290 }
		}
	};
	assert.equal(runStatusline(['-'], JSON.stringify(input)),
		'Claude session 24% (2h 5m) · weekly 41% (3d 4h) · context 8%');
	// One window absent; null context early in a session.
	const partial = lib.fromClaudeCode({ context_window: { used_percentage: null },
		rate_limits: { seven_day: { used_percentage: 10, resets_at: 'junk' } } });
	assert.equal(lib.claudeCodeStatusline(partial), 'Claude weekly 10%');
	// Before the first response there are no limits.
	assert.equal(runStatusline(['-'], JSON.stringify({ context_window: { used_percentage: 3 } })), 'Claude context 3%');
	const early = lib.fromClaudeCode({ context_window: { used_percentage: 3 } });
	assert.equal(lib.claudeCodeStatusline(early, { usage: { five_hour: { utilization: 50 } } }), 'Claude session 50% · context 3%');
	// A piped snapshot is still a snapshot; junk is harmless.
	assert.equal(lib.fromClaudeCode({ usage: { five_hour: { utilization: 1 } } }), null);
	assert.equal(runStatusline(['-'], JSON.stringify({ usage: { five_hour: { utilization: 73 } } })), 'Claude session 73%');
	assert.equal(runStatusline(['-'], 'not json'), 'Claude usage unknown');
	assert.equal(runStatusline([], ''), 'Claude usage unknown');
});

// ---------- History export ----------
test('history exports keep model/context, drop identifiers, defuse formulas', () => {
	const history = [{
		t: now - 3600000, session: 10, weekly: 5, model: 'claude-opus-4', contextTokens: 50000,
		weightedTokens: 9000, cacheWarm: true, effort: 'high', creditsBalance: 12.5,
		accountId: 'org-secret', conversationId: 'chat-secret', project: 'proj-secret'
	}, { t: now, session: 20, weekly: 6, model: '=HYPERLINK("x","y")' }];
	const csv = s.historyToCsv(history).trim().split('\n');
	assert.match(csv[1], /,10\.00,5\.00,claude-opus-4,50000,true,high$/);
	assert.ok(csv[2].endsWith(`"'=HYPERLINK(""x"",""y"")",,,`));
	const json = s.historyToJson(history);
	assert.doesNotMatch(json + csv.join(), /secret/);
	const [back] = s.parseHistoryImport(json);
	assert.deepEqual({ ...back }, {
		t: now - 3600000, session: 10, weekly: 5, model: 'claude-opus-4', creditsBalance: 12.5,
		contextTokens: 50000, weightedTokens: 9000, cacheWarm: true, effort: 'high'
	});
});

test('popup: companion export is reachable without attribution data', () => {
	const html = read('src/popup/popup.html');
	const at = html.indexOf('id="export-snapshot"');
	assert.ok(at > html.indexOf('id="share-section"') && at < html.indexOf('id="export-backup"'));
	assert.equal(html.split('id="export-snapshot"').length, 2);
});

// ---------- In-page UI (ui.js in a vm with a tiny element shim) ----------
function makeUi() {
	class Node {
		constructor(text = '') { this.kids = []; this.text = text; this.classes = new Set(); this.attrs = {};
			this.style = { setProperty() {} }; this.dataset = {}; this.tabIndex = -1;
			this.classList = {
				add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c),
				contains: (c) => this.classes.has(c),
				toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c))
			}; }
		get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); }
		set textContent(v) { this.text = String(v); this.kids = []; }
		set className(v) { this.classes = new Set(v.split(/\s+/)); }
		appendChild(k) { this.kids.push(k); return k; }
		replaceChildren(...k) { this.text = ''; this.kids = k; }
		setAttribute(k, v) { this.attrs[k] = v; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener() {}
	}
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Intl, Math, JSON, Date, navigator: { language: 'en-US' },
		document: { documentElement: new Node(), body: new Node(), contains: () => true,
			createElement: () => new Node(), createTextNode: (t) => new Node(t) }
	});
	context.window = context;
	for (const f of ['shared/core.js', 'shared/usage.js', 'shared/i18n.js', 'shared/analytics.js',
		'shared/advanced.js', 'shared/reliability.js', 'content/constants.js', 'content/ui.js']) {
		vm.runInContext(read(`src/${f}`), context);
	}
	const ui = new context.ClaudeCounter.ui.CounterUI();
	ui.initialize();
	return ui;
}

test('in-page: cache countdown ends in "cache expired" only when it costs', () => {
	const ui = makeUi();
	const metrics = (cachedUntil, penaltyUsd) => ({ planningTokens: 90000, cachedUntil, cache: { penaltyUsd } });
	ui.setConversationMetrics(metrics(Date.now() + 60000, 0.5));
	assert.match(ui.cachedDisplay.textContent, /^cached for\u00a01:00 \(cold ≈\$0\.50 more\)$/);
	ui.lastCachedUntilMs = Date.now() - 1;
	ui.tick();
	assert.equal(ui.cachedDisplay.textContent, 'cache expired (cold ≈$0.50 more)');
	assert.match(ui.headerContainer.textContent, /cache expired/);
	ui.setConversationMetrics(metrics(Date.now() - 1000, 0.01));
	assert.equal(ui.cachedDisplay.textContent, '');
	ui.setConversationMetrics(metrics(null, 0.5));
	assert.equal(ui.cachedDisplay.textContent, '');
});

test('in-page: draft preview is quiet, small drafts silent, misfit warns', () => {
	const ui = makeUi();
	const draft = (draftTokens, fits = true) => ({ draftTokens, attachmentTokens: 0, label: 'FULL',
		session: { window: 'session', pct: 2.34, fits } });
	const hidden = () => ui.preSendSpan.classList.contains('cc-hidden');
	const risk = () => ui.preSendSpan.classList.contains('cc-pace--risk');
	ui.setPreSend(draft(50));
	assert.ok(hidden());
	ui.setPreSend(draft(1240));
	assert.equal(ui.preSendSpan.textContent, 'draft ~1,240 tokens · ~2.3% of session');
	assert.equal(ui.preSendSpan.title, 'FULL');
	assert.ok(!hidden() && !risk());
	ui.setPreSend(draft(50, false));
	assert.match(ui.preSendSpan.textContent, /may not fit your session limit/);
	assert.ok(!hidden() && risk());
	ui.applySettings({ showPreSendForecast: false });
	assert.ok(hidden());
	ui.setPreSend(null);
	assert.ok(hidden());
});

test('in-page: a binding model cap is paced on its own numbers', () => {
	const ui = makeUi();
	const resets = iso(Date.now() + 84 * 3600000); // halfway through the week
	ui.setUsage({
		five_hour: { utilization: 5, resets_at: iso(Date.now() + 3600000), window_hours: 5 },
		seven_day: { utilization: 20, resets_at: resets, window_hours: 168 },
		buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 88, resets_at: resets, window_hours: 168 }]
	}, Date.now());
	assert.match(ui.bucketSpan.textContent, /Opus 12% left · runs out first/);
	assert.match(ui.paceSpan.textContent, /Burning too fast/); // weekly alone is on track
});
