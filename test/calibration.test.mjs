import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import './helpers/fixed-clock.mjs';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
const usageApi = require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
const analytics = require('../src/shared/analytics.js');
const advanced = require('../src/shared/advanced.js');

test('messages-left range covers a known constant jump', () => {
	const now = Date.now();
	const jump = 5;
	const history = [];
	let session = 0;
	for (let i = 0; i < 12; i++) {
		history.push({ t: now - (12 - i) * 600000, session, weekly: 8 + i, model: 'claude-sonnet-4' });
		session += jump;
	}
	const usage = {
		five_hour: { utilization: session, resets_at: new Date(now + 3600000).toISOString() },
		seven_day: { utilization: 20, resets_at: new Date(now + 86400000).toISOString() }
	};
	const range = globalThis.ClaudeCounter.shared.estimateMessagesRange(history, usage);
	const truth = Math.floor((100 - session) / jump);
	assert.ok(range, 'range exists once history is thick enough');
	assert.ok(truth >= range.low && truth <= range.high,
		`truth ${truth} not in ${range.low}–${range.high}`);
	const v2 = analytics.messagesLeftV2(history, usage, { model: 'claude-sonnet-4' });
	assert.ok(v2.range.low <= truth && truth <= v2.range.high);
});

test('forecastAccuracy reports ~1x error on well-calibrated samples', () => {
	const obs = Array.from({ length: 30 }, (_, i) => ({
		t: Date.now() - i * 60000, window: 'session', weightedTokens: 8000,
		predictedPct: 2, actualPct: 2.1
	}));
	const acc = advanced.forecastAccuracy(obs);
	assert.equal(acc.samples, 30);
	assert.ok(acc.medianErrorFactor < 1.1, `median error ${acc.medianErrorFactor}`);
	assert.ok(acc.uncertaintyFactor >= 1.08);
});

test('uncertainty is an 80th percentile: covers the median error, widens when wrong', () => {
	const obsWith = (ratio, n, window = 'session') => Array.from({ length: n }, (_, i) => ({
		t: 1e12 + i, window, weightedTokens: 8000, predictedPct: 2, actualPct: 2 * ratio(i)
	}));
	const mixed = advanced.forecastAccuracy(obsWith((i) => 1 + (i % 10) / 10, 200));
	assert.ok(mixed.uncertaintyFactor > mixed.medianErrorFactor);
	assert.ok(Math.abs(mixed.uncertaintyFactor - 1.8) < 0.03, `q80 ${mixed.uncertaintyFactor}`);
	const bad = advanced.forecastAccuracy(obsWith(() => 3, 50));
	assert.ok(bad.uncertaintyFactor > 2.99 && Math.abs(bad.biasFactor - 3) < 1e-9); // not capped at the prior
	const one = advanced.forecastAccuracy(obsWith(() => 1, 1));
	assert.ok(one.uncertaintyFactor > 1.4); // one lucky hit earns little trust
	// Windows are scored apart.
	const both = [...obsWith(() => 1, 50), ...obsWith(() => 3, 50, 'weekly')];
	assert.ok(advanced.forecastAccuracy(both, 'session').uncertaintyFactor < 1.1);
	assert.ok(advanced.forecastAccuracy(both, 'weekly').uncertaintyFactor >= 2.9);
});

test('limit size: sparse, gappy, or contradictory samples earn no confidence', () => {
	const obs = (tokens) => tokens.map((weightedTokens, i) => ({ t: 1e12 + i, window: 'session', weightedTokens, actualPct: 5 }));
	const usage = { five_hour: { utilization: 10 } };
	const send = (observations) => advanced.preSendForecast({ draftTokens: 2000, usage, observations });
	assert.equal(send(obs([10000, 10000])).session, null);
	assert.ok(send(obs([10000, 10000, 10000])).session.pct > 0);
	assert.equal(advanced.learnedLimitSizes(obs(Array.from({ length: 40 }, (_, i) => (i % 2 ? 2000 : 40000)))).session.confidence, 'low');
	const H = 3600000, t = Date.now() - 24 * H;
	assert.equal(advanced.observationsFromHistory([
		{ t, session: 10, weekly: 20 }, { t: t + 10 * H, session: 30, weekly: 25, weightedTokens: 10000 }
	]).length, 0);
});

test('median averages the middle pair; pace refuses the first minutes and ended windows', () => {
	assert.equal(usageApi.medianOf([1, 2, 4, 10]), 3);
	assert.equal(usageApi.medianOf([3, 1, 2]), 2);
	assert.equal(usageApi.medianOf([]), null);
	const now = Date.now();
	const pace = (elapsedMin, pct) => usageApi.paceForWindow({ utilization: pct, window_hours: 5,
		resets_at: new Date(now + (300 - elapsedMin) * 60000).toISOString() }, now);
	assert.equal(pace(3, 5).etaToLimitMs, null);
	assert.equal(pace(3, 5).projectedPct, null);
	assert.ok(pace(30, 20).etaToLimitMs > now);
	assert.equal(pace(301, 50).status, 'unknown');
});

test('reset and age labels localize when i18n is loaded', () => {
	const shared = require('../src/shared/core.js');
	assert.equal(shared.t('session', 'de'), 'Sitzung (5 Std.)');
	assert.match(shared.resetLabel(Date.now() + 3600000, Date.now(), 'de'), /Reset/);
	assert.equal(shared.formatAge(Date.now() - 120000, Date.now(), 'fr'), 'il y a 2 min');
});

test('calibrate.mjs: every nominal 80% band covers what it claims', () => {
	const script = fileURLToPath(new URL('../scripts/calibrate.mjs', import.meta.url));
	const { status, stderr } = spawnSync(process.execPath, [script], { encoding: 'utf8' });
	assert.equal(status, 0, stderr);
});

test('a consistent under-forecast is corrected once, by the refitted limit', () => {
	const observations = Array.from({ length: 20 }, (_, i) => ({
		t: 1e12 + i, window: 'session', weightedTokens: 12000, predictedPct: 2, actualPct: 6
	}));
	const f = advanced.preSendForecast({ draftTokens: 7000, usage: { five_hour: { utilization: 10 } }, observations,
		settings: { peakStartHour: 0, peakEndHour: 0 } });
	assert.ok(Math.abs(f.session.pct - 6 * f.weightedTokens / 12000) < 0.01, `pct ${f.session.pct}`); // not 18
	assert.ok(Math.abs(advanced.forecastAccuracy(observations, 'session').biasFactor - 3) < 1e-9);
});

test('limit size: learned per model, pooled only at low confidence', () => {
	const obs = (model, actualPct, n) => Array.from({ length: n }, (_, i) => ({ t: 1e12 + i, window: 'session', weightedTokens: 10000, actualPct, model }));
	const log = [...obs('claude-opus-5-6', 10, 12), ...obs('claude-haiku-5-5', 1, 12)];
	const size = (model) => advanced.learnedLimitSizes(log, [], model).session;
	assert.equal(size('claude-opus-5-6').limitTokens, 100000);
	assert.equal(size('claude-haiku-5-5').limitTokens, 1000000);
	assert.equal(size('claude-sonnet-5-6').samples, 24);
	assert.equal(size('claude-sonnet-5-6').confidence, 'low');
});
