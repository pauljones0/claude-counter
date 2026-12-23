import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/usage.js');

const usage = (session, weekly) => ({
	five_hour: session === null ? null : { utilization: session, resets_at: null },
	seven_day: weekly === null ? null : { utilization: weekly, resets_at: null }
});

test('normalizeSettings fills defaults and ignores junk', () => {
	assert.deepEqual(shared.normalizeSettings(null), { ...shared.DEFAULT_SETTINGS });
	assert.equal(shared.normalizeSettings({ showBadge: false, alerts: 'yes' }).showBadge, false);
	assert.equal(shared.normalizeSettings({ alerts: 'yes' }).alerts, false);
});

test('bindingUsage picks the window closest to its cap', () => {
	assert.deepEqual(shared.bindingUsage(usage(40, 90)), { key: 'seven_day', pct: 90 });
	assert.deepEqual(shared.bindingUsage(usage(90, 40)), { key: 'five_hour', pct: 90 });
	assert.deepEqual(shared.bindingUsage(usage(50, null)), { key: 'five_hour', pct: 50 });
	assert.equal(shared.bindingUsage(null), null);
	assert.equal(shared.bindingUsage(usage(null, null)), null);
});

test('badge text marks weekly binding with W and respects the toggle', () => {
	assert.equal(shared.badgeText(usage(73.4, 20)), '73');
	assert.equal(shared.badgeText(usage(20, 95.2)), 'W95');
	assert.equal(shared.badgeText(usage(20, 95), { showBadge: false }), '');
	assert.equal(shared.badgeText(null), '');
});

test('badge color escalates at 80 and 95', () => {
	assert.equal(shared.badgeColor(usage(10, 10)), '#2c84db');
	assert.equal(shared.badgeColor(usage(80, 10)), '#d97706');
	assert.equal(shared.badgeColor(usage(10, 99)), '#ce2029');
});

test('staleness and age formatting', () => {
	const now = 1_000_000_000;
	assert.equal(shared.isStale(now - 60_000, now), false);
	assert.equal(shared.isStale(now - shared.STALE_AFTER_MS - 1, now), true);
	assert.equal(shared.isStale(null, now), true);
	assert.equal(shared.formatAge(now - 30_000, now), 'just now');
	assert.equal(shared.formatAge(now - 5 * 60_000, now), '5m ago');
	assert.equal(shared.formatAge(now - 3 * 3600_000, now), '3h ago');
	assert.equal(shared.formatAge(null, now), 'never');
});

test('sponsored slot needs config, opt-in, and a reached limit', () => {
	const sponsor = { enabled: true, text: 'Example', url: null };
	assert.equal(shared.shouldShowSponsored(usage(100, 10), null, sponsor), true);
	assert.equal(shared.shouldShowSponsored(usage(99.9, 10), null, sponsor), false);
	assert.equal(shared.shouldShowSponsored(usage(100, 10), { showSponsored: false }, sponsor), false);
	assert.equal(shared.shouldShowSponsored(usage(100, 10), { sponsoredDismissed: true }, sponsor), false);
	// Shipped config is disabled: placeholder never renders for users.
	assert.equal(shared.SPONSORED.enabled, false);
	assert.equal(shared.shouldShowSponsored(usage(100, 100), null), false);
});

test('crossedThresholds fires once per crossing', () => {
	assert.deepEqual(shared.crossedThresholds(usage(70, 10), usage(85, 96)), [
		{ key: 'five_hour', threshold: 80, pct: 85 },
		{ key: 'seven_day', threshold: 80, pct: 96 },
		{ key: 'seven_day', threshold: 95, pct: 96 }
	]);
	assert.deepEqual(shared.crossedThresholds(usage(85, 96), usage(90, 97)), []);
	assert.deepEqual(shared.crossedThresholds(null, usage(50, 50)), []);
});
