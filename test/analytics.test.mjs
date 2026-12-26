import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
const s = require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
require('../src/shared/transfer.js');
const H = 3600000, D = 24 * H, now = Date.parse('2026-12-23T12:00:00Z');

test('buckets: per-model/credits/routines/plan parsed, absent stays absent', () => {
	const raw = {
		five_hour: { utilization: 40, resets_at: new Date(now + 2 * H).toISOString() },
		seven_day: { utilization: 50, resets_at: new Date(now + 3 * D).toISOString() },
		seven_day_opus: { utilization: 95, resets_at: new Date(now + 3 * D).toISOString() },
		extra_usage: { spent: 12, limit: 50, currency: 'usd' },
		routines: { used: 3, limit: 10 }, plan: 'Max 20x',
		organization: { name: 'Personal', uuid: 'org1' }
	};
	const u = s.parseUsageEndpoint(raw);
	assert.equal(u.buckets[0].label, 'Opus');
	assert.equal(u.credits.pct, 24);
	assert.equal(u.routines.pct, 30);
	assert.equal(u.plan, 'Max 20x');
	assert.equal('org' in u, false); // organization names are never kept
	assert.equal(s.bindingUsage(u).key, 'seven_day_opus'); // binding cap wins
	assert.equal(s.badgeText(u, {}), 'O5'); // Opus binds, % left
	assert.equal(s.parseUsageBuckets({ five_hour: { utilization: 1 } }), null);
	assert.ok(s.shouldPoll('credits', now - 31 * 60000, now));
	assert.ok(!s.shouldPoll('credits', now - 5 * 60000, now));
	assert.equal(s.backoffDelayMs(3), 120000);
	assert.ok(s.shouldClearOnAccountChange('a', 'b'));
	assert.ok(!s.shouldClearOnAccountChange(null, 'b'));
});

test('calibration tiers', () => {
	assert.equal(s.calibrateTokens({ measured: 1234 }).tier, 'measured');
	const c = s.calibrateTokens({ rawCount: 100000, model: 'claude-opus-4' });
	assert.equal(c.tier, 'calibrated');
	assert.ok(c.low < c.estimate && c.planning === c.high && c.high > 100000);
	assert.equal(s.calibrateTokens({ charCount: 3500 }).tier, 'fallback');
	assert.equal(s.measuredInputTokens({ usage: { input_tokens: 42 } }), 42);
});

test('composition, turns-to-full, compaction, tier', () => {
	const comp = s.contextComposition({ history: 100000, tools: 50000, files: 10000 }, 200000);
	assert.equal(comp.used, 160000); assert.equal(comp.level, 'red');
	assert.equal(comp.parts[0].pctOfUsed, 62.5);
	const turns = s.turnsToFull({ used: 160000, limit: 200000, growthPerTurn: [5000, 10000, 5000] });
	assert.equal(turns.turnsP50, 8);
	assert.ok(s.detectCompaction([{ content: [{ type: 'text', text: 'This session is being continued from a previous conversation...' }] }]).compacted);
	assert.equal(s.inferContextTier(250000), 1000000);
});

test('cache economics + api-equivalent cost', () => {
	const cache = s.cacheEconomics({ contextTokens: 150000, model: 'opus', cachedUntilMs: now + 30000, nowMs: now });
	assert.ok(Math.abs(cache.penaltyUsd - 0.72) < 1e-9 && cache.warn); // 150k x $4/M x (1.25 - 0.05)
	assert.ok(cache.coldUsd > cache.warmUsd * 10);
	const cost = s.apiEquivalentCost({ inputTokens: 100000, outputTokens: 10000, model: 'sonnet' });
	assert.ok(cost.usd > 0 && /not billed/.test(cost.label));
	// 1M context is billed at the standard rate; only Haiku 5.5 is tiered.
	const long = s.apiEquivalentCost({ inputTokens: 300000, model: 'sonnet' });
	assert.ok(!long.longContextTier && Math.abs(long.usd - 0.6) < 1e-9);
	const haiku = (inputTokens) => s.apiEquivalentCost({ inputTokens, model: 'claude-haiku-5-5' });
	assert.ok(Math.abs(haiku(100000).usd - 0.01) < 1e-9 && !haiku(100000).longContextTier);
	assert.ok(Math.abs(haiku(200000).usd - 0.1) < 1e-9 && haiku(200000).longContextTier);
});

test('pricing resolves the model version, flags unknown models', () => {
	const rate = (m) => { const p = s.pricingFor(m); return [p.input, p.output, Math.round(p.cacheRead * 1000) / 1000]; };
	assert.deepEqual(rate('claude-opus-5-6'), [4, 20, 0.2]);
	assert.deepEqual(rate('claude-opus-5'), [5, 25, 0.5]);
	assert.deepEqual(rate('claude-opus-4-5-20251101'), [5, 25, 0.5]);
	assert.deepEqual(rate('claude-opus-4-1-20250805'), [15, 75, 1.5]);
	assert.deepEqual(rate('claude-opus-4-20250514'), [15, 75, 1.5]);
	assert.deepEqual(rate('claude-sonnet-5'), [2, 10, 0.2]);
	assert.deepEqual(rate('claude-3-5-sonnet-20241022'), [3, 15, 0.3]);
	assert.deepEqual(rate('claude-sonnet-4-6[1m]'), [3, 15, 0.3]);
	assert.deepEqual(rate('claude-haiku-4-5'), [1, 5, 0.1]);
	assert.deepEqual(rate('claude-fable-5-2'), [8, 40, 0.2]);
	assert.deepEqual(rate('claude-fable-5-1'), [10, 50, 0.25]);
	assert.match(s.apiEquivalentCost({ inputTokens: 1000 }).label, /model unknown/);
	assert.match(s.cacheEconomics({ contextTokens: 1000 }).label, /model unknown/);
});

test('session forecast: time-weighted rate, coherent band, refuses thin data', () => {
	const usage = (pct, leftH) => ({ five_hour: { utilization: pct, resets_at: new Date(now + leftH * H).toISOString(), window_hours: 5 } });
	const at = (min, session) => ({ t: now + min * 60000, session, weekly: 1 });
	// 4 points in one minute, then idle: not 240 points an hour.
	const burst = [at(-120, 0), at(-61, 0), at(-60, 4), at(-30, 4)];
	const f = s.sessionForecast(burst, usage(4, 3), now);
	assert.ok(f.slopePerHour > 1 && f.slopePerHour < 4, `slope ${f.slopePerHour}`);
	// Early in the window the point must still sit inside its band.
	const early = s.sessionForecast([at(-24, 2), at(-12, 5), at(0, 8)], usage(8, 4.6), now);
	assert.ok(early.range.low >= 8 && early.range.low <= early.projectedFinishPct && early.projectedFinishPct <= early.range.high);
	assert.equal(early.willHitLimit, early.projectedFinishPct > 100);
	// Refusals: no reset time and one interval or minutes of data, the
	// window's first minutes, previous window, ended window.
	const noReset = (pct) => ({ five_hour: { utilization: pct, window_hours: 5 } });
	for (const [h, u] of [
		[[at(-60, 5), at(0, 10)], noReset(10)],
		[[at(-4, 1), at(-2, 5), at(0, 9)], noReset(9)],
		[[at(-4, 1), at(-2, 5), at(0, 9)], usage(9, 4.9)],
		[[at(-600, 5), at(-540, 20), at(-480, 40)], usage(3, 4)],
		[burst, usage(4, -1)]
	]) {
		const r = s.sessionForecast(h, u, now);
		assert.equal(r.projectedFinishPct, null);
		assert.equal(r.label, undefined);
	}
});

test('weekly forecast: refuses early, never projects below spent, shape is normalized', () => {
	const usage = (pct, leftD) => ({ seven_day: { utilization: pct, resets_at: new Date(now + leftD * D).toISOString(), window_hours: 168 } });
	const early = s.weeklyForecast([], usage(2, 6.95), now);
	assert.equal(early.projectedFinishPct, null);
	assert.equal(early.etaToLimitMs, null);
	assert.equal(s.wasteMath(usage(2, 6.95), {}, early), null); // no projection, no waste claim
	assert.equal(s.weeklyForecast([], usage(50, -1), now).status, 'unknown');
	const late = s.weeklyForecast([], usage(90, 0.5), now);
	assert.ok(late.range.low >= 90);
	assert.equal(late.requiredPerDay, 10); // half a day left: 10 points, not 20/day
	// Even usage around the clock: the learned shape is flat, so it must
	// agree with straight-line instead of drifting from it.
	const history = [];
	for (let h = 28 * 24; h >= 0; h -= 2) history.push({ t: now - h * H, session: 1, weekly: ((28 * 24 - h) % 168) * 0.5 });
	const shaped = s.weeklyForecast(history, usage(40, 3), now);
	assert.equal(shaped.method, 'activity-shaped');
	assert.ok(Math.abs(shaped.projectedFinishPct - 70) < 3, `projected ${shaped.projectedFinishPct}`);
	const over = s.weeklyForecast(history, usage(80, 3), now);
	assert.ok(over.willHitLimit && over.projectedFinishPct > 100 && over.etaToLimitMs > now);
});

test('split forecast: EWMA session + weekly required/resume', () => {
	const history = Array.from({ length: 10 }, (_, i) => ({
		t: now - (9 - i) * H, session: 10 + i * 5, weekly: 20 + i * 2
	}));
	const usage = {
		five_hour: { utilization: 55, resets_at: new Date(now + 2 * H).toISOString(), window_hours: 5 },
		seven_day: { utilization: 38, resets_at: new Date(now + 3 * D).toISOString(), window_hours: 168 }
	};
	const sf = s.sessionForecast(history, usage, now);
	assert.ok(sf.slopePerHour > 0 && sf.projectedFinishPct > 55 && sf.range.high > sf.range.low);
	const wf = s.weeklyForecast(history, usage, now);
	assert.equal(wf.method, 'straight-line'); // <3 weeks history
	assert.ok(wf.requiredPerDay > 0);
	const over = s.weeklyForecast(history, {
		seven_day: { utilization: 90, resets_at: new Date(now + 5 * D).toISOString(), window_hours: 168 }
	}, now);
	assert.ok(over.willHitLimit && over.resumeAtMs > now);
});

test('waste math uses user-entered price only; plan fit', () => {
	const usage = { seven_day: { utilization: 30 } };
	const noPrice = s.wasteMath(usage, {}, { projectedFinishPct: 40 });
	assert.equal(noPrice.weekPrice, null); assert.equal(noPrice.unusedPct, 60);
	const priced = s.wasteMath(usage, { planPrice: 100, planCurrency: 'cad' }, { projectedFinishPct: 40 });
	assert.ok(Math.abs(priced.weekPrice - 1200 / 52) < 1e-9); assert.equal(priced.currency, 'CAD');
	const history = Array.from({ length: 12 }, (_, i) => ({ t: now - (12 - i) * D, session: 10, weekly: 20 + i }));
	assert.equal(s.planFit(history).advice, 'downgrade-candidate');
	// Twelve hours is not a week; one long stay at the cap is one hit.
	assert.equal(s.planFit(history.map((p, i) => ({ ...p, t: now - (12 - i) * H }))), null);
	const capped = history.map((p, i) => ({ ...p, weekly: i < 6 ? 60 : 100 }));
	assert.equal(s.planFit(capped).advice, 'fits');
	assert.equal(s.planFit(capped.map((p, i) => ({ ...p, weekly: i % 6 < 3 ? 60 : 100 }))).advice, 'upgrade-or-credits');
});

test('messages-left per-model, this vs fresh', () => {
	const history = Array.from({ length: 8 }, (_, i) => ({
		t: now + i * H, session: i * 5, weekly: i, model: 'claude-sonnet-4', contextTokens: 20000
	}));
	const m = s.messagesLeftV2(history, { five_hour: { utilization: 40 } }, { model: 'sonnet', contextTokens: 80000 });
	assert.equal(m.fresh, 12);
	assert.ok(m.thisChat < m.fresh);
	assert.equal(s.messagesLeftV2([], { five_hour: { utilization: 40 } }), null);
});

test('credits burn, drain anomaly', () => {
	const history = Array.from({ length: 6 }, (_, i) => ({
		t: now - (5 - i) * D, session: 10, weekly: 10, creditsBalance: 100 - i * 5, creditsSpent: i * 5
	}));
	const burn = s.creditsBurn(history, { balance: 75, spent: 25, limit: 40, currency: 'USD' }, now);
	assert.equal(s.creditsBurn(history.slice(0, 2), { balance: 95 }, now).perDay, null); // one interval is not a rate
	assert.ok(Math.abs(burn.perDay - 5) < 0.01 && Math.abs(burn.daysLeft - 15) < 0.1);
	const drainHistory = [
		...Array.from({ length: 10 }, (_, i) => ({ t: now - 20 * H + i * 2 * H, session: i * 2, weekly: i })),
		{ t: now - 1800000, session: 20, weekly: 10 }, { t: now, session: 45, weekly: 12 }
	];
	assert.ok(s.drainAnomaly(drainHistory, now).alert);
});

test('advisor tips, heatmap, resets, import/merge', () => {
	const tips = s.advisorTips({
		composition: { pct: 85 }, cache: { penaltyUsd: 1, expired: false, label: 'cold ≈$1 more' },
		usage: { five_hour: { utilization: 95 } }, messages: { fresh: 10, thisChat: 3 }
	});
	assert.ok(tips.length >= 3);
	assert.ok(tips.every((t) => !('savingPct' in t))); // nothing measures a saving, so none is claimed
	const history = Array.from({ length: 5 }, (_, i) => ({ t: now + i * H, session: i, weekly: i * 3 }));
	assert.ok(s.usageHeatmap(history).hasData);
	assert.equal(s.detectResets({ five_hour: { utilization: 98 } }, { five_hour: { utilization: 5 } }).length, 1);
	const imported = s.parseHistoryImport(s.historyToJson(history));
	assert.equal(imported.length, history.length);
	assert.equal(s.mergeHistory(history, imported).length, history.length);
	assert.equal(s.parseHistoryImport('not json'), null);
});

test('badge modes + custom thresholds + settings normalization', () => {
	const usage = { five_hour: { utilization: 40 }, seven_day: { utilization: 70 } };
	assert.equal(s.badgeText(usage, { badgeMode: 'session' }), '60'); // % left
	assert.equal(s.badgeText(usage, { badgeMode: 'weekly' }), 'W30');
	assert.ok(['60', 'W30'].includes(s.badgeText(usage, { badgeMode: 'rotating' }, now)));
	assert.equal(s.badgeText(usage, { badgeMode: 'session', usageDisplay: 'used' }), '40');
	assert.equal(s.crossedThresholds({ five_hour: { utilization: 10 } }, { five_hour: { utilization: 60 } }, [50]).length, 1);
	const settings = s.normalizeSettings({ badgeMode: 'bogus', planPrice: -1, alertThresholds: [95, 50, 50] });
	assert.equal(settings.badgeMode, 'binding');
	assert.equal(settings.planPrice, null);
	assert.deepEqual(settings.alertThresholds, [50, 95]);
});

test('flat or unused windows are not certain ones', () => {
	const usage = (pct) => ({
		five_hour: { utilization: pct, resets_at: new Date(now + 3 * H).toISOString(), window_hours: 5 },
		seven_day: { utilization: 0, resets_at: new Date(now + 3 * D).toISOString(), window_hours: 168 }
	});
	const flat = [-90, -60, -30, 0].map((min) => ({ t: now + min * 60000, session: 0, weekly: 0 }));
	const f = s.sessionForecast(flat, usage(0), now);
	assert.equal(f.projectedFinishPct, 0);
	assert.ok(f.range.low === 0 && f.range.high > 2, `high ${f.range.high}`);
	const w = s.weeklyForecast(flat, usage(20), now);
	assert.equal(w.projectedFinishPct, null); // 0% used gives no rate
	assert.equal(w.range, null);
});

test('messages left: mean cost, two-sided range, one send per jump', () => {
	const series = (costs, extra = {}) => costs.reduce((out, c, i) =>
		[...out, { t: now + (i + 1) * 60000, session: out[i].session + c, weekly: 1, ...extra }], [{ t: now, session: 0, weekly: 1 }]);
	// Right-skewed: the median (1) would promise 50 messages; the mean is 3.
	const m = s.messagesLeftV2(series([1, 1, 1, 1, 11]), { five_hour: { utilization: 50 } });
	assert.equal(m.fresh, 16);
	assert.ok(m.range.low < m.fresh && m.range.high > m.fresh);
	// Cheap sends stay separate through append and compaction.
	let h = [];
	for (let i = 0; i <= 10; i++) {
		h = s.appendHistory(h, { five_hour: { utilization: i * 0.2 }, seven_day: { utilization: 1 } }, now + i * 60000, { weightedTokens: 5000 });
	}
	assert.equal(h.length, 11);
	assert.equal(s.compactHistory([...h], now + H).length, 11);
	assert.equal(s.messagesLeftV2(h, { five_hour: { utilization: 2 } }).fresh, 490);
	// Rises not known to be one send are ignored once enough sends are.
	const mixed = [...h, { t: now + H, session: 30, weekly: 2 }];
	assert.equal(s.messagesLeftV2(mixed, { five_hour: { utilization: 30 } }).samples, 10);
	// Thinned history older than a week holds merged messages.
	const old = series([5, 5, 5, 5]).map((p) => ({ ...p, t: p.t - 9 * D }));
	assert.equal(s.messagesLeftV2([...old, { t: now, session: 1, weekly: 1 }], { five_hour: { utilization: 1 } }), null);
});

test('weekly: pause time follows the forecast shape and lands on 100%', () => {
	// Four weeks of burn at 09:00-17:00 UTC only.
	const history = [];
	for (let h = 28 * 24, level = 0; h >= 0; h--) {
		const t = now - h * H, hour = new Date(t).getUTCHours();
		if (h % 168 === 96) level = 0; // four days into the current week
		if (hour > 9 && hour <= 17) level += 2.2;
		history.push({ t, session: 1, weekly: level });
	}
	const at = (pct) => s.weeklyForecast(history, { seven_day: { utilization: pct, resets_at: new Date(now + 3 * D).toISOString() } }, now);
	const over = at(80);
	assert.equal(over.method, 'activity-shaped');
	assert.ok(over.willHitLimit && over.resumeAtMs > now && over.resumeAtMs < now + 3 * D);
	const under = at(30);
	assert.ok(!under.willHitLimit && under.resumeAtMs === null);
	assert.ok(under.range.high - under.range.low > 15); // three days still to come
});

test('credits: short busy gaps count; under a day of watching refuses', () => {
	// Every day: $6 in an hour of 10-minute readings, then idle.
	const history = [];
	for (let day = 0; day < 4; day++) for (let i = 0; i <= 6; i++) {
		history.push({ t: now - (4 - day) * D + i * 600000, session: 1, weekly: 1, creditsSpent: day * 6 + i });
	}
	history.push({ t: now, session: 1, weekly: 1, creditsSpent: 24 });
	const burn = s.creditsBurn(history, { balance: 60, spent: 24 }, now);
	assert.ok(Math.abs(burn.perDay - 6) < 0.8, `perDay ${burn.perDay}`);
	assert.equal(s.creditsBurn(history.slice(0, 7), { balance: 60 }, now).perDay, null);
});

test('drain: a reset inside the hour hides nothing; a normal busy hour is no alert', () => {
	const past = Array.from({ length: 10 }, (_, i) => ({ t: now - (12 - i) * H, session: 30 + i * 4, weekly: 1 }));
	const reset = [...past, { t: now - 50 * 60000, session: 70, weekly: 1 }, { t: now - 40 * 60000, session: 0, weekly: 1 }, { t: now, session: 40, weekly: 5 }];
	assert.ok(s.drainAnomaly(reset, now).alert);
	// Burst of 12 pts/h, then hours idle: the same burst again is normal.
	const bursts = [];
	for (let b = 4; b >= 1; b--) for (let i = 0; i <= 3; i++) bursts.push({ t: now - b * 5 * H + i * 20 * 60000, session: (4 - b) * 12 + i * 4, weekly: 1 });
	bursts.push({ t: now - H, session: 48, weekly: 1 }, { t: now, session: 60, weekly: 1 });
	assert.equal(s.drainAnomaly(bursts, now).alert, false);
});

test('advice: no waste figure before mid-week; heatmap skips long gaps', () => {
	const usage = { seven_day: { utilization: 20 } }, settings = { planPrice: 100 };
	const forecast = { projectedFinishPct: 40, range: { low: 25, high: 110 } };
	assert.equal(s.wasteMath(usage, settings, { ...forecast, expectedPct: 30 }), null);
	assert.deepEqual(s.wasteMath(usage, settings, { ...forecast, expectedPct: 60 }).unusedRange, { low: 0, high: 75 });
	assert.equal(s.usageHeatmap([{ t: now - D, session: 1, weekly: 1 }, { t: now, session: 1, weekly: 20 }]).hasData, false);
});

/** Stamped sends with these session and weekly costs, read in whole percents. */
const sends = (costs, weeklyCosts = costs.map(() => 0)) => {
	let session = 0, weekly = 0;
	return [{ t: now - (costs.length + 1) * 60000, session: 0, weekly: 0 }, ...costs.map((c, i) => ({
		t: now - (costs.length - i) * 60000, session: Math.round(session += c), weekly: Math.round(weekly += weeklyCosts[i]), weightedTokens: 9000
	}))];
};

test('whole-percent readings: sends that moved nothing still count', () => {
	const h = sends(Array(40).fill(0.25)); // 10 points over 40 sends
	const left = (history) => s.messagesLeftV2(history, { five_hour: { utilization: 10 } });
	assert.equal(left(h).fresh, 360); // not 90, as the ten visible rises say
	assert.equal(left(h).samples, 40);
	assert.equal(left(h.slice(0, 8)), null); // two visible rises are not a cost
	// They survive append and compaction.
	let kept = [];
	for (const p of h) kept = s.appendHistory(kept, { five_hour: { utilization: p.session }, seven_day: { utilization: 0 } }, p.t, { weightedTokens: p.weightedTokens });
	assert.equal(kept.length, 41);
	assert.equal(s.compactHistory([...kept], now).length, 41);
});

test('sends that end at 100% show no cost, whatever extra usage they took', () => {
	const at = (levels) => levels.map((session, i) => ({ t: now - (levels.length - i) * 60000, session, weekly: 1, ...(i ? { weightedTokens: 9000 } : {}) }));
	const spent = at([50, 58, 66, 74, 82, 90, 98, 100, 100, 100, 100, 100, 100]);
	assert.deepEqual(s.sessionJumps(spent).map((j) => j.jump), [8, 8, 8, 8, 8, 8]);
	const left = s.messagesLeftV2(spent, { five_hour: { utilization: 0 } }, { nowMs: now });
	assert.equal(left.fresh, 12); // 100 / 8, not 24
	// The weekly reading stops at 100% in the same way.
	assert.deepEqual(s.costJumps(spent.map((p) => ({ ...p, session: 1, weekly: p.session })), 'weekly').map((j) => j.jump), [8, 8, 8, 8, 8, 8]);
	// Only capped sends: nothing to go on.
	assert.equal(s.messagesLeftV2(at([99, 100, 100, 100, 100, 100, 100]), { five_hour: { utilization: 0 } }, { nowMs: now }), null);
});

test('messages left: the week decides when it runs out first', () => {
	const usage = (session, weekly) => ({ five_hour: { utilization: session }, seven_day: { utilization: weekly } });
	const h = sends(Array(40).fill(1), Array(40).fill(0.2));
	const session = s.messagesLeftV2(h, usage(10, 50));
	assert.deepEqual([session.fresh, session.window], [90, 'session']);
	const week = s.messagesLeftV2(h, usage(10, 99));
	assert.deepEqual([week.fresh, week.window], [5, 'weekly']);
	assert.ok(week.range.high < 20);
	assert.deepEqual(s.messagesLeftV2(h, usage(10, 100)).range, { low: 0, high: 0 });
	// A nearly spent week with no known weekly cost: no promise.
	assert.equal(s.messagesLeftV2(sends(Array(10).fill(1)), usage(10, 95)), null);
	assert.equal(s.messagesLeftV2(sends(Array(10).fill(1)), usage(10, 40)).window, 'session');
});

test('measured prompt size includes its cached part', () => {
	assert.equal(s.measuredInputTokens({ usage: { input_tokens: 12, cache_read_input_tokens: 90000, cache_creation_input_tokens: 3000 } }), 93012);
	assert.equal(s.measuredInputTokens({ usage: { input_tokens: 0, cache_read_input_tokens: null } }), null);
	assert.equal(s.measuredInputTokens({ usage: { output_tokens: 5 } }), null);
});

test('pricing: Claude 3 Haiku is not Haiku 3.5', () => {
	const rate = (m) => { const p = s.pricingFor(m); return [p.input, p.output]; };
	assert.deepEqual(rate('claude-3-haiku-20240307'), [0.25, 1.25]);
	assert.deepEqual(rate('claude-3-5-haiku-20241022'), [0.8, 4]);
});

test('session forecast: burn before the first reading counts; ETA has bounds', () => {
	const usage = { five_hour: { utilization: 62, resets_at: new Date(now + 3 * H).toISOString(), window_hours: 5 } };
	const seen = [[-20, 58], [-10, 60], [0, 62]].map(([min, session]) => ({ t: now + min * 60000, session, weekly: 1 }));
	const f = s.sessionForecast(seen, usage, now);
	assert.ok(f.slopePerHour > 20, `slope ${f.slopePerHour}`); // 62 points in two hours, not 12 an hour
	assert.ok(f.etaRange.early <= f.etaToLimitMs && f.etaToLimitMs > now);
	assert.ok(f.etaRange.late === null ? f.range.low <= 100 : f.etaRange.late >= f.etaToLimitMs);
	// A leftover reading from before the reset is not burn in this window.
	const stale = [{ t: now - 119 * 60000, session: 95, weekly: 1 }, { t: now - 60 * 60000, session: 2, weekly: 1 }, { t: now, session: 4, weekly: 1 }];
	const after = s.sessionForecast(stale, { five_hour: { ...usage.five_hour, utilization: 4 } }, now);
	assert.ok(after.projectedFinishPct < 15, `projected ${after.projectedFinishPct}`);
});

test('activity shape: idle hours stay idle, weekdays are per day watched, sparse data has none', () => {
	const history = [], rate = [0, 1, 1, 1, 1, 1, 0]; // Mon-Fri, 09:00-17:00
	for (let h = 24 * 24, level = 0; h >= 0; h--) {
		const t = now - h * H, mid = new Date(t - H / 2);
		if (h % 168 === 0) level = 0;
		if (mid.getHours() >= 9 && mid.getHours() < 17) level += rate[mid.getDay()];
		history.push({ t, session: 1, weekly: level });
	}
	const w = s.activityWeights(history);
	const days = w.weekday.slice(1, 6);
	assert.ok(Math.max(...days) / Math.min(...days) < 1.15, `weekdays ${days}`); // 24 days: some seen 4 times, some 3
	assert.equal(w.hour[3], 0);
	// Evening: nothing more is due until morning, so no ETA lands at night.
	const evening = now + 8 * H;
	const f = s.weeklyForecast(history, { seven_day: { utilization: 95, resets_at: new Date(evening + 3 * D).toISOString() } }, evening);
	assert.equal(f.method, 'activity-shaped');
	assert.ok(new Date(f.etaToLimitMs).getHours() >= 9, new Date(f.etaToLimitMs).toString());
	assert.ok(f.etaRange.early <= f.etaToLimitMs && (f.etaRange.late === null || f.etaRange.late >= f.etaToLimitMs));
	const sparse = [{ t: now - 25 * D, session: 1, weekly: 1 }, { t: now - 12 * D, session: 1, weekly: 5 }, { t: now, session: 1, weekly: 9 }];
	assert.equal(s.weeklyForecast(sparse, { seven_day: { utilization: 40, resets_at: new Date(now + 3 * D).toISOString() } }, now).method, 'straight-line');
});

/** Ten sends: +4 session and +1 weekly each. */
const steady = (extra = {}) => Array.from({ length: 11 }, (_, i) => ({ t: now - (10 - i) * 60000, session: i * 4, weekly: 10 + i, ...extra }));

test('messages left: the weekly limit caps the count before it reaches 100%', () => {
	const at = (session, weekly) => s.messagesLeftV2(steady(), { five_hour: { utilization: session }, seven_day: { utilization: weekly } });
	const roomy = at(40, 20);
	assert.deepEqual([roomy.window, roomy.fresh], ['session', 15]);
	const tight = at(40, 97);
	assert.deepEqual([tight.window, tight.fresh], ['weekly', 3]);
	assert.deepEqual([at(40, 100).window, at(40, 100).fresh], ['weekly', 0]);
	// Weekly readings rounded to whole percents still give the true rate.
	const rounded = steady().map((p, i) => ({ ...p, weekly: 10 + Math.floor(i / 5) }));
	assert.equal(s.messagesLeftV2(rounded, { five_hour: { utilization: 0 }, seven_day: { utilization: 98 } }).fresh, 10);
});

test('messages left: a large open chat has its own range; an ended window has none', () => {
	const usage = { five_hour: { utilization: 40 } };
	const m = s.messagesLeftV2(steady({ contextTokens: 20000 }), usage, { contextTokens: 80000 });
	assert.deepEqual([m.fresh, m.thisChat], [15, 3]);
	assert.ok(m.chatRange.high < m.range.low);
	const ended = { five_hour: { utilization: 40, resets_at: new Date(now - 1000).toISOString() } };
	assert.equal(s.messagesLeftV2(steady(), ended, { nowMs: now }), null);
});

test('liveUsage: ended windows lose their percentage, live input is untouched', () => {
	const past = new Date(now - 1000).toISOString(), future = new Date(now + H).toISOString();
	const live = { five_hour: { utilization: 90, resets_at: future }, seven_day: { utilization: 5, resets_at: null } };
	assert.equal(s.liveUsage(live, now), live);
	assert.equal(s.liveUsage(null, now), null);
	const usage = { ...live, five_hour: { utilization: 90, resets_at: past }, buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 95, resets_at: past }] };
	const out = s.liveUsage(usage, now);
	assert.deepEqual([out.five_hour.utilization, out.five_hour.ended, out.buckets[0].pct], [null, true, null]);
	assert.equal(s.bindingUsage(out).key, 'seven_day');
	assert.equal(usage.five_hour.utilization, 90); // input not mutated
	assert.equal(s.liveUsage(out, now), out);
});

test('resets: lightly used windows count, ordinary readings and wobble do not', () => {
	const w = (utilization, resetMs) => ({ five_hour: { utilization, resets_at: resetMs ? new Date(resetMs).toISOString() : null } });
	const count = (a, b) => s.detectResets(a, b, now).length;
	assert.equal(count(w(12, now - H), w(1, now + 4 * H)), 1);
	assert.equal(count(w(12, now - H), w(0, null)), 1); // idle after the reset
	assert.equal(count(w(12, now - H), w(15, now + 4 * H)), 1); // already busier than before
	assert.equal(count(w(12, now + H), w(14, now + H)), 0);
	assert.equal(count(w(12, now + H), w(11, now + H + 5000)), 0); // seconds of wobble
	assert.equal(count(w(0, now - H), w(3, now + 4 * H)), 0); // nothing had been used
	const opus = (pct, resetMs) => ({ buckets: [{ key: 'seven_day_opus', pct, resets_at: new Date(resetMs).toISOString() }] });
	assert.equal(count(opus(20, now - H), opus(0, now + 7 * D)), 1);
});

test('plan fit: session or model caps rule out a downgrade', () => {
	const history = (sessionAt) => Array.from({ length: 12 }, (_, i) => ({ t: now - (12 - i) * D, session: sessionAt(i), weekly: 20 + i }));
	assert.equal(s.planFit(history(() => 10)).advice, 'downgrade-candidate');
	assert.equal(s.planFit(history((i) => (i === 3 ? 100 : 10))).advice, 'fits');
	const often = s.planFit(history((i) => (i % 3 ? 10 : 100)));
	assert.deepEqual([often.advice, often.sessionHits], ['session-capped', 4]);
	assert.equal(s.planFit(history(() => 10), { buckets: [{ key: 'seven_day_opus', pct: 95 }] }).advice, 'fits');
});

test('breakdown counts weekly readings only, never converted session points', () => {
	const history = [
		{ t: now - 3 * H, session: 0, weekly: 10, model: 'claude-opus-4' },
		{ t: now - 2 * H, session: 14, weekly: 10, model: 'claude-opus-4' }, // weekly not moved yet
		{ t: now - H, session: 15, weekly: 12, model: 'claude-opus-4' }
	];
	assert.equal(s.attributionBreakdown(history).total, 2);
	assert.equal(s.attributionBreakdown(history.map((p) => ({ ...p, weekly: null }))).rows.length, 0);
});
