#!/usr/bin/env node
// check-versions.mjs — fail unless every file that states the version
// agrees: the manifests, package.json, both places in package-lock.json
// and the companion server. CI and the release workflow both run this.
//
// Usage: node scripts/check-versions.mjs [X.Y.Z]   also require that version
//        node scripts/check-versions.mjs --release X.Y.Z   also require that
//                                        README's published-version note, if
//                                        present, names it as the latest release
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const fail = (message) => { console.error(`check-versions: ${message}`); process.exit(1); };

const args = process.argv.slice(2);
const release = args[0] === '--release';
if (release) args.shift();
const [wanted] = args;
if ((release || wanted !== undefined) && !/^\d+\.\d+\.\d+$/.test(wanted)) {
	fail('usage: check-versions.mjs [[--release] MAJOR.MINOR.PATCH]');
}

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
if (release) {
	// The note is a wrapped blockquote.
	const readme = read('README.md').replace(/\s*\n(?:> ?)?\s*/g, ' ');
	const named = readme.match(/latest GitHub release is (\d+\.\d+\.\d+)/)?.[1];
	if (named ? named !== wanted : readme.includes('Published versions are older')) {
		fail(`README.md's published-version note says the latest GitHub release is ${named ?? 'unknown'}, not ${wanted}; update or remove it`);
	}
}
console.log(`All ${found.length} version fields are ${expected}`);
