#!/usr/bin/env node
// profile.mjs — local perf budget check: page payload bytes + helper timing.
// No network. Run: node scripts/profile.mjs
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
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
const report = ev.perfBudget(measurements);
console.log(report.text);
for (const m of measurements) console.log(`  ${m.name}: ${m.bytes ? Math.round(m.bytes / 1024) + ' KiB' : m.ms.toFixed(3) + ' ms/call'}`);
console.log('Tokenizer is lazy-loaded and excluded from page payload by design.');
if (!report.ok) { console.error('PERF BUDGET EXCEEDED'); process.exit(1); }
