import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ev = require('../src/shared/events.js');
const usage = require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/i18n-extension.js');

test('detectEvents: possible free reset before reset time', () => {
	const prev = { five_hour: { utilization: 90, resets_at: '2026-12-24T10:00:00Z' } };
	const curr = { five_hour: { utilization: 10, resets_at: '2026-12-24T10:00:00Z' } };
	const out = ev.detectEvents(prev, curr, Date.parse('2026-12-24T00:00:00Z'));
	assert.equal(out[0].kind, 'possible-free-reset');
});
test('detectEvents: limit hit, new model, 429 vs limit', () => {
	const prev = { seven_day: { utilization: 99, resets_at: '2026-12-28T00:00:00Z' }, limits: [] };
	const curr = { seven_day: { utilization: 100, resets_at: '2026-12-28T00:00:00Z' }, limits: [{ model: 'newmodel' }], error: { status: 429 } };
	const kinds = ev.detectEvents(prev, curr).map((e) => e.kind);
	assert.ok(kinds.includes('limit-hit') && kinds.includes('new-model-bucket') && kinds.includes('rate-limited'));
});
test('detectEvents: no false free-reset on normal rise', () => {
	assert.deepEqual(ev.detectEvents({ five_hour: { utilization: 10 } }, { five_hour: { utilization: 20 } }), []);
});
test('attributionSummary shares and concentration', () => {
	const s = ev.attributionSummary([{ label: 'opus', points: 80 }, { label: 'sonnet', points: 20 }]);
	assert.equal(s.top[0].share, 0.8); assert.match(s.text, /dominates/);
	assert.equal(ev.attributionSummary([]).total, 0);
});
test('resolveLocale + formatPct + language setting', () => {
	assert.equal(ev.resolveLocale('de-DE'), 'de');
	assert.equal(ev.resolveLocale('xx-YY'), 'en');
	assert.equal(ev.resolveLocale('de-DE', 'ja'), 'ja');
	assert.match(ev.formatPct(73.44, 'en'), /73\.4%/);
	assert.equal(usage.normalizeSettings({ language: 'fr' }).language, 'fr');
	assert.equal(usage.normalizeSettings({ language: 'xx' }).language, 'auto');
});
test('all locales have every en key; _locales complete', () => {
	const en = Object.keys(usage.STRINGS.en);
	for (const loc of ev.SUPPORTED_LOCALES) {
		for (const k of en) assert.ok(usage.STRINGS[loc][k], `${loc}.${k}`);
		const msgs = JSON.parse(readFileSync(new URL(`../_locales/${loc}/messages.json`, import.meta.url), 'utf8'));
		assert.ok(msgs.extensionName.message && msgs.extensionDescription.message.length <= 132, loc);
	}
});
test('perfBudget flags over-budget payload', () => {
	assert.equal(ev.perfBudget([{ name: 'a', bytes: 1000, ms: 1 }]).ok, true);
	assert.equal(ev.perfBudget([{ name: 'tok', bytes: 2000000, ms: 1 }]).ok, false);
});
test('smoke fixtures parse and classify without crash', () => {
	for (const f of readdirSync(new URL('./fixtures/', import.meta.url))) {
		const data = JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
		assert.doesNotThrow(() => { usage.classifyUsage?.(data, null); ev.detectEvents(data, data); });
	}
});
