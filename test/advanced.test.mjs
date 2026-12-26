import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/events.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
const s = require('../src/shared/advanced.js');
import { handleMcpMessage, statuslineText, usageSummary } from '../companion/lib.mjs';
const H = 3600000, D = 24 * H, now = Date.parse('2026-12-23T12:00:00Z'); // Wednesday

test('1. limits[] parsed, legacy fallback, no-5h plan headline', () => {
	const raw = {
		limits: [
			{ type: 'five_hour', utilization: 40, resets_at: new Date(now + 2 * H).toISOString() },
			{ type: 'seven_day', utilization: 55, resets_at: new Date(now + 3 * D).toISOString() },
			{ type: 'seven_day', model: 'opus', utilization: 95, resets_at: new Date(now + 3 * D).toISOString() },
			{ type: 'weekly_sonnet', used: 30, limit: 100 }
		]
	};
	const u = s.parseUsageEndpoint(raw);
	assert.equal(u.five_hour.utilization, 40);
	assert.equal(u.seven_day.utilization, 55);
	assert.equal(u.limits.length, 4);
	assert.equal(u.buckets.find((b) => b.label === 'Opus').pct, 95);
	assert.equal(u.buckets.find((b) => b.label === 'Sonnet').pct, 30);
	assert.equal(s.bindingUsage(u).label, 'Opus');
	// SSE fraction scale
	const sse = s.parseMessageLimit({ limits: [{ type: 'session', utilization: 0.4 }, { type: 'weekly', utilization: 0.55 }] });
	assert.equal(sse.five_hour.utilization, 40);
	assert.equal(sse.seven_day.utilization, 55);
	// No 5h limit: weekly is headline, badge falls back to weekly
	const ultra = s.parseUsageEndpoint({ limits: [{ type: 'seven_day', utilization: 70 }] });
	assert.equal(ultra.five_hour, null);
	assert.ok(s.isNoFiveHourPlan(ultra));
	assert.equal(s.bindingUsage(ultra).key, 'seven_day');
	assert.equal(s.badgeText(ultra, { badgeMode: 'session' }), 'W30'); // % left
	assert.equal(s.classifyUsage({ limits: [] }, ultra), 'ok');
	// Legacy still works when limits[] absent
	assert.equal(s.parseUsageEndpoint({ five_hour: { utilization: 10 } }).five_hour.utilization, 10);
});

test('2+4. pre-send forecast with learned limit + error tracking', () => {
	const observations = Array.from({ length: 20 }, (_, i) => ({
		t: now + i * H, window: 'session', weightedTokens: 10000, predictedPct: 5.4, actualPct: 5
	}));
	const learned = s.learnedLimitSizes(observations, []);
	assert.equal(learned.session.limitTokens, 200000);
	assert.equal(learned.session.confidence, 'medium');
	const acc = s.forecastAccuracy(observations);
	assert.ok(Math.abs(acc.medianErrorFactor - 1.08) < 0.01);
	assert.ok(acc.uncertaintyFactor >= 1.08 && acc.uncertaintyFactor < 1.68);
	const usage = {
		five_hour: { utilization: 90, resets_at: new Date(now + 2 * H).toISOString(), window_hours: 5 },
		seven_day: { utilization: 40, resets_at: new Date(now + 3 * D).toISOString(), window_hours: 168 }
	};
	const f = s.preSendForecast({
		draftTokens: 2000, contextTokens: 100000, cacheWarm: false, effort: 'high',
		usage, observations, settings: { peakStartHour: 0, peakEndHour: 0 }, nowMs: now
	});
	assert.ok(f.weightedTokens > 50000);
	assert.ok(f.session.pct > f.session.low && f.session.high > f.session.pct);
	assert.equal(f.session.fits, false); // 90% + big message does not fit
	assert.equal(f.firstToRunOut, 'session');
	assert.match(f.label, /estimated/);
	assert.equal(s.preSendForecast({ draftTokens: 0, usage }), null);
	const recorded = s.recordForecastObservation([], { t: now, window: 'weekly', weightedTokens: 5000, predictedPct: 1, actualPct: 0.5 });
	assert.equal(recorded[0].window, 'weekly');
	assert.equal(s.recordForecastObservation([], { weightedTokens: 0, actualPct: 1 }).length, 0);
});

test('3. attachment weighing: image patches, PDF pages, text bytes', () => {
	const sonnet = s.weighImage({ width: 1920, height: 1080, model: 'claude-sonnet-4' });
	const opus = s.weighImage({ width: 1920, height: 1080, model: 'claude-opus-4' });
	assert.ok(sonnet.tokens > 1200 && sonnet.tokens < 1900, `sonnet ${sonnet.tokens}`);
	assert.equal(opus.tokens, 2691); // ceil(1920/28)*ceil(1080/28), no downscale
	const pdf = s.weighAttachment({ name: 'a.pdf', mime: 'application/pdf', pages: 10 });
	assert.equal(pdf.low, 15000); assert.equal(pdf.high, 30000);
	const text = s.weighAttachment({ name: 'a.txt', bytes: 35000 });
	assert.equal(text.tokens, 10000);
	assert.ok(text.low < text.tokens && text.high > text.tokens);
	const all = s.weighAttachments([{ name: 'a.txt', bytes: 3500 }, { name: 'b.pdf', pages: 2 }]);
	assert.equal(all.count, 2); assert.ok(all.high > all.low);
	assert.equal(s.pdfPageCountFromText('/Type /Page /Type /Page /Type /Pages /Count 2'), 2);
});

test('5. burn split new work vs cached re-reads + routine advisor', () => {
	const history = Array.from({ length: 8 }, (_, i) => ({
		t: now + i * H, session: i * 5, weekly: i, contextTokens: 150000, cacheWarm: false, model: 'claude-opus-4'
	}));
	const split = s.burnRateSplit(history, { model: 'opus' });
	assert.ok(split.totalPerHour > 0);
	assert.ok(split.cachedRereadPerHour > split.newWorkPerHour); // huge cold context dominates
	assert.ok(split.rereadShare > 0.5 && split.rereadShare <= 0.9);
	assert.match(split.label, /modelled/);
	assert.equal(s.burnRateSplit([], {}), null);
});

test('6+7. provenance tags, peak/effort weighting', () => {
	const rows = s.provenanceRows({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } },
		{ calibrated: { tier: 'calibrated' } });
	assert.equal(rows.find((r) => r.label === 'Session %').provenance, 'official');
	assert.equal(rows.find((r) => r.label === 'Context tokens').provenance, 'estimated');
	// Wednesday 12:00 UTC; local hour depends on TZ, so pin via settings 0-24
	const peak = s.peakHourInfo(now, { peakStartHour: 0, peakEndHour: 24, peakMultiplier: 1.5 });
	assert.ok(peak.isPeak && peak.multiplier === 1.5);
	const off = s.peakHourInfo(now, { peakStartHour: 0, peakEndHour: 0 });
	assert.ok(!off.isPeak && off.multiplier === 1);
	// Effort sets the assumed reply length once: max is 5x medium's output.
	const outputOf = (effort) => s.preSendForecast({ draftTokens: 1000, effort, settings: { peakStartHour: 0, peakEndHour: 0 }, nowMs: now }).weightedTokens - 1000;
	assert.ok(Math.abs(outputOf('max') / outputOf('medium') - 5) < 0.05, `${outputOf('max')} / ${outputOf('medium')}`);
	assert.ok(outputOf('low') < outputOf('medium'));
	const settings = s.normalizeSettings({ usageDisplay: 'remaining', effortLevel: 'high', peakMultiplier: 9 });
	assert.equal(settings.usageDisplay, 'remaining');
	assert.equal(settings.peakMultiplier, 1.25); // out of range rejected
});

test('8. multi-account profiles + enterprise/API spend defensive', () => {
	let profiles = s.upsertProfile({}, 'org-a', {
		usage: { five_hour: { utilization: 40 }, seven_day: { utilization: 50 }, org: { name: 'me@example.com' } },
		history: [{ t: now, session: 40, weekly: 50 }]
	}, now);
	profiles = s.upsertProfile(profiles, 'org-b', {
		usage: { five_hour: null, seven_day: { utilization: 70 }, plan: 'Ultra' }, history: []
	}, now + H);
	const rows = s.listProfiles(profiles);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].accountId, 'org-b'); // most recent first
	assert.equal(rows[0].sessionPct, null);
	assert.equal(rows[1].label, 'account org-a'); // never the organization name
	const spend = s.parseSpendBuckets({
		enterprise: { month_to_date: 800, org_limit: 1000, currency: 'usd' },
		api_console: { total_spend: 42, daily: [{ date: '2026-12-22', amount: 3 }], keys: [{ name: 'prod', spent: 30 }] }
	});
	assert.equal(spend.enterprise.pct, 80);
	assert.equal(spend.apiSpend.spent, 42);
	assert.equal(spend.apiSpend.keys[0].name, 'prod');
	assert.equal(s.parseSpendBuckets({ five_hour: { utilization: 1 } }), null);
	const withSpend = s.parseUsageEndpoint({ seven_day: { utilization: 10 }, enterprise: { spent: 5, limit: 10 } });
	assert.equal(withSpend.enterprise.pct, 50);
});

test('9. attribution by model/day/conversation + period comparison', () => {
	const history = [];
	for (let i = 0; i < 20; i++) {
		history.push({
			t: now - (20 - i) * D, session: 10, weekly: i * 2,
			model: i % 2 ? 'claude-opus-4' : 'claude-sonnet-4',
			conversationId: i % 2 ? 'chat-a' : 'chat-b', project: 'proj'
		});
	}
	const byModel = s.attributionBreakdown(history, 'model');
	assert.equal(byModel.rows.length, 2);
	assert.ok(Math.abs(byModel.rows.reduce((a, r) => a + r.share, 0) - 1) < 0.001);
	assert.equal(s.attributionBreakdown(history, 'conversation').rows.length, 2);
	assert.ok(s.attributionBreakdown(history, 'day').rows.length >= 10);
	const cmp = s.periodComparison(history, now);
	assert.deepEqual(cmp.windows.map((w) => w.days), [7, 30]); // 90 days are kept: no whole 90 before the last 90
	assert.equal(cmp.windows[0].hasPrevious, true);
	assert.equal(cmp.windows[1].hasPrevious, false); // only 20 days recorded
	assert.ok(cmp.windows[0].current > 0);
});

test('10. snapshot export + MCP/statusline companion', () => {
	const usage = { five_hour: { utilization: 73 }, seven_day: { utilization: 41 }, buckets: [{ label: 'Opus', pct: 95 }] };
	const snap = s.snapshotExport({ usage, history: [{ t: now, session: 73, weekly: 41 }], updatedAt: now });
	assert.equal(snap.binding.label, 'Opus');
	assert.match(statuslineText(snap), /^Claude session 73% · weekly 41% · Opus 95%( \(export \d+h old\))?$/);
	assert.equal(usageSummary(snap).session_5h.provenance, 'official');
	assert.equal(usageSummary(null).available, false);
	const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, snap);
	assert.equal(init.result.serverInfo.name, 'claude-counter');
	const tools = handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, snap);
	assert.deepEqual(tools.result.tools.map((t) => t.name), ['get_usage', 'get_statusline']);
	const call = handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_usage' } }, snap);
	assert.match(call.result.content[0].text, /"pct": 73/);
	assert.equal(handleMcpMessage({ method: 'notifications/initialized' }, snap), null);
});

test('11. weekly digest local + Monday gate', () => {
	const history = Array.from({ length: 14 }, (_, i) => ({
		t: now - (13 - i) * 12 * H, session: 10 + i, weekly: i * 3, model: 'claude-sonnet-4'
	}));
	const digest = s.weeklyDigest(history, { seven_day: { utilization: 60 } }, now);
	assert.ok(digest.totalPoints > 0);
	assert.match(digest.markdown, /weekly digest/);
	assert.match(digest.markdown, /local history only/);
	const monday = Date.parse('2026-12-21T09:00:00'); // local Monday
	assert.equal(new Date(monday).getDay(), 1);
	// Opt-in: no explicit weeklyDigest=true, no Monday notification.
	assert.ok(!s.shouldSendWeeklyDigest(null, monday, {}));
	assert.ok(s.shouldSendWeeklyDigest(null, monday, { weeklyDigest: true }));
	assert.ok(!s.shouldSendWeeklyDigest(s.weekKey(monday), monday, { weeklyDigest: true }));
	assert.ok(!s.shouldSendWeeklyDigest(null, monday, { weeklyDigest: false }));
	assert.ok(!s.shouldSendWeeklyDigest(null, now, { weeklyDigest: true })); // Wednesday
});

test('12. streaming double-count guard', () => {
	assert.equal(s.measuredInputTokensFinal({ type: 'message_start', message: { usage: { input_tokens: 100 }, stop_reason: null } }), null);
	assert.equal(s.measuredInputTokensFinal({ usage: { input_tokens: 100 }, stop_reason: null }), null);
	assert.equal(s.measuredInputTokensFinal({ usage: { input_tokens: 100 }, stop_reason: 'end_turn' }), 100);
	assert.equal(s.measuredInputTokensFinal({ usage: { input_tokens: 100 } }), 100); // final payload, no field
});

test('history meta fields survive normalize/append (attribution inputs)', () => {
	const h = s.appendHistory([], { five_hour: { utilization: 10 }, seven_day: { utilization: 20 } }, now, {
		model: 'claude-opus-4', contextTokens: 50000, weightedTokens: 9000,
		accountId: 'org-a', conversationId: 'chat-a', project: 'proj', cacheWarm: true, effort: 'high'
	});
	assert.equal(h[0].weightedTokens, 9000);
	assert.equal(h[0].conversationId, 'chat-a');
	assert.equal(h[0].cacheWarm, true);
	const obs = s.observationsFromHistory([
		{ t: now, session: 10, weekly: 20 },
		{ t: now + H, session: 15, weekly: 21, weightedTokens: 10000 }
	]);
	assert.equal(obs.length, 2);
	assert.equal(s.learnedLimitSizes([], [
		{ t: now, session: 10, weekly: 20 },
		{ t: now + H, session: 15, weekly: 21, weightedTokens: 10000 }
	]).session.limitTokens, 200000);
});

test('first forecasts cost more in a large chat and with a cold cache', () => {
	const history = Array.from({ length: 11 }, (_, i) => ({
		t: now - (10 - i) * 60000, session: i * 4, weekly: 10 + i, contextTokens: 20000, cacheWarm: true
	}));
	const cost = (contextTokens, cacheWarm) => s.preSendForecast({
		draftTokens: 500, contextTokens, cacheWarm, history, usage: { five_hour: { utilization: 20 } }, settings: { peakMultiplier: 1 }, nowMs: now
	}).session.pct;
	assert.ok(Math.abs(cost(20000, true) - 4) < 0.01); // a typical send costs the typical jump
	assert.ok(cost(150000, true) > 1.5 * cost(20000, true));
	assert.ok(cost(150000, false) > 3 * cost(150000, true));
});

test('limit size on whole percents: totals, zero rises included', () => {
	// 0.25 points a send at a 4M limit, read as 0, 0, 0, 1, ...
	const log = Array.from({ length: 40 }, (_, i) => ({ t: now + i, window: 'session', weightedTokens: 10000, predictedPct: 0.25, actualPct: i % 4 === 3 ? 1 : 0 }));
	const { session } = s.learnedLimitSizes(log);
	assert.equal(session.limitTokens, 4000000); // the visible rises alone say 1M
	assert.equal(session.samples, 10);
	assert.equal(s.forecastAccuracy(log).biasFactor, 1);
	assert.equal(s.recordForecastObservation([], log[0]).length, 1);
	assert.equal(s.recordForecastObservation([], { ...log[0], actualPct: -1 }).length, 0);
	assert.equal(s.learnedLimitSizes(log.slice(0, 3)).session, null); // nothing visible yet
	const stats = s.replyCostStats(log, { five_hour: { utilization: 50 } });
	assert.equal(stats.repliesLeft.median, 200);
	assert.equal(s.replyCostStats(log.slice(0, 4), { five_hour: { utilization: 50 } }).repliesLeft, null);
});

test('limit size ignores sends cut short at 100%, in history and in the log', () => {
	const levels = [60, 70, 80, 90, 100, 100, 100, 100];
	const history = levels.map((session, i) => ({ t: now - (levels.length - i) * 60000, session, weekly: 1, ...(i ? { weightedTokens: 10000 } : {}) }));
	const log = history.slice(1).map((p, i) => ({ t: p.t, window: 'session', weightedTokens: 10000, actualPct: p.session - levels[i] }));
	for (const observations of [[], log]) {
		const size = s.learnedLimitSizes(observations, history).session;
		assert.equal(size.limitTokens, 100000); // counting the capped sends says 175,000
		assert.equal(size.samples, 3);
	}
});

test('files whose size hides their text are unknown, and no forecast pretends otherwise', () => {
	for (const att of [{ name: 'Report.DOCX', bytes: 2e6 }, { name: 'a.zip', bytes: 5e6 }, { name: 'clip', mime: 'video/mp4', bytes: 9e6 }]) {
		assert.equal(s.weighAttachment(att).kind, 'unknown');
		assert.equal(s.preSendForecast({ draftTokens: 500, attachments: [{ name: 'a.txt', bytes: 3500 }, att], nowMs: now }), null);
	}
	const csv = s.weighAttachment({ name: 'data.csv', mime: 'application/vnd.ms-excel', bytes: 3500 }); // as Windows labels it
	assert.equal(csv.kind, 'text');
	assert.equal(csv.tokens, 1000);
});

test('one send in both the log and history counts once, even if the rises differ', () => {
	const history = [0, 5, 10.2, 15].map((session, i) => ({ t: now + i * 60000, session, weekly: 1, ...(i ? { weightedTokens: 10000 } : {}) }));
	const log = [1, 2, 3].map((i) => ({ t: now + i * 60000, window: 'session', weightedTokens: 10000, actualPct: 5.1 }));
	assert.equal(s.learnedLimitSizes(log, history).session.samples, 3);
});

test('replies left: this model, last week only', () => {
	const obs = (model, actualPct, t) => Array.from({ length: 5 }, (_, i) => ({ t: t + i, window: 'session', weightedTokens: 1000, actualPct, model }));
	const log = [...obs('claude-opus-5-6', 25, now - 20 * D), ...obs('claude-opus-5-6', 5, now), ...obs('claude-haiku-5-5', 0.5, now)];
	assert.equal(s.replyCostStats(log, { five_hour: { utilization: 50 } }, null, 'claude-opus-5-6').repliesLeft.median, 10);
});

const flat = { peakStartHour: 0, peakEndHour: 0, peakMultiplier: 1 };
test('pre-send weight follows the model\'s own cache, output and long-prompt rates', () => {
	const weight = (model, cacheWarm, contextTokens = 100000) => s.preSendForecast({
		draftTokens: 1000, expectedOutputTokens: 1000, contextTokens, cacheWarm, model, settings: flat, nowMs: now }).weightedTokens;
	assert.equal(weight('claude-opus-5-6', true), 11000); // 1,000 + 5% of 100,000 + 5 x 1,000
	assert.equal(weight('claude-opus-5', true), 16000); // 10% cache reads
	assert.equal(weight('claude-fable-5-2', true), 8500); // 2.5% cache reads
	assert.equal(weight('claude-opus-5-6', false), 131000); // a cold cache is written at 1.25x
	assert.equal(weight('claude-opus-5-6', true, -5000), 6000);
	// Haiku 5.5 past 100K tokens: every rate is 5x its standard one.
	assert.equal(weight('claude-haiku-5-5', false, 200000), 5 * (1000 + 250000 + 5000));
	// The cold-minus-warm gap is the penalty cacheEconomics prices.
	for (const model of ['claude-opus-5-6', 'claude-sonnet-4-6', 'claude-haiku-5-5']) {
		const { penaltyUsd } = s.cacheEconomics({ contextTokens: 50000, model });
		const gap = weight(model, false, 50000) - weight(model, true, 50000);
		assert.ok(Math.abs(gap * s.pricingFor(model).input / 1e6 - penaltyUsd) < 1e-5, model);
	}
});

test('pre-send band admits what is guessed: attachment size, rounded caps, ended windows', () => {
	const observations = Array.from({ length: 20 }, (_, i) => ['session', 'weekly'].map((window) =>
		({ t: now - i * 60000, window, weightedTokens: 10000, predictedPct: 1, actualPct: 1.02 }))).flat();
	const usage = (over = {}) => ({
		five_hour: { utilization: 97, resets_at: new Date(now + H).toISOString(), window_hours: 5 },
		seven_day: { utilization: 1, resets_at: new Date(now + D).toISOString(), window_hours: 168 }, ...over });
	const send = (extra) => s.preSendForecast({ draftTokens: 2000, usage: usage(), observations, settings: flat, model: 'claude-opus-5-6', nowMs: now, ...extra });
	const width = (w) => w.high / w.low;
	const known = send({ attachmentTokens: 3000 }), guessed = send({ attachments: [{ name: 'a.pdf' }] });
	assert.equal(guessed.weightedTokens, known.weightedTokens);
	assert.ok(width(guessed.session) > 1.2 * width(known.session));
	assert.ok(guessed.session.low < guessed.session.pct && guessed.session.pct < guessed.session.high);
	// 3% of a cap against 1% of the week could be 2.5 / 1.5 or 3.5 / 0.5.
	const cap = (pct, week) => send({ usage: usage({ seven_day: { ...usage().seven_day, utilization: week }, buckets: [{ key: 'seven_day_opus', label: 'Opus', pct, window_hours: 168 }] }) });
	const small = cap(3, 1), large = cap(90, 45), exact = cap(3.1, 1.2);
	assert.ok(width(small.bucket) > 3 * width(small.weekly));
	assert.ok(width(large.bucket) < 1.05 * width(large.weekly));
	assert.ok(Math.abs(width(exact.bucket) - width(exact.weekly)) < 1e-9);
	// 97% belonged to a window that has since reset: no verdict from it.
	const ended = send({ usage: usage({ five_hour: { utilization: 97, resets_at: new Date(now - H).toISOString(), window_hours: 5 } }) });
	assert.ok(ended.session.pct > 0);
	assert.equal(ended.session.fits, null);
	assert.equal(ended.session.afterPct, null);
});
