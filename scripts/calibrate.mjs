#!/usr/bin/env node
// calibrate.mjs — measure the real coverage of every nominal 80% band
// (messages left, session, weekly, pre-send) on synthetic traces. Synthetic, so it checks the math,
// not how any real account behaves.
// No network. Run: node scripts/calibrate.mjs
import { createRequire } from 'node:module';
process.env.TZ = 'UTC'; // forecasts use local hours; keep runs identical everywhere
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/events.js');
require('../src/shared/analytics.js');
const analytics = require('../src/shared/analytics.js');
const shared = require('../src/shared/advanced.js');

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0; a = (a + 0x6D2B79F5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const rand = mulberry32(0xC0FFEE);
const H = 3600000, DAY = 24 * H;
const now = Date.parse('2026-12-23T12:00:00Z');
// Box-Muller; lognormal costs are right-skewed like real messages.
const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const pctOf = (hits, n) => Number(((100 * hits) / n).toFixed(1));

// Messages left: n past sends, then keep sending until the limit and count.
const messagesLeft = {};
for (const sigma of [0.2, 0.6, 1]) {
	for (const n of [3, 10, 40]) {
		let hits = 0, error = 0, medianError = 0;
		const runs = 1500;
		for (let run = 0; run < runs; run++) {
			const cost = 0.6 + rand() * 1.2;
			const send = () => Math.min(49, Math.max(0.06, cost * Math.exp(sigma * gauss())));
			// Start a new session at 50%, so n sends fit whatever they cost.
			const history = [];
			let session = 100;
			for (let i = 0; i < n; i++) {
				const t = now - (n - i) * 60000;
				if (session > 50) { session = 0; history.push({ t: t - 30000, session, weekly: 1 }); }
				session += send();
				history.push({ t, session, weekly: 1, weightedTokens: 9000 });
			}
			const used = rand() * 80;
			const est = analytics.messagesLeftV2(history, { five_hour: { utilization: used } });
			let truth = 0;
			for (let level = used + send(); level <= 100; level += send()) truth++;
			if (truth >= est.range.low && truth <= est.range.high) hits++;
			error += (est.fresh - truth) / Math.max(1, truth);
			medianError += (Math.floor((100 - used) / est.medianJump) - truth) / Math.max(1, truth);
		}
		messagesLeft[`skew ${sigma}, ${n} sends`] = {
			coveragePct: pctOf(hits, runs), meanErrorPct: pctOf(error, runs), meanErrorPctIfMedian: pctOf(medianError, runs)
		};
	}
}

const observations = [];
for (let i = 0; i < 40; i++) {
	const predicted = 3.2 + (rand() - 0.5) * 0.8;
	const actual = 3.2 + (rand() - 0.5) * 1.0;
	observations.push({
		t: now - (40 - i) * 60000, window: 'session', weightedTokens: 12000,
		predictedPct: predicted, actualPct: actual, model: 'claude-sonnet-4'
	});
}
const acc = shared.forecastAccuracy(observations);

// Session forecast: Poisson arrivals, lognormal costs, forecast mid-window,
// compare with where the same trace really ends.
let sessionRuns = 0, sessionHits = 0, sessionRefused = 0, incoherent = 0;
const sessionErrors = [];
for (let run = 0; run < 2000; run++) {
	const start = now - (1 + rand() * 3) * H;
	const perHour = 4 + rand() * 8, cost = 0.8 + rand() * 1.2;
	const trace = [{ t: start, session: 0, weekly: 0 }];
	let level = 0, finish = 0, current = 0;
	for (let t = start; ;) {
		t += (-Math.log(1 - rand()) / perHour) * H;
		if (t > start + 5 * H) break;
		level += cost * Math.exp(0.6 * gauss());
		finish = Math.min(100, level);
		if (t <= now) { current = finish; trace.push({ t, session: current, weekly: 0 }); }
	}
	const f = analytics.sessionForecast(trace, {
		five_hour: { utilization: current, window_hours: 5, resets_at: new Date(start + 5 * H).toISOString() }
	}, now);
	if (f.projectedFinishPct === null) { sessionRefused++; continue; }
	sessionRuns++;
	if (f.range.low > f.projectedFinishPct || f.projectedFinishPct > f.range.high || f.range.low < current) incoherent++;
	if (finish >= Math.min(100, f.range.low) && finish <= f.range.high) sessionHits++;
	sessionErrors.push(Math.min(100, f.projectedFinishPct) - finish);
}
const sessionCoverage = pctOf(sessionHits, sessionRuns);
const meanSessionError = sessionErrors.reduce((a, b) => a + b, 0) / sessionErrors.length;

// Weekly forecast: random waking hours, weekend share, and day-to-day
// swings; forecast at a random moment, compare with where the week ends.
// Without history the forecast is straight-line, with 4 weeks shaped.
const weeklyCoverage = {};
for (const weeks of [0, 4]) {
	for (const [from, to] of [[0.03, 0.15], [0.15, 0.4], [0.4, 0.7], [0.7, 0.97]]) {
		let hits = 0, runs = 0;
		for (let run = 0; run < 600; run++) {
			const at = now - Math.floor(rand() * 168) * H;
			const start = at - Math.round((from + rand() * (to - from)) * 168) * H, reset = start + 7 * DAY;
			const wake = 6 + rand() * 6, awake = 8 + rand() * 8, weekend = rand();
			const perDay = 4 + rand() * 12, swing = 0.2 + rand() * 0.5;
			const days = new Map(), history = [];
			let level = 0, current = 0;
			for (let t = start - weeks * 7 * DAY; t < reset; t += H) {
				if ((start - t) % (7 * DAY) === 0) level = 0;
				const day = Math.floor(t / DAY), date = new Date(t), hour = date.getUTCHours();
				if (!days.has(day)) days.set(day, Math.exp(swing * gauss()) * (date.getUTCDay() % 6 ? 1 : weekend));
				if (hour >= wake && hour < wake + awake && rand() < 0.6) level += (perDay / awake / 0.6) * days.get(day) * (0.5 + rand());
				if (t >= at) continue;
				history.push({ t: t + H, session: 1, weekly: Math.min(100, level) });
				if (t >= start) current = level;
			}
			if (current >= 99) continue;
			const f = analytics.weeklyForecast(history, {
				seven_day: { utilization: current, resets_at: new Date(reset).toISOString() }
			}, at);
			if (!f.range) continue;
			runs++;
			if (f.range.low > f.projectedFinishPct || f.projectedFinishPct > f.range.high || f.range.low < current) incoherent++;
			if (level >= f.range.low && level <= f.range.high) hits++;
		}
		weeklyCoverage[`${weeks ? 'shaped' : 'straight'}, ${from * 100}-${to * 100}% of week`] = pctOf(hits, runs);
	}
}

// Pre-send band: fit uncertainty on n past errors, score the next message.
const bandCoverage = {};
for (const n of [3, 10, 40, 150]) {
	let hits = 0;
	const runs = 2000;
	for (let run = 0; run < runs; run++) {
		const sigma = 0.1 + rand() * 0.5;
		const past = Array.from({ length: n }, (_, i) => ({
			t: now + i, window: 'session', weightedTokens: 12000, predictedPct: 3, actualPct: 3 * Math.exp(sigma * gauss())
		}));
		const u = shared.forecastAccuracy(past, 'session').uncertaintyFactor;
		if (Math.abs(sigma * gauss()) <= Math.log(u)) hits++;
	}
	bandCoverage[n] = pctOf(hits, runs);
}

const report = {
	messagesLeft,
	forecastSamples: acc.samples,
	medianErrorFactor: acc.medianErrorFactor,
	uncertaintyFactor: acc.uncertaintyFactor,
	label: acc.label,
	sessionBandCoveragePct: sessionCoverage,
	sessionMeanErrorPts: Number(meanSessionError.toFixed(2)),
	sessionForecasts: sessionRuns,
	sessionRefused,
	weeklyBandCoveragePct: weeklyCoverage,
	preSendBandCoveragePctBySamples: bandCoverage
};
console.log(JSON.stringify(report, null, 2));
// Steady costs may over-cover: that range has a deliberate 15% floor.
if (Object.values(messagesLeft).some((m) => m.coveragePct < 72)
	|| Object.entries(messagesLeft).some(([key, m]) => !key.startsWith('skew 0.2') && m.coveragePct > 92)) {
	console.error('CALIBRATION: messages-left coverage outside 72-92% (nominal 80%)');
	process.exit(1);
}
if (!(acc.medianErrorFactor > 0.9 && acc.medianErrorFactor < 1.4)) {
	console.error('CALIBRATION: forecast error factor outside expected band');
	process.exit(1);
}
if (incoherent) {
	console.error(`CALIBRATION: ${incoherent} forecast bands exclude their own point or spent quota`);
	process.exit(1);
}
// Nominal 80%, with slack for the normal approximation on lumpy traces.
if (sessionCoverage < 72 || sessionCoverage > 92) {
	console.error('CALIBRATION: session band coverage outside 72-92% (nominal 80%)');
	process.exit(1);
}
if (Object.values(bandCoverage).some((c) => c < 72 || c > 92)) {
	console.error('CALIBRATION: pre-send band coverage outside 72-92% (nominal 80%)');
	process.exit(1);
}
if (Object.values(weeklyCoverage).some((c) => c < 70 || c > 92)) {
	console.error('CALIBRATION: weekly band coverage outside 70-92% (nominal 80%)');
	process.exit(1);
}
