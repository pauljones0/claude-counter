#!/usr/bin/env node
// profile.mjs — local perf budget check: page payload bytes + helper timing.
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

function timeit(name, fn, n = 2000) {
	const t0 = performance.now();
	for (let i = 0; i < n; i++) fn();
	return { name, bytes: 0, ms: (performance.now() - t0) / n };
}
const sample = { five_hour: { utilization: 73.4, resets_at: new Date(Date.now() + 3600e3).toISOString() },
	seven_day: { utilization: 41.2, resets_at: new Date(Date.now() + 86400e3 * 4).toISOString() } };
measurements.push(
	timeit('paceForecast', () => usage.paceForecast(sample)),
	timeit('detectEvents', () => ev.detectEvents(sample, sample)),
	timeit('normalizeSettings', () => usage.normalizeSettings({ language: 'de' })),
);
// Startup latency: compile every content script, uncached.
const sources = pageFiles.filter((f) => f.endsWith('.js'))
	.map((f) => ({ f, src: readFileSync(new URL(`../${f}`, import.meta.url), 'utf8') }));
let run = 0;
measurements.push(timeit('compile content scripts', () => {
	run++;
	for (const { f, src } of sources) new vm.Script(`${src}\n//${run}`, { filename: f });
}, 20));
const TOKENIZER = 'src/vendor/o200k_base.js';
const tokenizerEager = pageFiles.includes(TOKENIZER);
const report = ev.perfBudget(measurements);
console.log(report.text);
for (const m of measurements) console.log(`  ${m.name}: ${m.bytes ? Math.round(m.bytes / 1024) + ' KiB' : m.ms.toFixed(3) + ' ms/call'}`);
const tokenizerKiB = Math.round(statSync(new URL(`../${TOKENIZER}`, import.meta.url)).size / 1024);
console.log(`Tokenizer (${tokenizerKiB} KiB) is lazy-loaded and excluded from page payload by design.`);
if (tokenizerEager) { console.error('TOKENIZER MUST NOT BE A CONTENT SCRIPT'); process.exit(1); }
if (!report.ok) { console.error('PERF BUDGET EXCEEDED'); process.exit(1); }
