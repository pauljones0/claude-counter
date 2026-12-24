#!/usr/bin/env node
// profile.mjs — local perf budget check: page payload bytes, startup
// (compile + run), helper timing, and the two scripts loaded outside the
// content-script payload (page bridge, lazy tokenizer) on own budgets.
// Startup runs every module that needs no page; ui.js/main.js DOM work
// and memory are not covered here.
// No network. Run: node scripts/profile.mjs
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
require('../src/shared/core.js');
const usage = require('../src/shared/usage.js');
const ev = require('../src/shared/events.js');

const manifest = JSON.parse(readFileSync(new URL('../manifest_chrome.json', import.meta.url), 'utf8'));
// Measure every content-script entry (early injector + main bundle).
const pageFiles = manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]);
const measurements = pageFiles.map((f) => ({ name: f, bytes: statSync(new URL(`../${f}`, import.meta.url)).size, ms: 0 }));

/** Fastest of several batches: a busy CI neighbour only ever adds time. */
function timeit(name, fn, n = 2000, batches = 5) {
	let ms = Infinity;
	for (let b = 0; b < batches; b++) {
		const t0 = performance.now();
		for (let i = 0; i < n; i++) fn();
		ms = Math.min(ms, (performance.now() - t0) / n);
	}
	return { name, bytes: 0, ms };
}
const sample = { five_hour: { utilization: 73.4, resets_at: new Date(Date.now() + 3600e3).toISOString() },
	seven_day: { utilization: 41.2, resets_at: new Date(Date.now() + 86400e3 * 4).toISOString() } };
const helpers = [
	timeit('paceForecast', () => usage.paceForecast(sample)),
	timeit('detectEvents', () => ev.detectEvents(sample, sample)),
	timeit('normalizeSettings', () => usage.normalizeSettings({ language: 'de' })),
];
measurements.push(...helpers);
// Startup latency: compile every content script, uncached.
const sources = pageFiles.filter((f) => f.endsWith('.js'))
	.map((f) => ({ f, src: readFileSync(new URL(`../${f}`, import.meta.url), 'utf8') }));
let run = 0;
measurements.push(timeit('compile content scripts', () => {
	run++;
	for (const { f, src } of sources) new vm.Script(`${src}\n//${run}`, { filename: f });
}, 20));
// Everything up to the first module that touches the page.
const pageless = sources.filter(({ f }) => f.startsWith('src/shared/')
	|| /(constants|dom-watch|tokenizer-loader|tokens|ui-floating|ui)\.js$/.test(f));
measurements.push(timeit('run shared + content modules', () => {
	const context = vm.createContext({ console, setTimeout, clearTimeout });
	for (const { f, src } of pageless) vm.runInContext(src, context, { filename: f });
}, 20));

const failures = [];
const kib = (bytes) => `${Math.round(bytes / 1024)} KiB`;
const report = ev.perfBudget(measurements);
console.log(report.text);
for (const m of measurements) console.log(`  ${m.name}: ${m.bytes ? kib(m.bytes) : m.ms.toFixed(3) + ' ms/call'}`);
if (!report.ok) failures.push('page payload or startup');

// The 50ms limit above is for startup; helpers run per tick or event.
const HELPER_MS = 1;
for (const h of helpers) if (h.ms > HELPER_MS) failures.push(`${h.name} over ${HELPER_MS}ms`);

/** Loaded separately from the content scripts, so budgeted separately. */
function separate(file, label, maxBytes) {
	const { size } = statSync(new URL(`../${file}`, import.meta.url));
	console.log(`${label}: ${kib(size)} (own budget ${kib(maxBytes)}, not in the page payload above)`);
	if (size > maxBytes) failures.push(label);
	if (pageFiles.includes(file)) failures.push(`${label} must not be a content script`);
}
separate('src/injected/bridge.js', 'Page bridge, injected into every tab', 16 * 1024);
separate('src/vendor/o200k_base.js', 'Tokenizer, lazy-loaded after a chat is counted', 2.1 * 1024 * 1024);

const tokenizerSrc = readFileSync(new URL('../src/vendor/o200k_base.js', import.meta.url), 'utf8');
const evalMs = timeit('tokenizer', () => {
	vm.runInContext(tokenizerSrc, vm.createContext({ TextEncoder, TextDecoder }));
}, 1, 3).ms;
const TOKENIZER_EVAL_MS = 1500; // generous: CI machines vary
console.log(`Tokenizer evaluation: ${evalMs.toFixed(0)} ms, one main-thread block at idle (budget ${TOKENIZER_EVAL_MS} ms)`);
if (evalMs > TOKENIZER_EVAL_MS) failures.push('tokenizer evaluation');

if (failures.length) { console.error(`PERF BUDGET EXCEEDED: ${failures.join('; ')}`); process.exit(1); }
