#!/usr/bin/env node
// calibrate.mjs — measure messages-left error and the real coverage of the
// nominal 80% bands on synthetic traces. Synthetic, so it checks the math,
// not how any real account behaves.
// No network. Run: node scripts/calibrate.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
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
const now = Date.now();
const trueJump = 4; // each message costs 4 session points
const history = [{ t: now - 40 * 60000, session: 0, weekly: 10, model: 'claude-sonnet-4' }];
let session = 0;
for (let i = 0; i < 20; i++) {
	const noise = (rand() - 0.5) * 1.2;
	session = Math.min(99, session + trueJump + noise);
	history.push({ t: now - (19 - i) * 60000, session, weekly: 10 + i * 0.4, model: 'claude-sonnet-4' });
}
const usage = {
	five_hour: { utilization: session, resets_at: new Date(now + 2 * 3600000).toISOString() },
	seven_day: { utilization: 18, resets_at: new Date(now + 3 * 86400000).toISOString() }
};
const range = require('../src/shared/usage.js').estimateMessagesRange(history, usage);
const left = analytics.messagesLeftV2(history, usage, { model: 'claude-sonnet-4' });
const trueLeft = Math.floor((100 - session) / trueJump);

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
const coverage = left && left.range
	? (trueLeft >= left.range.low && trueLeft <= left.range.high)
	: false;

// Box-Muller; lognormal costs are right-skewed like real messages.
const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
const pctOf = (hits, n) => Number(((100 * hits) / n).toFixed(1));

// Session forecast: Poisson arrivals, lognormal costs, forecast mid-window,
// compare with where the same trace really ends.
const H = 3600000;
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
	trueJump,
	sessionUsed: Number(session.toFixed(2)),
	trueMessagesLeft: trueLeft,
	estimateRange: left?.range || range,
	rangeCoversTruth: coverage,
	forecastSamples: acc.samples,
	medianErrorFactor: acc.medianErrorFactor,
	uncertaintyFactor: acc.uncertaintyFactor,
	label: acc.label,
	sessionBandCoveragePct: sessionCoverage,
	sessionMeanErrorPts: Number(meanSessionError.toFixed(2)),
	sessionForecasts: sessionRuns,
	sessionRefused,
	preSendBandCoveragePctBySamples: bandCoverage
};
console.log(JSON.stringify(report, null, 2));
if (!coverage) {
	console.error('CALIBRATION: messages-left range missed the known truth');
	process.exit(1);
}
if (!(acc.medianErrorFactor > 0.9 && acc.medianErrorFactor < 1.4)) {
	console.error('CALIBRATION: forecast error factor outside expected band');
	process.exit(1);
}
if (incoherent) {
	console.error(`CALIBRATION: ${incoherent} session bands exclude their own point or spent quota`);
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
