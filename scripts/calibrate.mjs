#!/usr/bin/env node
// calibrate.mjs — measure the real coverage of every nominal 80% band
// (messages left, session, weekly, pre-send, time to the limit) on synthetic
// traces. Synthetic, so it checks the math, not how any real account behaves.
// The weekly band constant was fitted to weekA with the main seed; the
// "held-out" rows use other seeds and a differently built week (weekB).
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

let rand = mulberry32(0xC0FFEE);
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

// The same with less tidy readings. "ifZerosDropped" is the error of
// counting only the sends that visibly moved a whole-percent reading.
const messyMessagesLeft = {};
const MESSY = {
	'whole percents': { round: true },
	'whole percents, cheap sends': { round: true, scale: 0.3 },
	'whole percents, some sends merged': { round: true, merge: 0.2 },
	'whole percents, another device': { round: true, other: 0.3 }
};
for (const [name, { round = false, scale = 1, merge = 0, other = 0 }] of Object.entries(MESSY)) {
	for (const n of [10, 40]) {
		let hits = 0, runs = 0, refused = 0, error = 0, naive = 0;
		for (let run = 0; run < 1500; run++) {
			const cost = (0.6 + rand() * 1.2) * scale;
			// What the quota loses per send from here, others' use included.
			const send = () => cost * Math.exp(0.6 * gauss()) + (rand() < other ? cost * Math.exp(0.6 * gauss()) : 0);
			const read = (v) => (round ? Math.round(v) : v);
			const history = [];
			let session = 100;
			for (let i = 0; i < n; i++) {
				const t = now - (n - i) * 60000;
				if (session > 50) { session = 0; history.push({ t: t - 30000, session, weekly: 1 }); }
				session += send();
				if (rand() < merge) continue; // its reading never came: the next one holds both
				history.push({ t, session: read(session), weekly: 1, weightedTokens: 9000 });
			}
			const used = rand() * 80;
			const est = analytics.messagesLeftV2(history, { five_hour: { utilization: read(used) } });
			if (!est) { refused++; continue; }
			runs++;
			let truth = 0;
			for (let level = used + send(); level <= 100; level += send()) truth++;
			if (truth >= est.range.low && truth <= est.range.high) hits++;
			error += (est.fresh - truth) / Math.max(1, truth);
			const seen = analytics.sessionJumps(history).map((j) => j.jump).filter((j) => j > 0);
			naive += ((100 - used) / (seen.reduce((a, b) => a + b, 0) / seen.length) - truth) / Math.max(1, truth);
		}
		messyMessagesLeft[`${name}, ${n} sends`] = { coveragePct: pctOf(hits, runs), meanErrorPct: pctOf(error, runs),
			meanErrorPctIfZerosDropped: pctOf(naive, runs), refused };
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

let incoherent = 0;
const isIncoherent = (f, current) => f.range.low > f.projectedFinishPct || f.projectedFinishPct > f.range.high || f.range.low < current;
/** Did the limit arrive inside [early, late]? No `late` means "maybe not
 * before the reset"; no etaRange means "not before the reset". */
const etaHeld = (f, hitAt) => (hitAt === null ? !f.etaRange?.late
	: !!f.etaRange && hitAt >= f.etaRange.early && (f.etaRange.late === null || hitAt <= f.etaRange.late));

// Session forecast: Poisson arrivals, lognormal costs, forecast mid-window,
// compare with where the same trace really ends. "late" starts watching
// only partway in, as when the browser is opened mid-session.
function sessionScenario({ late }) {
	let runs = 0, hits = 0, refused = 0, etaRuns = 0, etaHits = 0, error = 0;
	for (let run = 0; run < 2000; run++) {
		const start = now - (1 + rand() * 3) * H;
		const watchFrom = late ? start + rand() * 0.8 * (now - start) : start;
		const perHour = 4 + rand() * 8, cost = 0.8 + rand() * 1.2;
		const trace = late ? [] : [{ t: start, session: 0, weekly: 0 }];
		let level = 0, finish = 0, current = 0, hitAt = null;
		for (let t = start; ;) {
			t += (-Math.log(1 - rand()) / perHour) * H;
			if (t > start + 5 * H) break;
			level += cost * Math.exp(0.6 * gauss());
			finish = Math.min(100, level);
			if (level >= 100 && hitAt === null) hitAt = t;
			if (t <= now) { current = finish; if (t >= watchFrom) trace.push({ t, session: current, weekly: 0 }); }
		}
		const f = analytics.sessionForecast(trace, {
			five_hour: { utilization: current, window_hours: 5, resets_at: new Date(start + 5 * H).toISOString() }
		}, now);
		if (f.projectedFinishPct === null) { refused++; continue; }
		runs++;
		if (isIncoherent(f, current)) incoherent++;
		if (finish >= Math.min(100, f.range.low) && finish <= f.range.high) hits++;
		error += Math.min(100, f.projectedFinishPct) - finish;
		if (current < 100 && (f.etaRange || hitAt !== null)) { etaRuns++; if (etaHeld(f, hitAt)) etaHits++; }
	}
	return { coveragePct: pctOf(hits, runs), meanErrorPts: Number((error / runs).toFixed(2)), runs, refused,
		etaCoveragePct: pctOf(etaHits, etaRuns), etaRuns };
}
const session = { 'from the start': sessionScenario({ late: false }), 'watched from partway': sessionScenario({ late: true }) };

// Weekly forecast: forecast at a random moment, compare with where the
// week ends. Without history it is straight-line, with 4 weeks shaped.
/** Random waking hours, weekend share, and day-to-day swings. */
function weekA() {
	const wake = 6 + rand() * 6, awake = 8 + rand() * 8, weekend = rand();
	const perDay = 4 + rand() * 12, swing = 0.2 + rand() * 0.5;
	const days = new Map();
	return (t) => {
		const day = Math.floor(t / DAY), date = new Date(t), hour = date.getUTCHours();
		if (!days.has(day)) days.set(day, Math.exp(swing * gauss()) * (date.getUTCDay() % 6 ? 1 : weekend));
		return hour >= wake && hour < wake + awake && rand() < 0.6 ? (perDay / awake / 0.6) * days.get(day) * (0.5 + rand()) : 0;
	};
}
/** Work blocks that start and stop at random, a few set days off, odd
 * whole days skipped, and rare very heavy blocks. */
function weekB() {
	const off = new Set([Math.floor(rand() * 7), Math.floor(rand() * 7)]);
	const from = 7 + rand() * 4, until = from + 7 + rand() * 7, rate = 0.8 + rand() * 1.6;
	let on = false, block = 1, day = null, skipped = false;
	return (t) => {
		const date = new Date(t), hour = date.getUTCHours();
		if (day !== Math.floor(t / DAY)) { day = Math.floor(t / DAY); skipped = rand() < 0.1; on = false; }
		if (off.has(date.getUTCDay()) || skipped || hour < from || hour > until) { on = false; return 0; }
		if (!on && rand() < 0.45) { on = true; block = rand() < 0.1 ? 3 : 0.6 + rand() * 0.8; } else if (on && rand() < 0.3) on = false;
		return on ? rate * block : 0;
	};
}
const PARTS = [[0.03, 0.15], [0.15, 0.4], [0.4, 0.7], [0.7, 0.97]];
function weeklyScenario(makeWeek) {
	const out = {};
	for (const weeks of [0, 4]) {
		for (const [from, to] of PARTS) {
			let hits = 0, runs = 0, etaRuns = 0, etaHits = 0, error = 0;
			for (let run = 0; run < 600; run++) {
				const at = now - Math.floor(rand() * 168) * H;
				const start = at - Math.round((from + rand() * (to - from)) * 168) * H, reset = start + 7 * DAY;
				const burn = makeWeek(), history = [];
				let level = 0, current = 0, hitAt = null;
				for (let t = start - weeks * 7 * DAY; t < reset; t += H) {
					if ((start - t) % (7 * DAY) === 0) level = 0;
					level += burn(t);
					if (t >= start && level >= 100 && hitAt === null) hitAt = t + H;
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
				if (isIncoherent(f, current)) incoherent++;
				if (level >= f.range.low && level <= f.range.high) hits++;
				error += f.projectedFinishPct - level;
				if (f.etaRange || hitAt !== null) { etaRuns++; if (etaHeld(f, hitAt)) etaHits++; }
			}
			out[`${weeks ? 'shaped' : 'straight'}, ${from * 100}-${to * 100}% of week`] = {
				coveragePct: pctOf(hits, runs), meanErrorPts: Number((error / runs).toFixed(1)), etaCoveragePct: pctOf(etaHits, etaRuns), etaRuns };
		}
	}
	return out;
}
const weekly = { fitted: weeklyScenario(weekA) };
rand = mulberry32(0x5EED01);
weekly['held-out seed'] = weeklyScenario(weekA);
rand = mulberry32(0x5EED02);
weekly['held-out week'] = weeklyScenario(weekB);
rand = mulberry32(0x5EED03);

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

// Pre-send end to end: forecast from draft tokens, send, record, repeat.
// The hidden limit and a per-send cost error decide the real cost; it is
// read back exactly or in whole percents. Scored on the unrounded cost.
const preSend = {};
// In the last row every send has a PDF of unknown length, whose real size
// falls anywhere (log-uniform) in the range the forecast admits to.
for (const [name, { coarse = false, pdf = false }] of Object.entries({
	'exact readings': {}, 'whole percents': { coarse: true }, 'PDFs of unknown length': { pdf: true }
})) {
	let hits = 0, runs = 0, logError = 0;
	for (let run = 0; run < 150; run++) {
		const limit = 4e5 + rand() * 8e5, sigma = 0.1 + rand() * 0.4;
		let log = [], level = 0;
		for (let i = 0; i < 60; i++) {
			if (level > 80) level = 0;
			const read = (v) => (coarse ? Math.round(v) : v);
			const f = shared.preSendForecast({ draftTokens: Math.round(1000 * Math.exp(gauss())), expectedOutputTokens: 1000, ...(pdf ? { attachments: [{ name: 'a.pdf' }] } : {}), model: 'claude-sonnet-5-6',
				usage: { five_hour: { utilization: read(level) } }, observations: log, settings: { peakMode: 'off' }, nowMs: now });
			const range = pdf ? shared.weighAttachment({ name: 'a.pdf' }) : null;
			const extra = range ? range.low * (range.high / range.low) ** rand() - range.tokens : 0;
			const actual = 100 * (f.weightedTokens + extra) / limit * Math.exp(sigma * gauss());
			if (f.session && i >= 20) {
				runs++;
				if (actual >= f.session.low && actual <= f.session.high) hits++;
				logError += Math.log(f.session.pct / actual);
			}
			log = shared.recordForecastObservation(log, { t: now + run * DAY + i * 60000, window: 'session', weightedTokens: f.weightedTokens,
				predictedPct: f.session?.pct ?? null, actualPct: read(level + actual) - read(level), model: 'claude-sonnet-5-6' });
			level += actual;
		}
	}
	preSend[name] = { coveragePct: pctOf(hits, runs), typicalBiasPct: pctOf(Math.exp(logError / runs) - 1, 1), forecasts: runs };
}

// Sessions run into the limit, then a few sends on extra usage, which leave
// the reading at 100%. None of those shows its cost. "ifCapCounted" is the
// error of taking them at face value.
rand = mulberry32(0x5EED04);
const cappedHistory = {};
for (const extraSends of [0, 5, 15]) {
	let hits = 0, runs = 0, error = 0, naive = 0, sizeLog = 0;
	for (let run = 0; run < 1000; run++) {
		const cost = 3 + rand() * 5, limit = 4e5 + rand() * 8e5;
		const history = [{ t: now - 200 * 60000, session: 0, weekly: 1 }];
		const jumps = [];
		let level = 0, extra = extraSends, t = now - 190 * 60000;
		while (level < 100 || extra-- > 0) {
			const spent = cost * Math.exp(0.4 * gauss()), before = Math.min(100, level);
			level += spent;
			jumps.push(Math.min(100, level) - before);
			history.push({ t: t += 60000, session: Math.min(100, level), weekly: 1, weightedTokens: spent / 100 * limit });
		}
		history.push({ t: t + 60000, session: 0, weekly: 1 });
		const est = analytics.messagesLeftV2(history, { five_hour: { utilization: 0 } }, { nowMs: now });
		let truth = 0;
		for (let sum = cost * Math.exp(0.4 * gauss()); sum <= 100; sum += cost * Math.exp(0.4 * gauss())) truth++;
		runs++;
		if (truth >= est.range.low && truth <= est.range.high) hits++;
		error += (est.fresh - truth) / truth;
		naive += (100 / (jumps.reduce((a, b) => a + b, 0) / jumps.length) - truth) / truth;
		sizeLog += Math.log(shared.learnedLimitSizes([], history).session.limitTokens / limit);
	}
	cappedHistory[`${extraSends} sends at the limit`] = { coveragePct: pctOf(hits, runs), meanErrorPct: pctOf(error, runs),
		meanErrorPctIfCapCounted: pctOf(naive, runs), limitSizeBiasPct: pctOf(Math.exp(sizeLog / runs) - 1, 1) };
}

const report = {
	messagesLeft,
	messyMessagesLeft,
	cappedHistory,
	forecastSamples: acc.samples,
	medianErrorFactor: acc.medianErrorFactor,
	uncertaintyFactor: acc.uncertaintyFactor,
	label: acc.label,
	session,
	weekly,
	preSendBandCoveragePctBySamples: bandCoverage,
	preSend
};
console.log(JSON.stringify(report, null, 2));
// Steady costs may over-cover: that range has a deliberate 15% floor.
if (Object.values(messagesLeft).some((m) => m.coveragePct < 72)
	|| Object.entries(messagesLeft).some(([key, m]) => !key.startsWith('skew 0.2') && m.coveragePct > 92)) {
	console.error('CALIBRATION: messages-left coverage outside 72-92% (nominal 80%)');
	process.exit(1);
}
// Whole percents may over-cover (rounding looks like cost noise). Merged
// sends make each message look dearer: that may only ever undercount.
if (Object.entries(messyMessagesLeft).some(([key, m]) => m.meanErrorPct > 10
	|| (!key.includes('merged') && (m.coveragePct < 72 || m.meanErrorPct < -10)))) {
	console.error('CALIBRATION: messages-left on whole-percent readings is biased or under-covers');
	process.exit(1);
}
if (Object.values(cappedHistory).some((m) => m.coveragePct < 72 || Math.abs(m.meanErrorPct) > 10 || Math.abs(m.limitSizeBiasPct) > 5)) {
	console.error('CALIBRATION: history that reached the limit biases messages left or the learned limit size');
	process.exit(1);
}
// The factor is at least 1 by definition. The simulated errors, at most
// about 1.35x, put its true median near 1.1x.
if (!(acc.medianErrorFactor > 1.03 && acc.medianErrorFactor < 1.2)) {
	console.error('CALIBRATION: forecast error factor outside expected band');
	process.exit(1);
}
if (incoherent) {
	console.error(`CALIBRATION: ${incoherent} forecast bands exclude their own point or spent quota`);
	process.exit(1);
}
// Nominal 80%, with slack for the normal approximation on lumpy traces.
if (Object.values(session).some((s) => s.coveragePct < 72 || s.coveragePct > 92 || Math.abs(s.meanErrorPts) > 5 || s.etaCoveragePct < 72)) {
	console.error('CALIBRATION: session band or time-to-limit coverage under 72% or over 92%, or biased by over 5 points');
	process.exit(1);
}
if (Object.values(bandCoverage).some((c) => c < 72 || c > 92)) {
	console.error('CALIBRATION: pre-send band coverage outside 72-92% (nominal 80%)');
	process.exit(1);
}
// Held-out weeks get more slack, not a refit: tuning to them would make
// them part of the fit. The report shows where they fall short of 80%.
for (const [name, rows] of Object.entries(weekly)) {
	const [low, high] = name === 'held-out week' ? [60, 95] : [70, 92];
	if (Object.values(rows).some((r) => r.coveragePct < low || r.coveragePct > high || r.etaCoveragePct < low)) {
		console.error(`CALIBRATION: weekly band coverage outside ${low}-${high}% (${name}, nominal 80%)`);
		process.exit(1);
	}
	// In the first days a straight line cannot know the rest of the week.
	if (Object.entries(rows).some(([key, r]) => !key.includes(', 3-15%') && Math.abs(r.meanErrorPts) > 5)) {
		console.error(`CALIBRATION: weekly forecast biased by over 5 points (${name})`);
		process.exit(1);
	}
}
if (Object.values(preSend).some((p) => p.coveragePct < 72 || p.coveragePct > 92 || Math.abs(p.typicalBiasPct) > 10)) {
	console.error('CALIBRATION: end-to-end pre-send forecast biased or outside 72-92% coverage');
	process.exit(1);
}
