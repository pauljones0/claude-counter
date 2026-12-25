/** Fake browser pieces for running the real sources inside a vm. */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
/** Run a source file (path from the repo root) in a vm context. The file URL
 * is what lets `npm run coverage` measure it, and names it in stack traces. */
export const runSource = (rel, context) => {
	const url = new URL(`../../${rel}`, import.meta.url);
	return vm.runInContext(readFileSync(url, 'utf8'), context, { filename: url.href });
};
export const SHARED = ['core', 'usage', 'i18n', 'analytics', 'advanced', 'reliability', 'storage', 'transfer', 'events']
	.map((n) => `src/shared/${n}.js`);
export const plain = (v) => JSON.parse(JSON.stringify(v));
export const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
export function deferred() {
	const d = {};
	d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
	return d;
}

/** Manual clock: timers run only through advance(). */
export function makeClock(start = Date.now(), idle = settle) {
	let now = start, nextId = 1;
	const timers = new Map();
	class FakeDate extends Date {
		constructor(...args) { if (args.length) super(...args); else super(now); }
		static now() { return now; }
	}
	return {
		FakeDate, now: () => now,
		setTimeout: (fn, ms = 0) => { timers.set(nextId, { fn, at: now + ms }); return nextId++; },
		clearTimeout: (id) => { timers.delete(id); },
		/** The user or NTP changes the wall clock; timers still run on time. */
		shift(ms) {
			now += ms;
			for (const timer of timers.values()) timer.at += ms;
		},
		async advance(ms) {
			const end = now + ms;
			await idle();
			for (;;) {
				const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = Math.max(now, due[1].at);
				due[1].fn();
				await idle();
			}
			now = end;
			await idle();
		}
	};
}

export function makeContext(clock, globals) {
	const context = vm.createContext({
		console: { ...console, warn() {} }, URL, Blob, Intl, TextEncoder, AbortController,
		Date: clock.FakeDate, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...globals
	});
	context.window = context;
	context.globalThis = context;
	for (const file of SHARED) runSource(file, context);
	return context;
}
