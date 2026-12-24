import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');

const usage = (session, weekly) => ({
	five_hour: { utilization: session, resets_at: null },
	seven_day: { utilization: weekly, resets_at: null }
});

test('normalizeHistory memoizes by identity but sees in-place push', () => {
	const raw = [{ t: 1000, session: 10, weekly: 5 }];
	const a = shared.normalizeHistory(raw);
	assert.equal(shared.normalizeHistory(raw), a);
	assert.equal(shared.normalizeHistory(a), a); // fixed point
	raw.push({ t: 2000, session: 20, weekly: 6 });
	const b = shared.normalizeHistory(raw);
	assert.notEqual(b, a);
	assert.equal(b.length, 2);
});

test('appendHistory fast path on trusted history stays correct + capped', () => {
	const now = Date.now();
	let h = shared.compactHistory(
		Array.from({ length: 500 }, (_, i) => ({ t: now - (500 - i) * 3600000, session: i % 90, weekly: i % 40 })), now);
	for (let i = 1; i <= 50; i++) {
		h = shared.appendHistory(h, usage(50 + i * 0.1, 30), now + i * 600000, {});
	}
	assert.ok(h.length <= shared.HISTORY_MAX_POINTS);
	assert.ok(JSON.stringify(h).length <= 200 * 1024 + 512);
	assert.equal(h[h.length - 1].t, now + 50 * 600000);
	// Sorted ascending throughout
	for (let i = 1; i < h.length; i++) assert.ok(h[i].t >= h[i - 1].t);
});

test('appendHistory throttled skip returns same array (no storage write signal)', () => {
	const now = Date.now();
	const h = shared.normalizeHistory([{ t: now, session: 50, weekly: 30 }]);
	assert.equal(shared.appendHistory(h, usage(50.1, 30.1), now + 60000, {}), h);
});
