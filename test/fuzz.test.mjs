import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { plain, makeClock, makeContext, runSource } from './helpers/vm-app.mjs';
import './helpers/fixed-clock.mjs';

const require = createRequire(import.meta.url);
require('../src/shared/core.js');
require('../src/shared/usage.js');
require('../src/shared/i18n.js');
require('../src/shared/analytics.js');
require('../src/shared/advanced.js');
const s = require('../src/shared/reliability.js');
require('../src/shared/storage.js');
require('../src/shared/transfer.js');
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
		// Computed: a plain __proto__ literal sets the prototype instead.
		['__proto__']: { accountId: 'x', updatedAt: t } };
	assert.ok(Object.hasOwn(b, '__proto__'));
	const merged = s.mergeProfiles(a, b);
	assert.equal(merged['org-a'].usage.plan, 'new');
	assert.equal(merged['org-a'].history.length, 2);
	assert.equal(Object.prototype.polluted, undefined);
	assert.ok(!Object.hasOwn(merged, '__proto__'));
});

test('detectEvents suppresses stale transitions', () => {
	const now = Date.now();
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
	const now = Date.now();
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
	const lateBy = (ms) => s.queueReminderState(null, { queueReminder: true },
		{ resetMs: Date.now() - ms, window: 'weekly', notifiedForMs: null }).shouldNotify;
	assert.equal(lateBy(3600000), true);
	assert.equal(lateBy(30 * 86400000), false);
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
		const packed = JSON.stringify({ type: hostile(), resetsAt: hostile(), message: hostile() });
		const refusal = s.parseLimitRefused({ error: { message: packed } }, 429);
		assert.ok(refusal.resetsAtMs === null || Number.isFinite(refusal.resetsAtMs));
		const short = { u: hostile(), r: hostile() };
		const reading = s.parseMessageLimit(s.extractStreamLimit({ windows: { '5h': short, '7d': hostile() } }));
		const pct = reading?.five_hour?.utilization ?? 0;
		assert.ok(pct >= 0 && pct <= 100);
	}
});

test('fuzz: snapshot and storage merges survive corrupt stored state', () => {
	const rand = rng(0xD15C);
	const keys = ['ccSnapshot', 'ccHistory', 'ccProfiles', 'ccForecastLog', 'ccContext', 'ccHistoryClearedAt', 'ccSettings'];
	const now = Date.now();
	for (let i = 0; i < 3000; i++) {
		const stored = Object.fromEntries(keys.map((k) => [k, junkValue(rand)]));
		// Often a plausible record whose age is junk, old, or in the future.
		const age = () => [junkValue(rand), now - rand() * 1e9, now + 5001 + rand() * 1e12][Math.floor(rand() * 3)];
		for (const k of ['ccSnapshot', 'ccContext', 'ccDraft']) {
			if (rand() < 0.7) stored[k] = { updatedAt: age(), usage: junkValue(rand) };
		}
		if (rand() < 0.5) stored.ccProfiles = { 'org-a': { updatedAt: age(), usage: { plan: 'old' }, history: junkValue(rand) } };
		const write = {
			ccContext: { updatedAt: now }, ccDraft: { updatedAt: now },
			ccSnapshot: s.makeSnapshot({ usage: { five_hour: { utilization: 10 } } }),
			ccHistory: [{ t: now, session: 10, weekly: 5 }, null],
			ccProfiles: { 'org-a': { accountId: 'org-a', updatedAt: now, usage: { plan: 'new' }, history: [] } },
			ccForecastLog: []
		};
		const merged = s.mergeStorageWrite(stored, write, { orgId: 'org-a' });
		assert.ok(Array.isArray(merged.ccHistory));
		// A write made now beats whatever was stored, and repairs it.
		const context = JSON.stringify(stored);
		assert.equal(merged.ccSnapshot?.usage.five_hour.utilization, 10, context);
		assert.equal(merged.ccContext?.updatedAt, now, context);
		assert.equal(merged.ccDraft?.updatedAt, now, context);
		if (stored.ccSettings?.keepAccountProfiles !== false) {
			assert.equal(merged.ccProfiles['org-a'].usage.plan, 'new', context);
			assert.equal(merged.ccProfiles['org-a'].updatedAt, now, context);
		}
		for (const smaller of s.quotaFallbackWrites(stored, merged)) {
			assert.ok(smaller.ccHistory.length <= 500);
		}
		const zero = s.makeSnapshot({ usage: { five_hour: { utilization: 0 } } });
		assert.doesNotThrow(() => s.mergeSnapshot({ usage: { five_hour: { utilization: 5 }, buckets: [junkValue(rand), { pct: 3 }] },
			updatedAt: junkValue(rand) }, zero));
		assert.doesNotThrow(() => s.mergeSnapshot(stored.ccSnapshot, zero));
	}
});

test('fuzz: storage messages and backup files are refused or come out clean', () => {
	const rand = rng(0xBACC);
	const now = Date.now();
	const good = {
		ccSnapshot: { usage: { five_hour: { utilization: 5, resets_at: null } }, updatedAt: now, orgId: 'org-a' },
		ccHistory: [{ t: now, session: 5, weekly: 5 }], ccHistoryClearedAt: now, ccSettings: { theme: 'dark' },
		ccProfiles: { 'org-a': { updatedAt: now, history: [{ t: now, session: 5, weekly: 5 }] } },
		ccContext: { updatedAt: now, planningTokens: 5 }, ccDraft: { updatedAt: now }, ccForecastLog: [{ t: now }],
		ccFetchStatus: { state: 'ok', at: now }, ccRefreshRequest: now, ccSchemaVersion: 9
	};
	const names = Object.keys(good);
	let accepted = 0;
	for (let i = 0; i < 3000; i++) {
		const picked = Object.fromEntries(names.filter(() => rand() < 0.2).map((k) => [k, good[k]]));
		const write = rand() < 0.1 ? junkValue(rand) : rand() < 0.3 ? picked : mutate(rand, picked);
		const verdict = s.validateStorageWrite({ write, orgId: junkValue(rand), replace: junkValue(rand) });
		if (!verdict.ok) { assert.equal(typeof verdict.error, 'string'); continue; }
		accepted++;
		assert.ok(!('ccSchemaVersion' in verdict.write));
		assert.ok(['string', 'object'].includes(typeof verdict.opts.orgId) && typeof verdict.opts.replace === 'boolean');
		// Accepted means the merge can take it, over an empty or a full store.
		for (const stored of [{}, good]) assert.doesNotThrow(() => s.mergeStorageWrite(stored, verdict.write, verdict.opts), JSON.stringify(write));
	}
	assert.ok(accepted > 300, `only ${accepted} accepted`);

	const backup = s.buildBackup({ settings: { theme: 'dark' }, history: good.ccHistory, profiles: good.ccProfiles });
	let parsed = 0;
	for (let i = 0; i < 3000; i++) {
		let text = JSON.stringify(mutate(rand, backup)) ?? '';
		if (rand() < 0.1) text = text.slice(0, Math.floor(rand() * text.length));
		const out = s.parseBackup(text);
		if (!out) continue;
		parsed++;
		for (const pt of [...(out.history || []), ...Object.values(out.profiles || {}).flatMap((p) => p.history)]) {
			assert.ok(Number.isFinite(pt.t) && boundedPct(pt.session) && boundedPct(pt.weekly), text);
		}
		if (out.settings) assert.deepEqual(out.settings, s.normalizeSettings(out.settings), text);
	}
	assert.ok(parsed > 300, `only ${parsed} parsed`);
});

// ---------- End to end: page bytes -> bridge -> validator -> main -> worker -> storage ----------

/** The real scripts of one claude.ai tab and the worker, joined by a
 * fake network, message channel and storage area. */
async function startPipeline() {
	const faults = { killWorker: null, quota: 0 };
	const idle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => { globalThis.setImmediate(r); }); };
	const clock = makeClock(Date.now(), idle);
	const store = {};
	const changeListeners = [], workerListeners = [], errors = [];
	let workerChanged = null; // a new worker replaces the dead one's listener
	const event = { addListener() {} };
	const local = {
		get: async (keys) => plain(Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]))),
		set: async (values) => {
			if (faults.quota > 0) { faults.quota--; throw new Error('QUOTA_BYTES quota exceeded'); }
			const changes = Object.fromEntries(Object.entries(plain(values)).map(([k, v]) => [k, { oldValue: store[k], newValue: v }]));
			Object.assign(store, plain(values));
			for (const fn of [workerChanged, ...changeListeners]) fn?.(plain(changes), 'local');
		}
	};
	const storage = { local, onChanged: { addListener: (fn) => changeListeners.push(fn) } };
	const quiet = { log() {}, warn: (...args) => errors.push(args.map(String).join(' ')), error: (...args) => errors.push(args.map(String).join(' ')) };
	const startWorker = () => runSource('src/background.js', makeContext(clock, { console: quiet, navigator: { language: 'en' }, chrome: {
		storage: { local, onChanged: { addListener: (fn) => { workerChanged = fn; } } }, permissions: { contains: async () => false },
		action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
		runtime: { id: 'ext', getURL: (p) => `chrome-extension://ext/${p}`, onInstalled: event, onStartup: event,
			onMessage: { addListener: (fn) => { workerListeners[0] = fn; } } }
	} }));
	startWorker();

	/** Response stand-in that hands out bytes in uneven chunks. */
	const respond = (text, { status = 200, type = 'application/json', cut = 7 } = {}) => {
		const bytes = new TextEncoder().encode(text);
		const response = { ok: status < 400, status, headers: { get: (h) => (h === 'content-type' ? type : null) },
			clone: () => response, body: { getReader: () => {
				let at = 0;
				return { cancel: async () => {}, read: async () => {
					if (at >= bytes.length) return { done: true };
					const value = bytes.slice(at, at += Math.max(cut, Math.ceil(bytes.length / 5)));
					return { done: false, value };
				} };
			} } };
		return response;
	};
	const net = { usage: null, stream: '' };
	const listeners = {};
	let self = null;
	const page = makeContext(clock, {
		console: quiet, navigator: { language: 'en' }, crypto: globalThis.crypto, TextDecoder, Request, CustomEvent,
		document: { cookie: 'lastActiveOrg=org-a', hidden: false, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
		location: { pathname: '/new', origin: 'https://claude.ai' }, history: { pushState() {}, replaceState() {} },
		addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); }, dispatchEvent: () => true,
		postMessage: (msg) => {
			const data = globalThis.structuredClone(msg);
			globalThis.queueMicrotask(() => { for (const fn of listeners.message) fn({ source: self, origin: 'https://claude.ai', data }); });
		},
		fetch: async (url) => (String(url).endsWith('/usage') ? respond(typeof net.usage === 'function' ? net.usage(String(url)) : net.usage)
			: respond(net.stream, { type: 'text/event-stream', cut: net.cut })),
		chrome: { storage, runtime: { id: 'ext', sendMessage: (msg) => new Promise((resolve, reject) => {
			// Killed before it wrote, or after writing but before replying.
			const kill = faults.killWorker;
			faults.killWorker = null;
			const died = () => reject(new Error('message channel closed'));
			if (kill) startWorker();
			if (kill === 'before') { died(); return; }
			if (kill === 'after') resolve = died;
			workerListeners[0](plain(msg), { id: 'ext', url: 'https://claude.ai/new' }, (reply) => resolve(plain(reply)));
		}) } }
	});
	self = vm.runInContext('window', page);
	const usageJson = (session, weekly) => ({
		five_hour: { utilization: session, resets_at: new page.Date(clock.now() + 4 * 3600000).toISOString() },
		seven_day: { utilization: weekly, resets_at: new page.Date(clock.now() + 90 * 3600000).toISOString() },
		seven_day_opus: { utilization: 33, resets_at: null }, plan: 'max'
	});
	net.usage = JSON.stringify(usageJson(50, 20));
	runSource('src/injected/bridge.js', page);
	runSource('src/content/bridge-client.js', page);
	Object.assign(page.ClaudeCounter, {
		DOM: { USAGE_ANCHORS: [], HEADER_ANCHORS: [] }, injectBridgeOnce: async () => true,
		domWatch: { waitForAny: () => new Promise(() => {}), observe: () => () => {} },
		ui: { CounterUI: function CounterUI() { return new Proxy({ lastCachedUntilMs: null }, { get: (t, k) => (k in t ? t[k] : () => {}) }); } }
	});
	runSource('src/content/main.js', page);
	await clock.advance(2000);
	return {
		clock, store, errors, usageJson, faults, net,
		page, switchOrg: async (org) => {
			page.document.cookie = `lastActiveOrg=${org}`;
			for (const fn of listeners.popstate) fn();
			await clock.advance(10);
		},
		stream: async (text, cut) => {
			Object.assign(net, { stream: text, cut });
			await page.fetch('https://claude.ai/api/organizations/org-a/chat_conversations/c/completion', { method: 'POST' });
			await clock.advance(5000);
		},
		refresh: async () => { await local.set({ ccRefreshRequest: clock.now() }).catch(() => {}); },
		answer: async (text) => {
			net.usage = text;
			await clock.advance(31 * 60000); // past any backoff
			await local.set({ ccRefreshRequest: clock.now() });
			await clock.advance(5000);
		}
	};
}

/** Realistic payload with one to three parts broken. */
function mutate(rand, payload) {
	const root = { payload: plain(payload) };
	for (let n = 1 + Math.floor(rand() * 3); n > 0; n--) {
		let node = root;
		let key = 'payload';
		while (node[key] && typeof node[key] === 'object' && Object.keys(node[key]).length && rand() < 0.75) {
			node = node[key];
			const keys = Object.keys(node);
			key = keys[Math.floor(rand() * keys.length)];
		}
		if (node === root) continue;
		const how = rand();
		if (how < 0.25) delete node[key];
		else if (how < 0.4) { node[`${key}_v2`] = node[key]; delete node[key]; } else node[key] = junkValue(rand);
	}
	return root.payload;
}

test('fuzz: broken stream frames and usage answers never damage the stored reading', async () => {
	const rand = rng(0xF00D);
	const app = await startPipeline();
	assert.equal(app.store.ccSnapshot?.usage?.five_hour?.utilization, 50);
	const check = (context) => {
		const { ccSnapshot: snap, ccHistory: history = [] } = app.store;
		assert.equal(snap.state, 'ok', context);
		assert.equal(snap.orgId, 'org-a', context);
		assert.ok(s.hasUsableUsage(snap.usage), `reading lost: ${context}`);
		assert.ok(snap.updatedAt <= app.clock.now(), context);
		for (const pct of [snap.usage.five_hour?.utilization, snap.usage.seven_day?.utilization, ...(snap.usage.buckets || []).map((b) => b.pct)]) {
			assert.ok(boundedPct(pct), `${pct}: ${context}`);
		}
		for (const pt of history) assert.ok(boundedPct(pt.session) && boundedPct(pt.weekly) && pt.t <= app.clock.now(), context);
	};
	let accepted = 0;
	for (let i = 0; i < 300; i++) {
		const resetSec = Math.floor(app.clock.now() / 1000) + 14400;
		const windows = { '5h': { utilization: rand(), resets_at: resetSec }, '7d': { utilization: rand(), resets_at: resetSec + 300000 } };
		const limit = mutate(rand, [{ windows }, { five_hour: windows['5h'], seven_day: windows['7d'] },
			{ limits: [{ type: 'five_hour', ...windows['5h'] }, { type: 'weekly_opus', ...windows['7d'] }] }][i % 3]);
		let text = JSON.stringify({ type: 'message_limit', message_limit: limit });
		if (rand() < 0.1) text = text.slice(0, Math.floor(rand() * text.length)); // connection cut
		const before = app.store.ccSnapshot.updatedAt;
		await app.stream(`event: message_limit\r\ndata: ${text}\r\n\r\n`, 1 + Math.floor(rand() * 40));
		if (app.store.ccSnapshot.updatedAt > before) accepted++;
		check(text);
	}
	assert.ok(accepted > 50, `only ${accepted} frames were readable: the fuzz is not reaching storage`);

	for (let i = 0; i < 60; i++) {
		const answer = mutate(rand, app.usageJson(10 + rand() * 80, 10 + rand() * 80));
		// Explicitly stating "no limits" is the one valid way to lose it.
		if (['five_hour', 'seven_day'].every((k) => (answer?.[k] ?? null) === null)) continue;
		const text = JSON.stringify(answer);
		await app.answer(rand() < 0.1 ? text.slice(0, -5) : text);
		check(text);
	}

	// Recovery: the next intact answer is shown exactly.
	await app.answer(JSON.stringify(app.usageJson(12, 34)));
	assert.equal(app.store.ccSnapshot.usage.five_hour.utilization, 12);
	assert.equal(app.store.ccSnapshot.usage.seven_day.utilization, 34);
	assert.equal(app.store.ccFetchStatus.state, 'ok');
	assert.deepEqual(app.errors, []);
});

test('fuzz: random switches, worker deaths, full storage and clock changes never mix accounts or freeze', async () => {
	const rand = rng(0x1CE);
	const app = await startPipeline();
	const orgs = { 'org-a': 'max', 'org-b': 'pro' };
	app.net.usage = (url) => JSON.stringify({ ...app.usageJson(rand() * 100, rand() * 100),
		plan: orgs[url.match(/organizations\/([^/]+)/)[1]] });
	let org = 'org-a';
	const check = (context) => {
		const { ccSnapshot: snap, ccHistory: history = [], ccProfiles: profiles = {} } = app.store;
		for (const pt of history) assert.equal(pt.accountId, snap?.orgId ?? pt.accountId, context);
		for (const [id, profile] of Object.entries(profiles)) {
			for (const pt of profile.history || []) assert.equal(pt.accountId ?? id, id, context);
		}
		// Each account only ever reports its own plan name.
		if (snap?.usage) assert.equal(snap.usage.plan, orgs[snap.orgId], context);
	};
	const log = [];
	for (let i = 0; i < 250; i++) {
		const step = ['switch', 'refresh', 'kill', 'quota', 'clock', 'wait'][Math.floor(rand() * 6)];
		log.push(step);
		if (step === 'switch') {
			org = org === 'org-a' ? 'org-b' : 'org-a';
			await app.switchOrg(org);
		} else if (step === 'refresh') await app.refresh();
		else if (step === 'kill') app.faults.killWorker = rand() < 0.5 ? 'before' : 'after';
		else if (step === 'quota') app.faults.quota = 1 + Math.floor(rand() * 3);
		else if (step === 'clock') app.clock.shift((rand() - 0.5) * 6 * 3600000);
		await app.clock.advance(rand() * 3000);
		check(`step ${i}: ${log.slice(-8).join(', ')}`);
	}
	// Faults over: the next answer is stored exactly, whatever came before.
	Object.assign(app.faults, { killWorker: null, quota: 0 });
	await app.answer(JSON.stringify({ ...app.usageJson(12, 34), plan: orgs[org] }));
	const { ccSnapshot: snap } = app.store;
	assert.deepEqual([snap.orgId, snap.usage.five_hour.utilization, snap.usage.seven_day.utilization], [org, 12, 34]);
	assert.equal(s.isStale(snap.updatedAt, app.clock.now()), false);
});
