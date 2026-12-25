#!/usr/bin/env node
// check-versions.mjs — fail unless every file that states the version
// agrees: the manifests, package.json, both places in package-lock.json
// and the companion server. CI and the release workflow both run this.
//
// Usage: node scripts/check-versions.mjs [X.Y.Z]   also require that version
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const fail = (message) => { console.error(`check-versions: ${message}`); process.exit(1); };

const wanted = process.argv[2];
if (wanted !== undefined && !/^\d+\.\d+\.\d+$/.test(wanted)) fail('usage: check-versions.mjs [MAJOR.MINOR.PATCH]');

const found = ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json', 'package.json']
	.map((name) => [name, JSON.parse(read(name)).version]);
const lock = JSON.parse(read('package-lock.json'));
found.push(['package-lock.json', lock.version], ['package-lock.json root package', lock.packages[''].version],
	['companion/lib.mjs', read('companion/lib.mjs').match(/name: 'claude-counter', version: '([^']+)'/)?.[1]]);

const expected = wanted ?? found[0][1];
const wrong = found.filter(([, version]) => version !== expected);
if (wrong.length) {
	fail(`expected ${expected} everywhere, but ${wrong.map(([name, version]) => `${name} has ${version}`).join(', ')}`
		+ ' (run scripts/bump-version.sh)');
}
console.log(`All ${found.length} version fields are ${expected}`);
