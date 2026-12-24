import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
const s = require('../src/shared/reliability.js');
require('../src/shared/storage.js');
const ev = require('../src/shared/events.js');

// Deterministic PRNG (mulberry32) so failures reproduce exactly.
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a |= 0; a = (a + 0x6D2B79F5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const JUNK = [null, undefined, NaN, Infinity, -Infinity, '', 'x', [], {}, [null], { a: 1 },
	0, -1, 1e308, true, '__proto__', '2026-13-45T99:99:99Z'];
function junkValue(rand, depth = 0) {
	const r = rand();
	if (depth > 2 || r < 0.55) return JUNK[Math.floor(rand() * JUNK.length)];
	if (r < 0.75) return Array.from({ length: Math.floor(rand() * 5) }, () => junkValue(rand, depth + 1));
	const keys = ['five_hour', 'seven_day', 'utilization', 'resets_at', 'limits', 'buckets',
		't', 'session', 'weekly', 'model', 'pct', 'window_hours', 'credits', 'plan'];
	const out = {};
	for (let i = 0; i < 4; i++) out[keys[Math.floor(rand() * keys.length)]] = junkValue(rand, depth + 1);
	return out;
}
const boundedPct = (v) => v === null || v === undefined
	|| (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100);

test('fuzz: parsers never throw and percentages stay bounded', () => {
	const rand = rng(0xC0FFEE);
	for (let i = 0; i < 3000; i++) {
		const raw = junkValue(rand);
		for (const parse of [s.parseUsageEndpoint, s.parseMessageLimit, s.parseLimitsArray]) {
			let out;
			assert.doesNotThrow(() => { out = parse(raw); });
			if (out && typeof out === 'object' && !Array.isArray(out)) {
				assert.ok(boundedPct(out.five_hour?.utilization), `five_hour ${out.five_hour?.utilization}`);
				assert.ok(boundedPct(out.seven_day?.utilization), `seven_day ${out.seven_day?.utilization}`);
				for (const b of Array.isArray(out.buckets) ? out.buckets : []) {
					assert.ok(boundedPct(b?.pct), `bucket pct ${b?.pct}`);
				}
			}
		}
		assert.doesNotThrow(() => s.classifyUsage(raw, null));
		assert.doesNotThrow(() => s.parseLimitRefused(raw, [null, 200, 429, 503][i % 4]));
		assert.doesNotThrow(() => s.extractStreamLimit(raw));
	}
});

test('fuzz: settings/history/events/bridge validation never throw', () => {
	const rand = rng(0xBADC0DE);
	for (let i = 0; i < 3000; i++) {
		const raw = junkValue(rand);
		assert.doesNotThrow(() => s.normalizeSettings(raw));
		const hist = s.normalizeHistory(Array.isArray(raw) ? raw : [raw]);
		assert.ok(Array.isArray(hist));
		for (const pt of hist) {
			assert.ok(Number.isFinite(pt.t));
			assert.ok(boundedPct(pt.session) && boundedPct(pt.weekly));
		}
		assert.doesNotThrow(() => s.compactHistory(hist, 1_800_000_000_000));
		assert.doesNotThrow(() => s.mergeHistory(hist, junkValue(rand)));
		assert.doesNotThrow(() => ev.detectEvents(raw, junkValue(rand), 1_800_000_000_000,
			{ currAt: junkValue(rand), prevAt: junkValue(rand) }));
		assert.doesNotThrow(() => s.validateBridgeRequest(raw));
		assert.doesNotThrow(() => s.validateBridgeEvent(raw));
		assert.doesNotThrow(() => s.mergeProfiles(raw, junkValue(rand)));
		assert.doesNotThrow(() => ev.formatPct(junkValue(rand), ['en', 'de', 'xx-YY', ''][i % 4]));
		assert.doesNotThrow(() => s.formatMoney(junkValue(rand), ['USD', 'XXX', ''][i % 3]));
	}
});

test('mergeHistory keeps same-ms points from different accounts', () => {
	const t = Date.now() - 60000;
	const a = [{ t, session: 10, weekly: 5, accountId: 'org-a' }];
	const b = [{ t, session: 80, weekly: 40, accountId: 'org-b' }];
	const merged = s.mergeHistory(a, b);
	assert.equal(merged.length, 2);
	// Idempotent: merging the result with itself changes nothing.
	assert.equal(s.mergeHistory(merged, merged).length, 2);
});

test('mergeProfiles unions histories, newer usage wins, proto keys dropped', () => {
	const t = Date.now() - 120000;
	const a = { 'org-a': { accountId: 'org-a', updatedAt: t, usage: { plan: 'old' },
		history: [{ t, session: 10, weekly: 5, accountId: 'org-a' }] } };
	const b = { 'org-a': { accountId: 'org-a', updatedAt: t + 1000, usage: { plan: 'new' },
		history: [{ t: t + 60000, session: 20, weekly: 6, accountId: 'org-a' }] },
		'__proto__': { accountId: 'x', updatedAt: t } };
	const merged = s.mergeProfiles(a, b);
	assert.equal(merged['org-a'].usage.plan, 'new');
	assert.equal(merged['org-a'].history.length, 2);
	assert.equal(Object.prototype.polluted, undefined);
	assert.ok(!Object.hasOwn(merged, '__proto__'));
});

test('detectEvents suppresses stale transitions', () => {
	const now = 1_800_000_000_000;
	const prev = { five_hour: { utilization: 90, resets_at: new Date(now + 3600000).toISOString() } };
	const curr = { five_hour: { utilization: 10, resets_at: new Date(now + 3600000).toISOString() } };
	assert.ok(ev.detectEvents(prev, curr, now).length > 0);
	// Snapshot discovered 2h later: not news.
	assert.equal(ev.detectEvents(prev, curr, now, { currAt: now - 2 * 3600000 }).length, 0);
	// Readings a day apart: cannot attribute.
	assert.equal(ev.detectEvents(prev, curr, now,
		{ currAt: now, prevAt: now - 24 * 3600000 }).length, 0);
	// Fresh pair still fires.
	assert.ok(ev.detectEvents(prev, curr, now,
		{ currAt: now, prevAt: now - 60000 }).length > 0);
});

test('dailyBudget spreads remaining weekly over days to reset', () => {
	const now = 1_800_000_000_000;
	const usage = { seven_day: { utilization: 30, resets_at: new Date(now + 3.5 * 86400000).toISOString() } };
	const b = s.dailyBudget(usage, now);
	assert.equal(b.remainingPct, 70);
	assert.ok(Math.abs(b.perDayPct - 20) < 0.01);
	assert.equal(s.dailyBudget(null, now), null);
	assert.equal(s.dailyBudget({ seven_day: { utilization: 30, resets_at: new Date(now - 1000).toISOString() } }, now), null);
});

test('replyCostStats: median, replies-left range, expensive chat', () => {
	const t = 1_800_000_000_000;
	const obs = [];
	for (let i = 0; i < 4; i++) obs.push({ t: t + i, window: 'session', weightedTokens: 1000, actualPct: 1, conversationId: 'cheap' });
	for (let i = 0; i < 4; i++) obs.push({ t: t + 10 + i, window: 'session', weightedTokens: 1000, actualPct: 3, conversationId: 'pricey' });
	const stats = s.replyCostStats(obs, { five_hour: { utilization: 40 } }, 'pricey');
	assert.equal(stats.samples, 8);
	assert.ok(stats.repliesLeft.low <= stats.repliesLeft.median);
	assert.ok(stats.repliesLeft.median <= stats.repliesLeft.high);
	assert.ok(stats.expensiveChat && stats.expensiveChat.ratio > 1.8);
	assert.equal(s.replyCostStats(obs.slice(0, 2), null), null);
});

test('audit regressions: hostile payloads cannot hang or crash parsers', () => {
	// Huge reset / window values: clamped, no RangeError, no long loop.
	const u = s.parseUsageEndpoint({ five_hour: { utilization: 10, resets_at: 9e18, window_hours: 1e9 } });
	assert.equal(u.five_hour.resets_at, null);
	assert.ok(u.five_hour.window_hours <= 24 * 31);
	const lim = s.parseLimitsArray({ limits: [{ type: 'weekly', utilization: 50, window: '999999999d' }] }, 1);
	assert.ok(lim.seven_day.window_hours <= 24 * 31);
	// Model bucket is not the session window.
	const mb = s.parseLimitsArray({ limits: [
		{ type: 'five_hour_opus', utilization: 80 }, { type: 'five_hour', utilization: 10 }] }, 1);
	assert.equal(mb.five_hour.utilization, 10);
	assert.equal(mb.buckets[0].label, 'Opus');
	// Bucket scale explicit: SSE fraction without windows key.
	assert.equal(s.parseMessageLimit({ windows: { '5h': { utilization: 0.1 } },
		seven_day_opus: { utilization: 0.5 } }).buckets[0].pct, 50);
	assert.equal(s.parseUsageEndpoint({ five_hour: { utilization: 10 }, windows: {},
		seven_day_opus: { utilization: 50 } }).buckets[0].pct, 50);
	// NaN bucket cannot become binding; rotating badge clamps.
	assert.equal(s.bindingUsage({ five_hour: { utilization: 90 },
		buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: NaN }] }).pct, 90);
	assert.match(s.badgeText({ buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 1234 }] },
		{ badgeMode: 'rotating' }, 0), /^O0$/); // clamped 100% used = 0% left
	// Invalid history timestamps dropped; heatmap/csv never throw.
	const hist = s.normalizeHistory([{ t: 1e308, session: 1, weekly: 2 }, { t: Date.now(), session: 3, weekly: 4 }]);
	assert.equal(hist.length, 1);
	assert.doesNotThrow(() => { s.usageHeatmap(hist); s.historyToCsv(hist); s.historyToJson(hist); });
	// NaN cost / huge composition stay finite.
	assert.ok(Number.isFinite(s.apiEquivalentCost({ inputTokens: NaN }).usd));
	assert.ok(Number.isFinite(s.contextComposition({ history: 1e308, tools: 1e308 }).used));
	// Queue arm expires instead of firing weeks later.
	const stale = s.queueReminderState({ resetMs: Date.now() - 30 * 86400000 }, null, Date.now());
	assert.equal(stale.shouldNotify, false);
	// New-model event reads bucket key/label, not only .model.
	const ev = s.detectEvents({ five_hour: { utilization: 10 } },
		{ five_hour: { utilization: 10 }, buckets: [{ key: 'seven_day_opus', label: 'Opus', pct: 5 }] },
		Date.now(), { currAt: Date.now(), prevAt: Date.now() - 60000 });
	assert.ok(ev.some((e) => e.kind === 'new-model-bucket'));
	// Limits array capped.
	const many = s.parseLimitsArray({ limits: Array.from({ length: 5000 }, (_, i) =>
		({ type: `x${i}`, utilization: 1 })) }, 1);
	assert.ok(many.limits.length <= 64);
});

test('fuzz: well-marked bridge messages with junk fields never throw or pass bad ids', () => {
	const rand = rng(0x5EED);
	// Objects whose String() throws, and arrays that coerce to valid ids.
	const hostile = () => (rand() < 0.5 ? junkValue(rand) : [{ toString: 1, valueOf: 1 }, ['org-a'], 42][Math.floor(rand() * 3)]);
	for (let i = 0; i < 3000; i++) {
		const orgId = hostile(), conversationId = hostile();
		const base = { cc: 'ClaudeCounter', requestId: 'r', ok: rand() < 0.5 };
		const payload = { orgId, conversationId, data: {}, input_tokens: hostile(), limits: hostile() };
		for (const kind of s.BRIDGE_KINDS) {
			const verdict = s.validateBridgeRequest({ ...base, type: 'cc:request', kind, payload });
			if (verdict.ok && kind !== 'ping') assert.equal(typeof orgId, 'string');
		}
		for (const type of s.BRIDGE_EVENT_TYPES) {
			const verdict = s.validateBridgeEvent({ ...base, type, payload });
			if (verdict.ok && type === 'cc:conversation') assert.equal(typeof conversationId, 'string');
		}
		assert.doesNotThrow(() => s.parseLimitRefused({ error: { type: hostile(), message: hostile(), retry_after: hostile() } }, 429));
	}
});

test('fuzz: snapshot and storage merges survive corrupt stored state', () => {
	const rand = rng(0xD15C);
	const keys = ['ccSnapshot', 'ccHistory', 'ccProfiles', 'ccForecastLog', 'ccContext', 'ccHistoryClearedAt', 'ccSettings'];
	const now = Date.now();
	for (let i = 0; i < 3000; i++) {
		const stored = Object.fromEntries(keys.map((k) => [k, junkValue(rand)]));
		const write = {
			ccSnapshot: s.makeSnapshot({ usage: { five_hour: { utilization: 10 } } }),
			ccHistory: [{ t: now, session: 10, weekly: 5 }, null],
			ccProfiles: { 'org-a': { accountId: 'org-a', updatedAt: now, history: [] } },
			ccForecastLog: []
		};
		const merged = s.mergeStorageWrite(stored, write, { orgId: 'org-a' });
		assert.ok(Array.isArray(merged.ccHistory));
		for (const smaller of s.quotaFallbackWrites(stored, merged)) {
			assert.ok(smaller.ccHistory.length <= 500);
		}
		const zero = s.makeSnapshot({ usage: { five_hour: { utilization: 0 } } });
		assert.doesNotThrow(() => s.mergeSnapshot({ usage: { five_hour: { utilization: 5 }, buckets: [junkValue(rand), { pct: 3 }] },
			updatedAt: junkValue(rand) }, zero));
		assert.doesNotThrow(() => s.mergeSnapshot(stored.ccSnapshot, zero));
	}
});
