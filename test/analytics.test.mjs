import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
const s = require('../src/shared/analytics.js');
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
	assert.equal(s.bindingUsage(u).key, 'seven_day_opus'); // binding cap wins
	assert.equal(s.badgeText(u, {}), 'O5'); // Opus binds, % left
	assert.equal(s.parseUsageBuckets({ five_hour: { utilization: 1 } }), null);
	assert.equal(s.parseOrganizations([{ uuid: 'a', name: 'A' }])[0].id, 'a');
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
	assert.ok(cache.penaltyUsd > 2 && cache.warn);
	assert.ok(cache.coldUsd > cache.warmUsd * 10);
	const cost = s.apiEquivalentCost({ inputTokens: 100000, outputTokens: 10000, model: 'sonnet' });
	assert.ok(cost.usd > 0 && /not billed/.test(cost.label));
	assert.ok(s.apiEquivalentCost({ inputTokens: 300000, model: 'sonnet' }).longContextTier);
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
	assert.equal(noPrice.monthlyWaste, null); assert.equal(noPrice.unusedPct, 60);
	const priced = s.wasteMath(usage, { planPrice: 100, planCurrency: 'cad' }, { projectedFinishPct: 40 });
	assert.equal(priced.yearlyWaste, 720); assert.equal(priced.currency, 'CAD');
	const history = Array.from({ length: 12 }, (_, i) => ({ t: now + i * H, session: 10, weekly: 20 + i }));
	assert.equal(s.planFit(history).advice, 'downgrade-candidate');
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
		t: now + i * D, session: 10, weekly: 10, creditsBalance: 100 - i * 5, creditsSpent: i * 5
	}));
	const burn = s.creditsBurn(history, { balance: 75, spent: 25, limit: 40, currency: 'USD' }, now + 5 * D);
	assert.ok(Math.abs(burn.perDay - 5) < 0.01 && Math.abs(burn.daysLeft - 15) < 0.1);
	const drainHistory = [
		...Array.from({ length: 10 }, (_, i) => ({ t: now - 20 * H + i * 2 * H, session: i * 2, weekly: i })),
		{ t: now - 1800000, session: 20, weekly: 10 }, { t: now, session: 45, weekly: 12 }
	];
	assert.ok(s.drainAnomaly(drainHistory, now).alert);
});

test('advisor tips non-double-counted, heatmap, resets, import/merge', () => {
	const tips = s.advisorTips({
		composition: { pct: 85 }, cache: { penaltyUsd: 1, expired: false, label: 'cold ≈$1 more' },
		usage: { five_hour: { utilization: 95 } }, messages: { fresh: 10, thisChat: 3 }
	});
	assert.ok(tips.length >= 3);
	assert.ok(tips.reduce((a, t) => a + t.savingPct, 0) < 100);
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
