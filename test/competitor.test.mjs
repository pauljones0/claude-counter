import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
require('../src/shared/reliability.js');
const s = require('../src/shared/storage.js');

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
	for (const file of ['core.js', 'usage.js', 'i18n.js', 'analytics.js', 'advanced.js', 'reliability.js', 'storage.js', 'events.js']) {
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
