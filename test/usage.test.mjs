import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import './helpers/fixed-clock.mjs';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
require('../src/shared/transfer.js');

const usage = (session, weekly) => ({
	five_hour: session === null ? null : { utilization: session, resets_at: null },
	seven_day: weekly === null ? null : { utilization: weekly, resets_at: null }
});

test('normalizeSettings fills defaults and ignores junk', () => {
	assert.deepEqual(shared.normalizeSettings(null), { ...shared.DEFAULT_SETTINGS });
	assert.equal(shared.normalizeSettings({ showBadge: false, alerts: 'yes' }).showBadge, false);
	assert.equal(shared.normalizeSettings({ alerts: 'yes' }).alerts, false);
});

test('i18n: missing keys, locales and values have a fallback', () => {
	const { t, tf, tokensLabel, resolveLocale } = shared;
	assert.equal(t('session', 'xx'), t('session', 'en'));
	assert.equal(t('session'), t('session', 'en'));
	assert.equal(t('noSuchKey', 'de'), 'noSuchKey');
	assert.equal(tf('minutesAgo', 'en', { n: 5 }), '5m ago');
	assert.equal(tf('minutesAgo', 'en', { n: null }), 'm ago');
	assert.equal(tf('minutesAgo', 'en', null), '{n}m ago');
	assert.equal(tf('justNow'), 'just now');
	assert.equal(tokensLabel(null), '');
	assert.equal(tokensLabel({ tier: 'measured', estimate: 1234 }, 'de'), '1.234 Tokens');
	assert.equal(tokensLabel({ tier: 'calibrated', low: 1000, high: 2000 }, 'de'), '≈1.000–2.000 Tokens');
	assert.equal(tokensLabel({ tier: 'rough', estimate: 7 }), '≈7 tokens (rough)');
	assert.equal(resolveLocale('pt_BR'), 'pt');
	assert.equal(resolveLocale('fr', 'auto'), 'fr');
	assert.equal(resolveLocale('fr', 'xx'), 'fr');
	assert.equal(resolveLocale(null), 'en');
});

test('bindingUsage picks the window closest to its cap', () => {
	assert.deepEqual(shared.bindingUsage(usage(40, 90)), { key: 'seven_day', pct: 90, label: 'weekly' });
	assert.deepEqual(shared.bindingUsage(usage(90, 40)), { key: 'five_hour', pct: 90, label: 'session' });
	assert.deepEqual(shared.bindingUsage(usage(50, null)), { key: 'five_hour', pct: 50, label: 'session' });
	assert.equal(shared.bindingUsage(null), null);
	assert.equal(shared.bindingUsage(usage(null, null)), null);
});

test('badge text is % left, marks weekly binding with W, respects toggle', () => {
	assert.equal(shared.badgeText(usage(73.4, 20)), '27');
	assert.equal(shared.badgeText(usage(20, 95.2)), 'W5');
	assert.equal(shared.badgeText(usage(73.4, 20), { usageDisplay: 'used' }), '73');
	assert.equal(shared.badgeText(usage(20, 95), { showBadge: false }), '');
	assert.equal(shared.badgeText(null), '');
});

test('badge color: one accent, red only under 10% left', () => {
	assert.equal(shared.badgeColor(usage(10, 10)), '#a34a2c');
	assert.equal(shared.badgeColor(usage(73, 10)), '#a34a2c'); // 27% left: still accent
	assert.equal(shared.badgeColor(usage(90, 10)), '#a34a2c'); // exactly 10% left: not red
	assert.equal(shared.badgeColor(usage(10, 91)), '#b3261e'); // 9% left: red
	assert.equal(shared.badgeColor(null), '#6b7280');
});

test('severityFor + paceVerdict: plain, quantified, one status system', () => {
	assert.equal(shared.severityFor(41, { status: 'under' }), 'ok');
	assert.equal(shared.severityFor(41, { status: 'over' }), 'watch');
	assert.equal(shared.severityFor(73.4, { status: 'under' }), 'watch');
	assert.equal(shared.severityFor(85, { status: 'over', willHitLimit: true }), 'risk');
	assert.equal(shared.severityFor(95, null), 'risk');
	assert.equal(shared.severityFor(100, null), 'limit');
	assert.equal(shared.severityFor(null, null), null);
	const now = 1_700_000_000_000;
	const v = (pace) => shared.paceVerdict({ pct: 50, expectedPct: 50, ...pace }, now);
	// "Ahead" is gone: on track with spare time, or burning too fast
	// with time until the limit. Both quantified, neither ambiguous.
	assert.deepEqual(v({ status: 'under', timeOverMs: -16 * 60000 }),
		{ key: 'on-track', label: 'On track · 16m to spare', shape: '●' });
	assert.deepEqual(v({ status: 'on' }), { key: 'on-track', label: 'On track', shape: '●' });
	assert.deepEqual(v({ status: 'over', etaToLimitMs: now + 40 * 60000 }),
		{ key: 'burning', label: 'Burning too fast · runs out in ~40m', shape: '▲' });
	assert.equal(v({ status: 'over', pct: 100 }).label, 'Limit reached');
	assert.equal(shared.paceVerdict({ status: 'unknown', pct: 50, expectedPct: null }), null);
	assert.equal(shared.paceVerdict(null), null);
	// Short verdict integrated in the popup reset line.
	assert.equal(shared.paceVerdictShort({ status: 'under', pct: 73, expectedPct: 79 }), 'On pace');
	assert.equal(shared.paceVerdictShort({ status: 'on', pct: 50, expectedPct: 50 }), 'On pace');
	assert.equal(shared.paceVerdictShort({ status: 'over', pct: 73, expectedPct: 50 }), 'Burning too fast');
	assert.equal(shared.paceVerdictShort({ status: 'over', pct: 100, expectedPct: 50 }), 'Limit reached');
	assert.equal(shared.paceVerdictShort({ status: 'unknown', pct: 50, expectedPct: null }), null);
	assert.equal(shared.paceVerdictShort(null), null);
});

test('resetLabel: relative first, clock always (weekly gets its time)', () => {
	const now = new Date(2026, 11, 24, 1, 29).getTime(); // local Thu 1:29 AM
	assert.equal(shared.resetLabel(now + 64 * 60000, now), 'Resets in 1h 04m (2:33 AM)');
	assert.equal(shared.formatDurationPrecise(3 * 86400000 + 2 * 3600000), '3d 02h');
	assert.equal(shared.resetLabel(now + 74 * 3600000, now), 'Resets Sun in 3d (3:29 AM)');
	assert.match(shared.resetLabel(now + 20 * 3600000, now), /^Resets in 20h 00m \(9:29 PM\)$/);
	assert.match(shared.resetLabel(new Date(2026, 11, 24, 23, 0).getTime() + 2 * 3600000,
		new Date(2026, 11, 24, 23, 0).getTime()), /^Resets in 2h 00m \(tomorrow 1:00 AM\)$/);
	assert.equal(shared.resetLabel(now - 1000, now), 'Reset due · refresh');
	assert.equal(shared.resetLabel(null, now), '');
	assert.equal(shared.resetLabel({ resets_at: new Date(now + 3600000).toISOString() }, now),
		'Resets in 1h 00m (2:29 AM)');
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
	const on = { showSponsored: true };
	const sponsor = { enabled: true, text: 'Example' };
	const at = (pct, resetInMs) => ({ five_hour: { utilization: pct, resets_at: new Date(Date.now() + resetInMs).toISOString() }, seven_day: null });
	const full = at(100, 3600000);
	assert.equal(shared.shouldShowSponsored(full, on, sponsor), true);
	assert.equal(shared.shouldShowSponsored(at(99.9, 3600000), on, sponsor), false);
	assert.equal(shared.shouldShowSponsored(at(100, -1000), on, sponsor), false, 'limit already reset');
	assert.equal(shared.shouldShowSponsored(usage(100, 10), on, sponsor), false, 'reset unknown');
	assert.equal(shared.shouldShowSponsored({ buckets: [{ pct: 100, resets_at: full.five_hour.resets_at }] }, on, sponsor), true);
	assert.equal(shared.shouldShowSponsored(full, null, sponsor), false);
	assert.equal(shared.shouldShowSponsored(full, { ...on, sponsoredDismissed: true }, sponsor), false);
	// Shipped config is disabled: placeholder never renders for users.
	assert.equal(shared.SPONSORED.enabled, false);
	assert.equal(shared.shouldShowSponsored(full, on), false);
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

const H = 3600_000;
const iso = (ms) => new Date(ms).toISOString();

test('formatDurationMs renders compact durations', () => {
	assert.equal(shared.formatDurationMs(30_000), '30s');
	assert.equal(shared.formatDurationMs(45 * 60_000), '45m');
	assert.equal(shared.formatDurationMs(3 * H + 20 * 60_000), '3h 20m');
	assert.equal(shared.formatDurationMs(29 * H), '1d 5h');
	assert.equal(shared.formatDurationMs(-2 * H), '-2h');
	assert.equal(shared.formatDurationMs(null), '');
});

test('parseUsageEndpoint handles percent shape, aliases, free-plan nulls', () => {
	const now = Date.now();
	const parsed = shared.parseUsageEndpoint({
		five_hour: { utilization: 73.4, resets_at: iso(now + H) },
		seven_day: { utilization: 41.2, resets_at: (now + 72 * H) / 1000 }
	});
	assert.equal(parsed.five_hour.utilization, 73.4);
	assert.equal(parsed.five_hour.window_hours, 5);
	assert.equal(parsed.seven_day.window_hours, 168);
	assert.equal(shared.classifyUsage({}, parsed), 'ok');
	// Free plan: windows present but null -> no-limits, never fake zeros.
	const free = { five_hour: null, seven_day: null };
	assert.equal(shared.parseUsageEndpoint(free), null);
	assert.equal(shared.classifyUsage(free, null), 'no-limits');
	assert.equal(shared.classifyUsage(null, null), 'unknown');
	assert.equal(shared.classifyUsage({ unrelated: 1 }, null), 'unknown');
	// Clamps and junk.
	assert.equal(shared.parseUsageEndpoint({ five_hour: { utilization: 140 } }).five_hour.utilization, 100);
	assert.equal(shared.parseUsageEndpoint({ five_hour: { utilization: 'x' } }), null);
});

test('parseMessageLimit scales fractions and second timestamps', () => {
	const now = Date.now();
	const parsed = shared.parseMessageLimit({
		windows: {
			'5h': { utilization: 0.734, resets_at: (now + H) / 1000 },
			'7d': { utilization: 0.412, resets_at: now + 72 * H }
		}
	});
	assert.ok(Math.abs(parsed.five_hour.utilization - 73.4) < 1e-9);
	assert.ok(Math.abs(parsed.seven_day.utilization - 41.2) < 1e-9);
	assert.equal(shared.parseMessageLimit({ windows: { '5h': null, '7d': null } }), null);
	// Top level, as the bridge and validator accept it. Still a fraction.
	assert.equal(shared.parseMessageLimit({ five_hour: { utilization: 0.5 } }).five_hour.utilization, 50);
	// "No limits" has to be stated; unreadable is not the same.
	assert.equal(shared.classifyUsage({ five_hour: null, limits: [] }, null), 'no-limits');
	for (const raw of [{ windows: {} }, { five_hour: { used: 1 } }, { five_hour: null, limits: [{ odd: 1 }] }]) {
		assert.equal(shared.classifyUsage(raw, null), 'unknown');
	}
});

test('paceForWindow: over pace, projection, ETA, time-over', () => {
	const now = 1_700_000_000_000;
	// Weekly window half elapsed (84h of 168h), 80% used: 30pt over.
	const pace = shared.paceForWindow(
		{ utilization: 80, resets_at: iso(now + 84 * H), window_hours: 168 }, now);
	assert.equal(pace.status, 'over');
	assert.ok(Math.abs(pace.expectedPct - 50) < 1e-9);
	assert.ok(Math.abs(pace.deltaPct - 30) < 1e-9);
	assert.equal(shared.formatDurationMs(pace.timeOverMs), '2d 2h');
	assert.ok(pace.projectedPct > 100);
	assert.equal(pace.willHitLimit, true);
	assert.ok(pace.etaToLimitMs < pace.resetMs);
	// Under pace.
	const under = shared.paceForWindow(
		{ utilization: 20, resets_at: iso(now + 84 * H), window_hours: 168 }, now);
	assert.equal(under.status, 'under');
	assert.equal(under.willHitLimit, false);
	assert.match(shared.paceText(under, now), /On track — .* to spare/);
	// No reset time -> unknown, no crash. At limit -> limit reached.
	assert.equal(shared.paceForWindow({ utilization: 50, resets_at: null }, now).status, 'unknown');
	assert.equal(shared.paceText(shared.paceForWindow(
		{ utilization: 100, resets_at: iso(now + H), window_hours: 5 }, now), now), 'Limit reached');
	assert.equal(shared.paceForWindow(null, now), null);
});

test('history append throttles, caps, and exports CSV/JSON', () => {
	const t0 = 1_700_000_000_000;
	let h = shared.appendHistory([], usage(10, 5), t0);
	assert.equal(h.length, 1);
	// 1 min later, no movement: skipped.
	h = shared.appendHistory(h, usage(10.1, 5), t0 + 60_000);
	assert.equal(h.length, 1);
	// 1 min later, big jump: recorded.
	h = shared.appendHistory(h, usage(25, 8), t0 + 120_000);
	assert.equal(h.length, 2);
	// 10 min later, small move: recorded (interval elapsed).
	h = shared.appendHistory(h, usage(26, 8), t0 + 12 * 60_000);
	assert.equal(h.length, 3);
	// Null usage records nothing; junk history normalizes away.
	assert.equal(shared.appendHistory(h, usage(null, null), t0 + H).length, 3);
	assert.deepEqual(shared.normalizeHistory([{ t: 'x' }, null, { t: 1 }]), []);
	const csv = shared.historyToCsv(h);
	assert.match(csv, /^timestamp_iso,session_pct,weekly_pct,model,context_tokens,cache_warm,effort\n/);
	assert.match(csv, /25\.00,8\.00/);
	const json = JSON.parse(shared.historyToJson(h));
	assert.equal(json.points.length, 3);
	assert.equal(json.points[1].session_pct, 25);
	const trend = shared.trendSummary(h, t0 + 25 * H);
	assert.equal(trend.points, 3);
	assert.equal(trend.session.length, 3);
});

test('conversationToMarkdown exports current branch, omits thinking', () => {
	const conv = {
		name: 'My Chat!',
		current_leaf_message_uuid: 'b',
		chat_messages: [
			{ uuid: 'a', parent_message_uuid: null, sender: 'human', content: [{ type: 'text', text: 'Hello' }] },
			{ uuid: 'x', parent_message_uuid: 'a', sender: 'assistant', content: [{ type: 'text', text: 'Old branch' }] },
			{ uuid: 'b', parent_message_uuid: 'a', sender: 'assistant', content: [
				{ type: 'thinking', text: 'secret reasoning' },
				{ type: 'text', text: 'Hi there' },
				{ type: 'tool_use', name: 'search', input: { q: 'x' } }
			], attachments: [{ file_name: 'notes.pdf' }] }
		]
	};
	const md = shared.conversationToMarkdown(conv, { exportedAt: new Date(0) });
	assert.match(md, /^# My Chat!/);
	assert.match(md, /## Human\n\nHello/);
	assert.match(md, /Hi there/);
	assert.doesNotMatch(md, /secret reasoning|Old branch/);
	assert.match(md, /notes\.pdf/);
	assert.equal(shared.exportFilename('My Chat!', 'md'), 'my-chat.md');
	assert.equal(shared.exportFilename('', 'csv'), 'claude-conversation.csv');
});

test('i18n scaffold falls back to English then key', () => {
	assert.equal(shared.t('session'), 'Session (5h)');
	assert.equal(shared.t('session', 'fr'), 'Session (5 h)');
	assert.equal(shared.t('session', 'xx'), 'Session (5h)');
	assert.equal(shared.t('nope'), 'nope');
});
