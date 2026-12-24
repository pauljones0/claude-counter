import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
const usageApi = require('../src/shared/usage.js');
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
	const range = usageApi.estimateMessagesRange(history, usage);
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

test('reset and age labels localize when i18n is loaded', () => {
	const shared = require('../src/shared/core.js');
	assert.equal(shared.t('session', 'de'), 'Sitzung (5h)');
	assert.match(shared.resetLabel(Date.now() + 3600000, Date.now(), 'de'), /Reset/);
	assert.equal(shared.formatAge(Date.now() - 120000, Date.now(), 'fr'), 'il y a 2 min');
});
