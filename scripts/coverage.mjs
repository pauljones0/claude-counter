#!/usr/bin/env node
// coverage.mjs — run the tests with coverage and enforce two kinds of
// minimum: totals (checked by Node), and one per file, because a good
// total can hide a file that is barely tested or never loaded at all.
//
// Usage: node scripts/coverage.mjs   (Node 22.8+)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOTAL = { lines: 95, branches: 84, functions: 87 };
const PER_FILE = { lines: 80, branches: 70, functions: 75 };
// Known weak spots, held where they are. Raise or remove, never lower.
const EXCEPTIONS = {
	'src/content/constants.js': { branches: 60 },
	'src/content/tokenizer-loader.js': { branches: 55 },
	'src/shared/i18n.js': { branches: 55 }
};

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 8)) {
	console.error(`coverage: needs Node 22.8 or newer, this is ${process.versions.node}`);
	process.exit(1);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = ['src', 'companion'].flatMap((dir) => readdirSync(join(root, dir), { recursive: true })
	.map((name) => `${dir}/${name.replaceAll('\\', '/')}`))
	.filter((name) => /\.m?js$/.test(name) && !name.startsWith('src/vendor/'));

const work = mkdtempSync(join(tmpdir(), 'cc-coverage-'));
let status, lcov;
try {
	const report = join(work, 'lcov.info');
	({ status } = spawnSync(process.execPath, ['--test', '--experimental-test-coverage',
		'--test-coverage-include=src/**', '--test-coverage-include=companion/**', '--test-coverage-exclude=src/vendor/**',
		...Object.entries(TOTAL).map(([kind, min]) => `--test-coverage-${kind}=${min}`),
		'--test-reporter=spec', '--test-reporter-destination=stdout',
		'--test-reporter=lcov', `--test-reporter-destination=${report}`,
		'test/*.test.mjs'], { cwd: root, stdio: 'inherit' }));
	lcov = readFileSync(report, 'utf8');
} catch (err) {
	console.error(`coverage: no report was written: ${err.message}`);
	process.exitCode = 1;
} finally {
	rmSync(work, { recursive: true, force: true });
}

if (lcov !== undefined) {
	const measured = new Map(lcov.split('end_of_record').filter((record) => record.includes('SF:')).map((record) => {
		const field = (key) => record.match(new RegExp(`^${key}:(.*)$`, 'm'))?.[1];
		const percent = (hit, all) => (Number(field(all)) ? 100 * Number(field(hit)) / Number(field(all)) : 100);
		return [field('SF').replaceAll('\\', '/'),
			{ lines: percent('LH', 'LF'), branches: percent('BRH', 'BRF'), functions: percent('FNH', 'FNF') }];
	}));
	const problems = sources.flatMap((name) => {
		const file = measured.get(name);
		if (!file) return [`${name}: no test loads it with runSource()`];
		return Object.entries({ ...PER_FILE, ...EXCEPTIONS[name] })
			.filter(([kind, min]) => file[kind] < min)
			.map(([kind, min]) => `${name}: ${file[kind].toFixed(1)}% of ${kind}, minimum ${min}%`);
	});
	for (const problem of problems) console.error(`coverage: ${problem}`);
	if (!problems.length) console.log(`coverage: all ${sources.length} files meet their minimums`);
	if (status !== 0 || problems.length) process.exitCode = 1;
}
