#!/usr/bin/env node
// calibrate.mjs — measure messages-left and forecast error on synthetic traces.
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

const report = {
	trueJump,
	sessionUsed: Number(session.toFixed(2)),
	trueMessagesLeft: trueLeft,
	estimateRange: left?.range || range,
	rangeCoversTruth: coverage,
	forecastSamples: acc.samples,
	medianErrorFactor: acc.medianErrorFactor,
	uncertaintyFactor: acc.uncertaintyFactor,
	label: acc.label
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
