import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import './helpers/fixed-clock.mjs';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
const s = require('../src/shared/reliability.js');

const usage = (session, weekly, resetMs = null) => ({
	five_hour: session === null ? null : { utilization: session, resets_at: resetMs ? new Date(resetMs).toISOString() : null, window_hours: 5 },
	seven_day: weekly === null ? null : { utilization: weekly, resets_at: resetMs ? new Date(resetMs).toISOString() : null, window_hours: 168 }
});

test('snapshot contract: failed/zero refresh never overwrites good reading', () => {
	const now = 1_800_000_000_000;
	const good = s.makeSnapshot({ usage: usage(73, 41, now + 3600000), source: 'usage', orgId: 'org-a', nowMs: now });
	assert.equal(good.fetchedAt, now);
	assert.equal(good.source, 'usage');
	assert.equal(good.orgId, 'org-a');
	// Empty/failed refresh keeps usage, advances fetchedAt only.
	const failed = s.mergeSnapshot(good, s.makeSnapshot({ usage: null, state: 'error', nowMs: now + 60000 }), now + 60000);
	assert.equal(failed.usage.five_hour.utilization, 73);
	assert.equal(failed.fetchedAt, now + 60000);
	assert.equal(failed.updatedAt, now);
	// All-zero before reset is rejected; after reset it is genuine.
	const zero = s.makeSnapshot({ usage: usage(0, 0, now + 3600000), nowMs: now + 60000 });
	assert.equal(s.mergeSnapshot(good, zero, now + 60000).usage.five_hour.utilization, 73);
	assert.equal(s.mergeSnapshot(good, zero, now + 7200000).usage.five_hour.utilization, 0);
	// An early reset is accepted only once the caller confirmed it.
	assert.equal(s.mergeSnapshot(good, zero, now + 60000, { zeroConfirmed: true }), zero);
	// Explicit no-limits (free plan) is a real state, accepted.
	const free = s.makeSnapshot({ usage: null, state: 'no-limits', nowMs: now + 60000 });
	assert.equal(s.mergeSnapshot(good, free, now + 60000).state, 'no-limits');
	// Org switch always wins.
	const other = s.makeSnapshot({ usage: usage(5, 5), orgId: 'org-b', nowMs: now + 60000 });
	assert.equal(s.mergeSnapshot(good, other, now + 60000).usage.five_hour.utilization, 5);
	assert.ok(s.snapshotStaleInfo(good, now + 3600000).stale);
});

test('retry backoff: exponential, jittered, Retry-After wins, 4xx no retry', () => {
	assert.equal(s.isRetryableStatus(429), true);
	assert.equal(s.isRetryableStatus(503), true);
	assert.equal(s.isRetryableStatus(404), false);
	const lo = s.retryDelayMs(1, { status: 429, rand: () => 0 });
	const hi = s.retryDelayMs(1, { status: 429, rand: () => 1 });
	assert.equal(lo, 15000);
	assert.equal(hi, 30000);
	assert.ok(s.retryDelayMs(3, { status: 500, rand: () => 0 }) > hi);
	assert.ok(s.retryDelayMs(20, { status: 500, rand: () => 1 }) <= 30 * 60000);
	assert.equal(s.retryDelayMs(1, { status: 429, retryAfterSec: 600, rand: () => 0 }), 600000);
	// Longer than an hour is honoured too, up to a day.
	assert.equal(s.retryDelayMs(1, { status: 429, retryAfterSec: 3 * 3600 }), 3 * 3600000);
	assert.equal(s.retryDelayMs(1, { status: 429, retryAfterSec: 1e9 }), s.MAX_RETRY_MS);
	assert.equal(s.retryDelayMs(1, { status: 404 }), 0);
	assert.equal(s.retryDelayMs(0, { status: 429 }), 0);
});

test('free-plan defensive parsing: limit-refused bodies and compressed frames', () => {
	assert.equal(s.parseLimitRefused({ error: { type: 'rate_limit_error', message: 'slow down' } }, 429).refused, true);
	assert.equal(s.parseLimitRefused({ error: { message: 'Usage limit reached. Try again in 2 hours.' } }).refused, true);
	assert.ok(s.parseLimitRefused({ error: { message: 'Try again in 30 minutes' } }).resetsAtMs > Date.now());
	assert.equal(s.parseLimitRefused({ five_hour: null }, 200).refused, false);
	assert.equal(s.parseLimitRefused(null, 200).refused, false);
	// Compressed stream frames expand to parseable limits.
	const frame = s.extractStreamLimit({ t: 'ml', ml: { windows: { '5h': { utilization: 0.5, resets_at: null } } } });
	assert.equal(s.parseMessageLimit(frame).five_hour.utilization, 50);
	const bare = s.extractStreamLimit({ limits: [{ type: 'five_hour', utilization: 0.25 }] });
	assert.equal(s.parseMessageLimit(bare).five_hour.utilization, 25);
	assert.equal(s.extractStreamLimit({ type: 'ping' }), null);
	assert.equal(s.extractStreamLimit(null), null);
	// Free-plan floor: drop within same window is held until reset.
	const reset = Date.now() + 3600000;
	const prev = usage(60, 30, reset);
	const next = usage(10, 30, reset);
	assert.equal(s.applyUsageFloor(prev, next, { apply: true }).five_hour.utilization, 60);
	assert.equal(s.applyUsageFloor(prev, next, { apply: false }).five_hour.utilization, 10);
	assert.equal(s.applyUsageFloor(prev, next, { apply: true, nowMs: reset + 1000 }).five_hour.utilization, 10);
});

test('limit-refused: details packed as JSON in the message are read', () => {
	const at = Math.floor(Date.now() / 1000) + 3600;
	const packed = (details) => ({ type: 'error', error: { type: 'rate_limit_error', message: JSON.stringify(details) } });
	for (const resetsAt of [at, String(at)]) {
		assert.deepEqual(s.parseLimitRefused(packed({ type: 'exceeded_limit', resetsAt }), 429),
			{ refused: true, resetsAtMs: at * 1000, message: null });
	}
	assert.equal(s.parseLimitRefused({ message: JSON.stringify({ type: 'exceeded_limit' }) }).refused, true);
	// An unreadable first field does not hide a readable one.
	assert.equal(s.parseLimitRefused({ error: { type: 'rate_limit_error', resets_at: 'junk', reset_at: at } }).resetsAtMs, at * 1000);
	assert.ok(s.parseLimitRefused({ error: { type: 'rate_limit_error', retry_after: '60' } }).resetsAtMs > Date.now());
	for (const message of ['{', '{"a":', '{}', `{"x":"${'y'.repeat(5000)}"}`]) {
		assert.equal(s.parseLimitRefused({ error: { type: 'rate_limit_error', message } }).resetsAtMs, null);
	}
});

test('limit-refused: an outage that says "try again" is not a usage limit', () => {
	const message = 'Something went wrong. Please try again in 2 minutes';
	assert.equal(s.parseLimitRefused({ error: { type: 'api_error', message } }).refused, false);
	assert.equal(s.parseLimitRefused({ error: { type: 'overloaded_error', message } }).refused, false);
	assert.equal(s.parseLimitRefused({ error: { message } }, 503).refused, false);
	assert.equal(s.parseLimitRefused({ error: { message: 'Usage limit reached' } }, 503).refused, true);
});

test('stream frames: short window keys expand wherever the windows sit', () => {
	const at = Math.floor(Date.now() / 1000) + 3600;
	const windows = { '5h': { u: 0.5, r: at }, '7d': { utilization: 0.2, resets_at: at } };
	for (const frame of [{ windows }, { ml: { windows } }, { w: windows }]) {
		const parsed = s.parseMessageLimit(s.extractStreamLimit(frame));
		assert.equal(parsed.five_hour.utilization, 50);
		assert.equal(Date.parse(parsed.five_hour.resets_at), at * 1000);
		assert.equal(parsed.seven_day.utilization, 20);
	}
	assert.equal(s.extractStreamLimit({ windows, plan: 'pro' }).plan, 'pro');
	assert.doesNotThrow(() => s.extractStreamLimit({ windows: { '5h': null, '7d': 3 } }));
});

test('history compaction: material only, downsample, byte cap', () => {
	const now = 1_800_000_000_000;
	const D = 86400000;
	const pts = [];
	// 40 days of hourly points with tiny moves.
	for (let i = 0; i < 40 * 24; i++) {
		pts.push({ t: now - 40 * D + i * 3600000, session: 10 + (i % 50) * 0.1, weekly: 20 });
	}
	// Recent dense immaterial points collapse.
	for (let i = 0; i < 100; i++) pts.push({ t: now - 3600000 + i * 30000, session: 50, weekly: 20 });
	pts.push({ t: now, session: 55, weekly: 21 });
	const out = s.compactHistory(pts, now);
	assert.ok(out.length < pts.length / 3, `compacted ${pts.length} -> ${out.length}`);
	assert.equal(out[out.length - 1].session, 55); // newest kept
	// >30d old: at most ~1/day (+boundary), >7d: at most ~1/hour.
	const old = out.filter((p) => now - p.t > 30 * D);
	assert.ok(old.length <= 12, `daily bucket count ${old.length}`);
	// Byte cap prunes oldest, keeps newest.
	const capped = s.compactHistory(pts, now, 2000);
	assert.ok(JSON.stringify(capped).length <= 2000 || capped.length === 1);
	assert.equal(capped[capped.length - 1].t, now);
	// appendHistory compacts too and still throttles immaterial points.
	const appended = s.appendHistory(out, usage(55.1, 21), now + 60000);
	assert.equal(appended.length, out.length);
});

test('Pacific peak model: weekday 5-11 PT, warn-before, hidden for no-5h/Ultra/off', () => {
	// 2026-12-23 is a Wednesday. 14:00 UTC = 06:00 PST (peak).
	const peakMs = Date.UTC(2026, 11, 23, 14, 0);
	const info = s.pacificPeakInfo(peakMs, {}, usage(50, 50));
	assert.equal(info.isPeak, true);
	assert.equal(info.zone, 'America/Los_Angeles');
	assert.match(info.label, /heuristic/);
	assert.match(info.deferAdvice, /deferring/);
	// 12:30 UTC = 04:30 PST: warn before peak.
	const warn = s.pacificPeakInfo(Date.UTC(2026, 11, 23, 12, 30), {}, usage(50, 50));
	assert.equal(warn.isPeak, false);
	assert.equal(warn.warnBeforePeak, true);
	// Saturday 2026-12-26 14:00 UTC: no peak.
	assert.equal(s.pacificPeakInfo(Date.UTC(2026, 11, 26, 14, 0), {}, usage(50, 50)).isPeak, false);
	// Summer DST: 2026-07-01 (Wed) 13:00 UTC = 06:00 PDT peak.
	assert.equal(s.pacificPeakInfo(Date.UTC(2026, 6, 1, 13, 0), {}, usage(50, 50)).isPeak, true);
	// Hidden: no-5h plan, Ultra, off, showPeak false.
	assert.equal(s.pacificPeakInfo(peakMs, {}, usage(null, 50)), null);
	assert.equal(s.pacificPeakInfo(peakMs, {}, { ...usage(50, 50), plan: 'Ultra' }), null);
	assert.equal(s.pacificPeakInfo(peakMs, { peakMode: 'off' }, usage(50, 50)), null);
	assert.equal(s.pacificPeakInfo(peakMs, { showPeak: false }, usage(50, 50)), null);
	// User override hours in Pacific mode.
	assert.equal(s.pacificPeakInfo(peakMs, { peakStartHour: 7, peakEndHour: 9 }, usage(50, 50)).isPeak, false);
});

test('working-hours pace excludes weekends and off-hours', () => {
	// Weekly window Mon 2026-12-21 00:00 local -> Mon 12-28 00:00.
	// At Fri 12-25 17:00 local with 9-17 weekdays, elapsed working
	// time is 5 days * 8h = 40h of 40h total => expected 100%.
	const start = new Date(2026, 11, 21, 0, 0).getTime();
	const reset = start + 7 * 86400000;
	const fri17 = new Date(2026, 11, 25, 17, 0).getTime();
	const w = { utilization: 50, resets_at: new Date(reset).toISOString(), window_hours: 168 };
	const pace = s.workingPace(w, fri17, {});
	assert.ok(Math.abs(pace.expectedPct - 100) < 1, `expected ~100 got ${pace.expectedPct}`);
	assert.equal(pace.status, 'under');
	assert.ok(pace.timeAheadMs < 0); // behind pace
	// Half-way through working week (Wed 13:00 = 20h/40h) at 50%: on pace.
	const wed13 = new Date(2026, 11, 23, 13, 0).getTime();
	const mid = s.workingPace(w, wed13, {});
	assert.ok(Math.abs(mid.expectedPct - 50) < 2, `expected ~50 got ${mid.expectedPct}`);
	assert.ok(Math.abs(mid.catchUpMultiplier - 1) < 0.1);
	// Over pace needs catch-up < 1 (slow down to finish at cap).
	const over = s.workingPace({ ...w, utilization: 90 }, wed13, {});
	assert.equal(over.status, 'over');
	assert.ok(over.catchUpMultiplier < 1);
	assert.equal(s.workingPace(null, wed13, {}), null);
	assert.equal(s.workingPace({ utilization: 10, resets_at: null }, wed13, {}), null);
});

test('queue-at-reset reminder: notify once per reset, local only', () => {
	const now = 1_800_000_000_000;
	const u = usage(100, 80, now + 3600000);
	const settings = { queueReminder: true };
	const armed = s.queueReminderState(u, settings, null, now);
	assert.equal(armed.shouldNotify, false);
	assert.equal(armed.armed.resetMs, now + 3600000);
	const due = s.queueReminderState(usage(0, 80, now + 5 * 3600000), settings, armed.armed, now + 3600000);
	assert.equal(due.shouldNotify, true);
	// Same reset does not notify twice.
	const again = s.queueReminderState(usage(0, 80, now + 5 * 3600000), settings, due.armed, now + 3600000);
	assert.equal(again.shouldNotify, false);
	assert.equal(s.queueReminderState(u, { queueReminder: false }, null, now).armed, null);
});

test('tick scheduling: second-aligned near a reset, else by the minute or cache text, paused hidden', () => {
	const now = 1_800_000_000_500;
	assert.equal(s.nextTickDelayMs({ nowMs: now, hidden: true }), null);
	// The cache timer reads in whole minutes: next wake is its next change.
	assert.equal(s.nextTickDelayMs({ nowMs: now, cacheUntilMs: now + 130000 }), 10000);
	assert.equal(s.nextTickDelayMs({ nowMs: now, cacheUntilMs: now + 120000 }), 59500);
	assert.equal(s.nextTickDelayMs({ nowMs: now, cacheUntilMs: now + 3000 }), 3000);
	assert.equal(s.nextTickDelayMs({ nowMs: now, cacheUntilMs: now - 1 }), 59500);
	assert.equal(s.nextTickDelayMs({ nowMs: now, resetMsList: [now + 30000] }), 500);
	assert.equal(s.nextTickDelayMs({ nowMs: now, resetMsList: [now + 3600000] }), 59500);
});

test('bridge boundary validation', () => {
	assert.equal(s.validateBridgeRequest({ cc: 'ClaudeCounter', type: 'cc:request', requestId: '1', kind: 'usage', payload: { orgId: 'abc-123' } }).ok, true);
	assert.equal(s.validateBridgeRequest({ cc: 'ClaudeCounter', type: 'cc:request', requestId: '1', kind: 'usage', payload: { orgId: '../etc' } }).ok, false);
	assert.equal(s.validateBridgeRequest({ cc: 'Evil', type: 'cc:request', requestId: '1', kind: 'usage', payload: {} }).ok, false);
	assert.equal(s.validateBridgeRequest({ cc: 'ClaudeCounter', type: 'cc:request', requestId: '1', kind: 'eval', payload: {} }).ok, false);
	assert.equal(s.validateBridgeRequest(null).ok, false);
	assert.equal(s.validateBridgeRequest({ cc: 'ClaudeCounter', type: 'cc:request', requestId: '1', kind: 'hash', payload: { text: 'x' } }).ok, false);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:message_limit', payload: {} }).ok, false);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:message_limit', payload: { five_hour: { utilization: 0.5 } } }).ok, true);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:conversation', payload: { orgId: '../x', conversationId: 'c1', data: {} } }).ok, false);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:measured_usage', payload: { input_tokens: 1e12 } }).ok, false);
	assert.equal(s.validateBridgeRequest({ cc: 'ClaudeCounter', type: 'cc:request', requestId: '1', kind: 'ping', payload: {} }).ok, true);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:response', requestId: '1', ok: true }).ok, true);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:response', requestId: '1', ok: 'yes' }).ok, false);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:unknown', payload: {} }).ok, false);
	assert.equal(s.validateBridgeEvent({ cc: 'ClaudeCounter', type: 'cc:message_limit', payload: 'x' }).ok, false);
});

test('settings: new keys normalize, junk rejected', () => {
	const out = s.normalizeSettings({ peakMode: 'bogus', workStartHour: 99, queueReminder: 'yes', showPeak: false });
	assert.equal(out.peakMode, 'pacific');
	assert.equal(out.workStartHour, 9);
	assert.equal(out.queueReminder, false);
	assert.equal(out.showPeak, false);
	assert.equal(s.normalizeSettings({ peakMode: 'local', workWeekends: true }).peakMode, 'local');
});

test('zero reading: judged per used window, not by the latest reset', () => {
	const now = Date.now();
	const win = (utilization, resetMs) => ({ utilization, resets_at: resetMs ? new Date(resetMs).toISOString() : null });
	const snap = (five, seven, nowMs, extra = {}) => s.makeSnapshot({ usage: { five_hour: five, seven_day: seven, ...extra }, nowMs });
	const accepted = (prev, at) => {
		const next = snap(win(0, null), win(0, null), at);
		return s.mergeSnapshot(prev, next, at) === next;
	};
	const H = 3600000;
	// Session reset with an unused week: no wait for the weekly reset.
	const light = snap(win(3, now + H), win(0, now + 100 * H), now);
	assert.equal(accepted(light, now + H / 2), false);
	assert.equal(accepted(light, now + 2 * H), true);
	// A used week still blocks zeros until its own reset.
	assert.equal(accepted(snap(win(3, now + H), win(9, now + 100 * H), now), now + 2 * H), false);
	// So does a used model bucket.
	const bucket = { buckets: [{ key: 'seven_day_opus', pct: 30, resets_at: new Date(now + 100 * H).toISOString() }] };
	assert.equal(accepted(snap(win(3, now + H), win(0, null), now, bucket), now + 2 * H), false);
	// No reset time: the window's length decides, instead of never.
	const undated = snap(win(5, null), null, now);
	assert.equal(accepted(undated, now + H), false);
	assert.equal(accepted(undated, now + 6 * H), true);
});

test('limit-refused: absurd retry hints yield no reset time', () => {
	for (const error of [{ type: 'rate_limit_error', retry_after: 1e308 },
		{ type: 'rate_limit_error', message: 'Try again in 99999999999999 hours' }]) {
		const out = s.parseLimitRefused({ error }, 429);
		assert.equal(out.refused, true);
		assert.equal(out.resetsAtMs, null);
	}
	assert.ok(s.parseLimitRefused({ error: { type: 'rate_limit_error', retry_after: 60 } }, 429).resetsAtMs > Date.now());
});
