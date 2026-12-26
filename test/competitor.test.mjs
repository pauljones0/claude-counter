import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as lib from '../companion/lib.mjs';
import './helpers/fixed-clock.mjs';
import { runSource } from './helpers/vm-app.mjs';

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
require('../src/shared/transfer.js');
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
	for (const file of ['core.js', 'usage.js', 'i18n.js', 'i18n-extension.js', 'analytics.js', 'advanced.js', 'reliability.js', 'storage.js', 'transfer.js', 'events.js']) {
		runSource(`src/shared/${file}`, context);
	}
	runSource('src/background.js', context);
	return { created, tabsCreated, fireStorage: (c) => storageListener(c, 'local'), click: (id) => clickedListener(id) };
}
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => { setTimeout(r, 0); }); };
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
		settings: { theme: 'dark' },
		history: [
			{ t: clearedAt - 3600000, session: 50, weekly: 20 },
			{ t: now - 1000, session: 10, weekly: 22 }
		],
		profiles: {}
	}, now)));
	const merged = s.mergeStorageWrite(
		{ ccHistory: [], ccHistoryClearedAt: clearedAt, ccSettings: { theme: 'light' } },
		{ ccSettings: parsed.settings, ccHistory: parsed.history, ccProfiles: parsed.profiles });
	// Pre-clear point cannot resurrect; imported settings apply.
	assert.deepEqual(merged.ccHistory.map((p) => p.t), [now - 1000]);
	assert.equal(merged.ccSettings.theme, 'dark');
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
	assert.doesNotMatch(summary, /https?:/, 'no link unless asked for');
	assert.equal(s.summaryText({ snapshot, settings: {}, link: true }, now),
		`${summary}\nhttps://github.com/pauljones0/claude-counter`);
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
	// Visible (above Forecast): exactly the 7 common toggles.
	const visible = html.slice(settingsAt, forecastAt);
	const visibleSettings = [...visible.matchAll(/data-setting="([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(visibleSettings, ['showTokens', 'showCacheTimer', 'showUsageBars',
		'showPace', 'alerts', 'resetAlerts', 'queueReminder']);
	assert.doesNotMatch(visible, /sponsored/i, 'sponsored toggle stays out of frontend UI');
	// One-line explanations for cache/pace (visible) and busy/thinking (Forecast).
	assert.match(visible, /replying while warm usually costs less/);
	assert.match(visible, /Estimates messages left from your recent usage/);
	const forecast = html.slice(forecastAt, advancedAt);
	assert.match(forecast, /heuristic, not an Anthropic-published rule/);
	assert.match(forecast, /Assumed reply effort for cost estimates/);
	// Duplicate reset controls say different things.
	assert.match(visible, /Notify after any limit resets/);
	assert.match(visible, /Remind me once at the next reset/);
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
	assert.equal(settings.length, 18);
	assert.doesNotMatch(html, /sponsored/i, 'no sponsored UI anywhere in the popup');
	for (const id of ['badge-mode', 'usage-display', 'theme-mode', 'language', 'alert-thresholds',
		'effort-level', 'peak-mode', 'peak-start', 'peak-end', 'peak-multiplier',
		'work-start', 'work-end', 'plan-price', 'plan-currency',
		'binding-block', 'binding-label', 'binding-pct', 'binding-bar',
		'binding-fill', 'binding-reset', 'spark-legend', 'copy-summary', 'copy-diagnostics',
		'export-backup', 'import-backup', 'details-status']) {
		assert.ok(html.includes(`id="${id}"`), `${id} present`);
	}
	assert.doesNotMatch(html, /binding-callout/);
	assert.match(html, /legend-session">— Session</);
	assert.match(html, /legend-weekly">- - Weekly</);
	assert.match(html, /mailto:claudecounter@pauljones0\.uk/);
	assert.match(html, /id="alerts-label">Alerts at 80% \/ 95% used</);
	// Default view still collapsed: no open disclosures, nested included.
	assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
});

test('welcome: checklist steps are storage-aware, alerts opt-in noted', () => {
	const html = read('src/welcome/welcome.html');
	const js = read('src/welcome/welcome.js');
	for (const step of ['pin', 'open', 'alerts']) {
		assert.ok(html.includes(`data-step="${step}"`), step);
	}
	assert.match(html, /Optional alerts/);
	assert.match(html, /Off by default\. Notifies at 80% and 95% used\. Change in Settings\./);
	// Opt-in: nothing is on until this button is pressed.
	assert.match(html, /<button id="enable-alerts"[^>]*>Turn on alerts</);
	assert.equal(s.DEFAULT_SETTINGS.alerts, false);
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
	// The CLI is another process, on the real clock.
	const sec = Math.floor((performance.timeOrigin + performance.now()) / 1000);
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
		getAttribute(k) { return this.attrs[k] ?? null; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener() {}
	}
	const context = vm.createContext({
		console, setTimeout, clearTimeout, URL, Intl, Math, JSON, Date, navigator: { language: 'en-US' },
		document: { documentElement: new Node(), body: new Node(), contains: () => true,
			createElement: () => new Node(), createElementNS: () => new Node(), createTextNode: (t) => new Node(t) }
	});
	context.window = context;
	for (const f of ['shared/core.js', 'shared/usage.js', 'shared/i18n.js', 'shared/analytics.js',
		'shared/advanced.js', 'shared/reliability.js', 'content/constants.js', 'content/ui.js']) {
		runSource(`src/${f}`, context);
	}
	const ui = new context.ClaudeCounter.ui.CounterUI();
	ui.initialize();
	return ui;
}

test('in-page: cache countdown ends in "cache expired" only when it costs', () => {
	const ui = makeUi();
	const metrics = (cachedUntil, penaltyUsd) => ({ planningTokens: 90000, cachedUntil, cache: { penaltyUsd } });
	ui.setConversationMetrics(metrics(Date.now() + 60000, 0.5));
	assert.equal(ui.cachedDisplay.textContent, 'cached for 1m');
	assert.match(ui.cacheTooltip.textContent, /\nCold cache: ≈\$0\.50 more at API prices\n/);
	ui.lastCachedUntilMs = Date.now() - 1;
	ui.tick();
	assert.equal(ui.cachedDisplay.textContent, 'cache expired');
	assert.match(ui.cacheTooltip.textContent, /^Cold cache: ≈\$0\.50 more/);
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
	assert.equal(ui.preSendSpan.textContent, 'draft ~1,240 tokens · sending uses ~2.3% of session (est.)');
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
	assert.match(ui.bucketUsageSpan.textContent, /^Opus weekly 12% left · Resets /);
	assert.match(ui.paceSpan.textContent, /May run out in ~/); // weekly alone is on track
});

const capped = (opus, extra = {}) => ({
	five_hour: { utilization: 40, resets_at: iso(Date.now() + 2 * 3600000), window_hours: 5 },
	seven_day: { utilization: 44, resets_at: iso(Date.now() + 84 * 3600000), window_hours: 168 },
	buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: opus, resets_at: iso(Date.now() + 84 * 3600000), window_hours: 168 }],
	...extra
});

test('in-page: the binding model cap gets the bar and the accent, then gives both back', () => {
	const ui = makeUi();
	const accent = (fill) => fill.className?.includes('binding') ?? fill.classes.has('binding');
	ui.setUsage(capped(88), Date.now());
	assert.ok(!ui.bucketGroup.classList.contains('cc-hidden'));
	assert.equal(ui.bucketBarFill.style.width, '12%');
	assert.ok(accent(ui.bucketBarFill));
	assert.ok(!accent(ui.sessionBarFill) && !accent(ui.weeklyBarFill));
	assert.match(ui.bucketTooltip.textContent, /runs out first\nResets /);
	assert.equal(ui.bucketSpan.textContent, ''); // not said twice
	ui.applySettings({ usageDisplay: 'used' });
	assert.match(ui.bucketUsageSpan.textContent, /^Opus weekly 88% used/);
	assert.equal(ui.bucketBarFill.style.width, '88%');
	ui.setUsage(capped(10), Date.now());
	assert.ok(ui.bucketGroup.classList.contains('cc-hidden'));
	assert.ok(accent(ui.weeklyBarFill));
	// A second cap near its limit follows the display setting too.
	ui.setUsage(capped(85, { seven_day: { utilization: 90 } }), Date.now());
	assert.equal(ui.bucketSpan.textContent, 'Opus 85% used');
});

test('in-page: reset countdowns move with the clock, without a new reading', () => {
	const ui = makeUi();
	ui.setUsage(capped(10), Date.now());
	const updatedAt = ui.usageUpdatedAtMs;
	assert.match(ui.sessionTooltip.textContent, /Resets in (2h 00m|1h 59m)/);
	// Same reading, an hour later, as far as the label can tell.
	ui.lastUsage.five_hour.resets_at = iso(Date.now() + 3600000);
	ui.tick();
	assert.match(ui.sessionTooltip.textContent, /Resets in (1h 00m|59m)/);
	assert.equal(ui.usageUpdatedAtMs, updatedAt);
});

test('forecast: the open chat\'s own model cap can be what does not fit', () => {
	const observations = Array.from({ length: 6 }, (_, i) => ['session', 'weekly'].map((window) =>
		({ t: now - i * 60000, window, weightedTokens: 20000, actualPct: 2 }))).flat();
	const forecast = (model, opus) => s.preSendForecast({
		draftTokens: 9000, contextTokens: 20000, model, usage: capped(opus), observations });
	const f = forecast('claude-opus-5-6', 98);
	assert.equal(f.weekly.fits, true);
	assert.equal(f.bucket.fits, false);
	assert.ok(f.bucket.pct > f.weekly.pct);
	assert.equal(f.firstToRunOut, 'Opus weekly');
	assert.equal(forecast('claude-sonnet-5-6', 98).bucket, null); // another model's cap
	assert.equal(forecast(null, 98).bucket, null);
	assert.equal(forecast('claude-opus-5-6', 20).bucket, null); // the week is tighter
	const ui = makeUi();
	ui.setPreSend(f);
	assert.match(ui.preSendSpan.textContent, /may not fit your Opus weekly limit/);
});

test('limits[]: a session model cap stays a session cap', () => {
	const { five_hour, buckets } = s.parseLimitsArray([
		{ type: 'session', model: 'opus', utilization: 70 },
		{ type: 'five_hour', utilization: 30 },
		{ type: 'five_hour_sonnet', utilization: 50 },
		{ type: 'haiku', window: '5 hours', utilization: 20 },
		{ type: 'seven_day_opus', utilization: 60 }
	]);
	assert.equal(five_hour.utilization, 30);
	assert.deepEqual(buckets.map((b) => [b.key, b.window_hours]), [
		['five_hour_opus', 5], ['five_hour_sonnet', 5], ['five_hour_haiku', 5], ['seven_day_opus', 168]]);
});

test('pace: one early message is not a trend, real early burn is', () => {
	const verdict = (pct, minutes) => s.paceVerdict(s.paceForWindow({
		utilization: pct, resets_at: iso(now + 5 * 3600000 - minutes * 60000), window_hours: 5 }, now), now).key;
	assert.equal(verdict(4, 5), 'on-track');
	assert.equal(verdict(5, 8), 'on-track');
	assert.equal(verdict(30, 5), 'burning');
	assert.equal(verdict(45, 120), 'burning');
});

test('alerts name the model, not the payload key', async () => {
	const bg = runBackground({ ccSettings: { alerts: true, resetAlerts: true }, ccSnapshot: snap(10, 20) });
	await flush();
	const at = (pct) => ({ ...snap(10, 20), usage: { ...snap(10, 20).usage,
		buckets: [{ key: 'seven_day_opus', label: 'Opus', pct, resets_at: iso(now + 86400000) }] } });
	bg.fireStorage({ ccSnapshot: { oldValue: at(70), newValue: at(85) } });
	bg.fireStorage({ ccSnapshot: { oldValue: at(85), newValue: at(5) } });
	await flush();
	assert.equal(bg.created.length, 2);
	for (const n of bg.created) {
		assert.match(n.title, /Opus/);
		assert.doesNotMatch(n.title + n.message, /seven_day/);
	}
	assert.doesNotMatch(bg.created[1].id, /-x$/);
});

test('snapshot export carries no identifiers or settings', () => {
	const out = s.snapshotExport({
		usage: { ...capped(88), plan: 'Max', org: { name: 'secret-org' }, orgId: 'secret-id' },
		history: [{ t: now, session: 1, weekly: 2, model: 'opus', accountId: 'secret-a', conversationId: 'secret-c', project: 'secret-p' }],
		context: { planningTokens: 5, conversationId: 'secret-c' }, settings: { planPrice: 200 }, updatedAt: now
	});
	const text = JSON.stringify(out);
	assert.doesNotMatch(text, /secret|planPrice|settings/);
	assert.equal(out.history[0].model, 'opus');
	assert.equal(lib.usageSummary(JSON.parse(text), now).buckets[0].label, 'Opus');
});

test('context window: only proof makes it 1M, and the parts match the total', async () => {
	const context = vm.createContext({ console, setTimeout, clearTimeout, Date, Math, JSON });
	for (const f of ['shared/core.js', 'shared/usage.js', 'shared/i18n.js', 'shared/analytics.js',
		'shared/advanced.js', 'content/constants.js', 'content/tokens.js']) {
		runSource(`src/${f}`, context);
	}
	const { ClaudeCounter: CC } = context;
	let loaded = true;
	CC.tokenizer = { isLoaded: () => loaded, countTokens: (t) => t.length };
	const count = (tokens, { model = 'claude-opus-5-6', usage } = {}) => CC.tokens.computeConversationMetrics({
		model, current_leaf_message_uuid: 'm1',
		chat_messages: [{ uuid: 'm1', sender: 'assistant', content: [{ type: 'text', text: 'x'.repeat(tokens) }], usage }]
	});
	const near = await count(150000);
	assert.ok(near.planningTokens > 200000, 'the upper bound crosses 200k');
	assert.equal(near.contextLimit, 200000);
	const mid = await count(50000);
	assert.equal(Math.round(mid.composition.pct), Math.round(mid.planningTokens / 2000));
	assert.equal((await count(210000)).contextLimit, 1000000);
	assert.equal((await count(1000, { usage: { input_tokens: 300000 } })).contextLimit, 1000000);
	assert.equal((await count(1000, { model: 'claude-sonnet-4-5[1m]' })).contextLimit, 1000000);
	// Turns left: growth is on the same scale as the bar's upper bound.
	const turn = (i) => ({ uuid: `t${i}`, sender: 'assistant', content: [{ type: 'text', text: 'x'.repeat(10000) }],
		parent_message_uuid: i ? `t${i - 1}` : null });
	const chat = await CC.tokens.computeConversationMetrics({ model: 'claude-opus-5-6', current_leaf_message_uuid: 't4', chat_messages: [0, 1, 2, 3, 4].map(turn) });
	assert.equal(Math.round(chat.turnsToFull.medianGrowth), chat.planningTokens / 5);
	loaded = false;
	assert.equal((await count(210001)).contextLimit, 200000, 'a character estimate proves nothing');
});

test('in-page: a window past its reset shows no old percentage', () => {
	const ui = makeUi();
	ui.setUsage({
		five_hour: { utilization: 97, resets_at: new Date(Date.now() - 1000).toISOString() },
		seven_day: { utilization: 30, resets_at: new Date(Date.now() + 86400000).toISOString() }
	}, Date.now());
	assert.equal(ui.sessionUsageSpan.textContent, 'Session · Reset due · refresh');
	assert.ok(ui.sessionBar.classes.has('cc-hidden') && !ui.sessionGroup.classes.has('cc-hidden'));
	assert.match(ui.weeklyUsageSpan.textContent, /70% left/);
	ui.setUsage({ five_hour: { utilization: 2, resets_at: new Date(Date.now() + 3600000).toISOString() } }, Date.now());
	assert.match(ui.sessionUsageSpan.textContent, /98% left/);
	assert.ok(!ui.sessionBar.classes.has('cc-hidden'));
});

test('details sentences: weekly money, no invented savings, advice without waste', () => {
	const text = s.detailsText('en');
	const waste = s.wasteMath({ seven_day: { utilization: 40 } }, { planPrice: 52 }, { projectedFinishPct: 50 });
	assert.equal(text.waste(waste, null), '~50% projected unused this week ≈ $6.00 of the price you entered');
	assert.match(text.waste(null, { advice: 'upgrade-or-credits' }), /weekly cap hit repeatedly/);
	assert.match(text.waste(null, { advice: 'session-capped', sessionHits: 4 }), /4 times/);
	assert.equal(text.waste(null, { advice: 'fits' }), '');
	for (const tip of s.advisorTips({ composition: { pct: 85 } })) assert.doesNotMatch(text.tip(tip), /saves/);
	const summary = s.summaryText({ snapshot: { usage: { five_hour: { utilization: 97, resets_at: new Date(now - 1000).toISOString() } }, updatedAt: now } }, now);
	assert.match(summary, /Reset due/);
	assert.doesNotMatch(summary, /3% left/);
});

test('Details draft line names a model cap, not just session and week', () => {
	const w = (window, pct, extra = {}) => ({ window, pct, low: pct / 2, high: pct * 2, ...extra });
	const line = (firstToRunOut) => s.detailsText('en').draft({ session: w('session', 2), weekly: w('weekly', 1),
		bucket: w('session', 3, { label: 'Opus' }), firstToRunOut });
	const name = line('Opus session').match(/Opus [^ ]+/)[0];
	assert.ok(line('Opus session').includes(`${name} runs out first`), line('Opus session'));
	assert.doesNotMatch(line('weekly'), /Opus \S+ runs out first/);
	assert.match(line('weekly'), /runs out first/);
});

test('in-page: draft preview quotes the limit that runs out first', () => {
	const ui = makeUi();
	const w = (window, pct, afterPct, extra = {}) => ({ window, pct, afterPct, fits: true, ...extra });
	const text = (windows) => {
		ui.setPreSend({ draftTokens: 2000, attachmentTokens: 0, label: '', ...windows });
		return ui.preSendSpan.textContent;
	};
	assert.match(text({ session: w('session', 3, 40), weekly: w('weekly', 0.4, 90) }), /~0\.4% of weekly/);
	assert.match(text({ session: w('session', 3, 95), weekly: w('weekly', 0.4, 90) }), /~3\.0% of session/);
	assert.match(text({ session: w('session', 3, 40), weekly: w('weekly', 0.4, 60),
		bucket: w('weekly', 0.6, 92, { label: 'Opus' }) }), /~0\.6% of Opus weekly/);
	assert.equal(text({ session: null, weekly: null, bucket: null }), 'draft ~2,000 tokens');
});

test('in-page: the cache tooltip says when the cache ends, only while it runs', () => {
	const ui = makeUi();
	const until = Date.now() + 4 * 60000;
	ui.setConversationMetrics({ planningTokens: 5000, cachedUntil: until });
	const clock = s.formatClock(new Date(until));
	assert.ok(ui.cacheTooltip.textContent.startsWith(`cached for 4m (${clock})\n`), ui.cacheTooltip.textContent);
	ui.lastCachedUntilMs = Date.now() - 1;
	ui.tick();
	assert.match(ui.cacheTooltip.textContent, /^Messages sent while cached/);
});

test('chat export: uploads are named once, attached text cannot break out', () => {
	const md = s.conversationToMarkdown({ name: 'Two\nlines', chat_messages: [{
		sender: 'human', text: 'see files',
		attachments: [{ file_name: 'a.md', extracted_content: '# Not a chat heading\n```js\nx\n```' }],
		files: [{ file_name: 'photo.png' }, null, { file_name: 7 }], files_v2: [{ file_name: 'photo.png' }, { file_name: 'b.pdf' }]
	}] }, { exportedAt: new Date(0) });
	assert.match(md, /^# Two lines\n/);
	assert.match(md, /## Human\n\nsee files\n/, 'legacy text survives next to attachments');
	assert.ok(md.includes('_[attachment: a.md]_\n\n````\n# Not a chat heading\n```js\nx\n```\n````'));
	assert.equal(md.split('photo.png').length, 2);
	assert.match(md, /_\[attachment: b\.pdf\]_/);
});

test('chat export: file names keep every script and stay safe', () => {
	assert.equal(s.exportFilename('日本語の タイトル', 'md'), '日本語の-タイトル.md');
	assert.equal(s.exportFilename('Re\u0301sumé für Müller', 'md'), 'résumé-für-müller.md');
	assert.equal(s.exportFilename('../../etc/pass:wd\u202e', 'md'), 'etc-pass-wd.md');
	assert.equal(s.exportFilename('🎉🎉', 'md'), 'claude-conversation.md');
	assert.equal([...s.exportFilename('𠮷'.repeat(80), 'md')].length, 63);
});

test('companion: --tightest and context size', () => {
	const later = iso(now + 26 * 3600000);
	const snapshot = {
		exported_at: iso(now),
		usage: {
			five_hour: { utilization: 99, resets_at: iso(now - 1000) }, seven_day: { utilization: 41, resets_at: later },
			buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 60, resets_at: later }], credits: { pct: 5 }
		},
		context: { planningTokens: 50000, contextLimit: 200000, model: 'claude-opus-5-6\u001b' }
	};
	assert.equal(lib.statuslineText(snapshot, { nowMs: now, tightest: true }), 'Claude Opus 60%');
	assert.equal(lib.statuslineText(snapshot, { nowMs: now, tightest: true, resets: true }), 'Claude Opus 60% (1d 2h)');
	assert.equal(lib.statuslineText({ usage: { five_hour: snapshot.usage.five_hour } }, { nowMs: now, tightest: true }), 'Claude session reset');
	assert.deepEqual(lib.usageSummary(snapshot, now).context,
		{ tokens: 50000, limit: 200000, pct: 25, model: 'claude-opus-5-6', provenance: 'estimated' });
	assert.equal(lib.usageSummary({ usage: snapshot.usage, context: { planningTokens: 'x' } }, now).context, null);
	const usage = JSON.stringify({ usage: { five_hour: { utilization: 20 }, seven_day: { utilization: 70 } } });
	assert.equal(runStatusline(['--tightest', '-'], usage), 'Claude weekly 70%');
	const live = JSON.stringify({ context_window: { used_percentage: 8 },
		rate_limits: { five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 70 } } });
	assert.equal(runStatusline(['-', '--tightest'], live), 'Claude weekly 70% · context 8%');
	const call = (args) => lib.handleMcpMessage({ id: 1, method: 'tools/call',
		params: { name: 'get_statusline', arguments: args } }, JSON.parse(usage)).result.content[0].text;
	assert.equal(call({ tightest: true }), 'Claude weekly 70%');
	assert.equal(call(undefined), 'Claude session 20% · weekly 70%');
});

test('companion: --left matches the extension; used-up limits lead with the later reset', () => {
	const usage = { five_hour: { utilization: 73 }, seven_day: { utilization: 41 }, credits: { pct: 5 } };
	assert.equal(runStatusline(['--left', '-'], JSON.stringify({ usage })), 'Claude session 27% left · weekly 59% left · credits 95% left');
	const live = JSON.stringify({ context_window: { used_percentage: 8 }, rate_limits: { five_hour: { used_percentage: 20 } } });
	assert.equal(runStatusline(['-', '--left'], live), 'Claude session 80% left · context 92% left');
	const reply = lib.handleMcpMessage({ id: 1, method: 'tools/call',
		params: { name: 'get_statusline', arguments: { left: true, tightest: true } } }, { usage });
	assert.equal(reply.result.content[0].text, 'Claude session 27% left');
	const full = { usage: { five_hour: { utilization: 100, resets_at: iso(now + 3600000) },
		seven_day: { utilization: 100, resets_at: iso(now + 26 * 3600000) } } };
	assert.equal(lib.usageSummary(full, now).binding.key, 'seven_day');
	assert.equal(lib.statuslineText(full, { nowMs: now, tightest: true }), 'Claude weekly 100%');
});

test('both windows used up: the badge names the one that resets last', () => {
	const at = (session, weekly) => ({ five_hour: { utilization: 100, resets_at: iso(Date.now() + session * 3600000) },
		seven_day: { utilization: 100, resets_at: iso(Date.now() + weekly * 3600000) } });
	assert.equal(s.bindingUsage(at(2, 50)).key, 'seven_day');
	assert.equal(s.badgeText(at(2, 50)), 'W0');
	assert.equal(s.bindingUsage(at(4, 1)).key, 'five_hour');
	// Below the cap a tie still goes to the session.
	assert.equal(s.bindingUsage({ five_hour: { utilization: 60 }, seven_day: { utilization: 60 } }).key, 'five_hour');
});

test('in-page: each tooltip warns about its own window, not just the tightest', () => {
	const ui = makeUi();
	ui.setUsage({
		five_hour: { utilization: 60, resets_at: iso(Date.now() + 3600000), window_hours: 5 }, // on track
		seven_day: { utilization: 50, resets_at: iso(Date.now() + 120 * 3600000), window_hours: 168 }
	}, Date.now());
	assert.ok(ui.paceSpan.classList.contains('cc-hidden'));
	assert.doesNotMatch(ui.sessionTooltip.textContent, /May run out/);
	assert.match(ui.weeklyTooltip.textContent, /\n▲ May run out in ~/);
	ui.applySettings({ showPace: false });
	assert.doesNotMatch(ui.weeklyTooltip.textContent, /May run out/);
});

test('companion: each snapshot problem has its own message, without the home path', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'cc-snap-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
	const problem = (path) => lib.readSnapshot(path).problem;
	assert.match(problem(join(dir, 'none.json')), /^No snapshot at /);
	assert.match(problem(file('cut.json', '{"usage":')), /not valid JSON/);
	assert.match(problem(file('text.json', '"hi"')), /not valid JSON/);
	assert.match(problem(file('big.json', ' '.repeat(5 * 1024 * 1024 + 1))), /over 5 MB/);
	assert.match(problem(dir), /could not be read/);
	assert.match(problem(join(homedir(), 'cc-no-such-file.json')), /at ~.cc-no-such-file\.json\.$/);
	const good = file('good.json', '{"usage":{"five_hour":{"utilization":5}}}');
	assert.deepEqual(lib.readSnapshot(good), { snapshot: lib.loadSnapshot(good), problem: null });

	const missing = lib.usageSummary(null, now, problem(join(dir, 'none.json'))).message;
	assert.match(missing, /^No snapshot at .*~\/\.claude-counter\/snapshot\.json.*CC_SNAPSHOT_FILE/);
	assert.match(lib.usageSummary({ settings: {} }, now).message, /has no usage numbers/);
});

test('companion: the three files work on their own, and say why there is no usage', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'cc-alone-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const f of ['lib.mjs', 'statusline.mjs', 'mcp-server.mjs']) {
		assert.ok(read('companion/README.md').includes(f), f);
		copyFileSync(new URL(`../companion/${f}`, import.meta.url), join(dir, f));
	}
	const run = (script, input = '') => spawnSync(process.execPath, [join(dir, script), join(dir, 'none.json')], { input, encoding: 'utf8' });
	const line = run('statusline.mjs');
	assert.equal(line.stdout, 'Claude usage unknown\n');
	assert.match(line.stderr, /^No snapshot at /);
	const call = run('mcp-server.mjs', `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_usage' } })}\n`);
	assert.match(JSON.parse(JSON.parse(call.stdout).result.content[0].text).message, /^No snapshot at /);
});

test('companion: initialize agrees only to versions the server speaks; batches work', () => {
	const ask = (protocolVersion) => lib.handleMcpMessage({ id: 1, method: 'initialize', params: { protocolVersion } }, null).result.protocolVersion;
	for (const version of lib.MCP_VERSIONS) assert.equal(ask(version), version);
	for (const version of ['2099-01-01', undefined, 7]) assert.equal(ask(version), lib.MCP_VERSIONS[0]);
	const batch = [{ id: 1, method: 'ping' }, { method: 'notifications/initialized' }, null, [], { id: 2, method: 'ping' }];
	assert.deepEqual(lib.handleMcpMessage(batch, null).map((r) => r.id), [1, 2]);
	assert.equal(lib.handleMcpMessage([{ method: 'notifications/initialized' }], null), null);
});
