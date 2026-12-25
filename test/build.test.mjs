// Release tooling, exercised for real in throwaway copies of the repo so
// the working tree and dist/ are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const INPUTS = ['src', 'icons', '_locales', 'companion', 'scripts', 'LICENSE', 'CHANGELOG.md', 'build.sh',
	'manifest.json', 'manifest_chrome.json', 'manifest_firefox.json', 'package.json', 'package-lock.json'];
const json = (dir, name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const { version } = json(root, 'manifest.json');
const CHROME = `claude-counter-${version}-chrome.zip`;
const FIREFOX = `claude-counter-${version}-firefox.xpi`;

function sandbox(t) {
	const dir = mkdtempSync(join(tmpdir(), 'cc-build-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const name of INPUTS) cpSync(join(root, name), join(dir, name), { recursive: true });
	return dir;
}

function sh(dir, script, env = {}) {
	return spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
}

function ok(result) {
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return result;
}

// Minimal central-directory reader: enough to assert on entry metadata.
function zipEntries(path) {
	const buf = readFileSync(path);
	const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
	let at = buf.readUInt32LE(end + 16);
	return Array.from({ length: buf.readUInt16LE(end + 10) }, () => {
		const nameLength = buf.readUInt16LE(at + 28);
		const entry = {
			name: buf.toString('utf8', at + 46, at + 46 + nameLength),
			time: buf.readUInt16LE(at + 12),
			date: buf.readUInt16LE(at + 14),
			mode: buf.readUInt32LE(at + 38) >>> 16
		};
		at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
		return entry;
	});
}

test('build: checksums ignore umask, timezone and mtimes; entries are normalized', (t) => {
	const a = sandbox(t);
	const b = sandbox(t);
	ok(sh(a, 'umask 022; bash build.sh', { TZ: 'UTC' }));
	ok(sh(b, 'umask 077; chmod -R go-rwx src icons; find src -type f -exec touch -t 203001010101 {} +; bash build.sh',
		{ TZ: 'Asia/Tokyo' }));
	const sums = readFileSync(join(a, 'dist/SHA256SUMS.txt'), 'utf8');
	assert.equal(readFileSync(join(b, 'dist/SHA256SUMS.txt'), 'utf8'), sums);
	const listed = sums.trim().split('\n').map((line) => line.split(/\s+/));
	assert.deepEqual(listed.map(([, name]) => name), [CHROME, FIREFOX]);
	for (const [hash, name] of listed) {
		const path = join(a, 'dist', name);
		assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), hash, name);
		const entries = zipEntries(path);
		const names = entries.map((e) => e.name);
		assert.deepEqual(names, [...names].sort(), `${name}: sorted entries`);
		for (const e of entries) {
			assert.equal(e.mode, 0o100644, `${name}: ${e.name} mode`);
			assert.equal(e.date, ((2020 - 1980) << 9) | (1 << 5) | 1, `${name}: ${e.name} date`);
			assert.equal(e.time, 0, `${name}: ${e.name} time`);
		}
		// Nothing under the shipped folders may be forgotten in build.sh.
		const onDisk = ['src', 'icons', '_locales'].flatMap((dir) =>
			readdirSync(join(a, dir), { recursive: true, withFileTypes: true })
				.filter((e) => e.isFile() && !e.name.startsWith('.') && e.name !== 'icon.svg')
				.map((e) => join(e.parentPath ?? e.path, e.name).slice(a.length + 1).replaceAll('\\', '/')));
		const extra = name === CHROME ? ['_locales/pt_BR/messages.json', '_locales/pt_PT/messages.json'] : [];
		assert.deepEqual(names, [...onDisk, ...extra, 'LICENSE', 'manifest.json'].sort(), `${name}: inventory`);
	}
});

test('build: a single target never checksums a leftover archive', (t) => {
	const dir = sandbox(t);
	ok(sh(dir, `mkdir dist && echo stale > dist/${FIREFOX} && bash build.sh chrome`));
	const sums = readFileSync(join(dir, 'dist/SHA256SUMS.txt'), 'utf8');
	assert.match(sums, /-chrome\.zip\n$/);
	assert.doesNotMatch(sums, /firefox/);
});

test('build: missing input or unknown target fails', (t) => {
	const dir = sandbox(t);
	assert.notEqual(sh(dir, 'bash build.sh safari').status, 0);
	rmSync(join(dir, 'src/styles.css'));
	assert.notEqual(sh(dir, 'bash build.sh chrome').status, 0);
	assert.equal(existsSync(join(dir, 'dist/SHA256SUMS.txt')), false);
});

test('build: a failed rebuild keeps the old package whole and drops its checksums', (t) => {
	const dir = sandbox(t);
	ok(sh(dir, 'bash build.sh chrome'));
	const before = readFileSync(join(dir, 'dist', CHROME));
	rmSync(join(dir, 'src/styles.css'));
	assert.notEqual(sh(dir, 'bash build.sh chrome').status, 0);
	assert.deepEqual(readdirSync(join(dir, 'dist')), [CHROME], 'no checksums or staging leftovers');
	assert.ok(before.equals(readFileSync(join(dir, 'dist', CHROME))));
});

test('build: a page that loads an unpackaged file fails verification', (t) => {
	const dir = sandbox(t);
	const page = join(dir, 'src/welcome/welcome.html');
	writeFileSync(page, readFileSync(page, 'utf8').replace('<link rel="stylesheet"',
		'<link rel="stylesheet" href="forgotten.css"><link rel="stylesheet"'));
	const result = sh(dir, 'bash build.sh firefox');
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /src\/welcome\/forgotten\.css/);
	assert.deepEqual(readdirSync(join(dir, 'dist')), []);
});

test('bump-version: syncs every version, changes nothing else, rejects bad input', (t) => {
	const dir = sandbox(t);
	const files = ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json',
		'package.json', 'package-lock.json', 'companion/lib.mjs'];
	const text = () => files.map((f) => readFileSync(join(dir, f), 'utf8'));
	const before = text();
	for (const bad of ['', '1.2', 'v1.2.3', '1.2.3-rc1']) {
		assert.notEqual(sh(dir, `bash scripts/bump-version.sh "${bad}"`).status, 0, `accepted "${bad}"`);
	}
	assert.deepEqual(text(), before);
	writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n- Something.\n');
	ok(sh(dir, 'bash scripts/bump-version.sh 98.76.54'));
	const after = text();
	files.forEach((name, i) => {
		const was = before[i].split('\n');
		const now = after[i].split('\n');
		const changed = now.filter((line, n) => line !== was[n]);
		assert.equal(now.length, was.length, `${name}: line count`);
		assert.equal(changed.length, name === 'package-lock.json' ? 2 : 1, `${name}: only version lines change`);
		for (const line of changed) assert.match(line, /98\.76\.54/, name);
	});
	assert.match(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'),
		/## \[Unreleased\]\n\n## \[98\.76\.54\] - \d{4}-\d\d-\d\d\n\n- Something\./);

	// A section already opened for this version gets its date, once.
	writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [98.76.54] - Unreleased\n\n- Something.\n');
	for (let run = 0; run < 2; run++) {
		ok(sh(dir, 'bash scripts/bump-version.sh 98.76.54'));
		assert.match(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8'),
			/^# Changelog\n\n## \[Unreleased\]\n\n## \[98\.76\.54\] - \d{4}-\d\d-\d\d\n\n- Something\.\n$/);
	}
});

test('bump-version: a missing pattern changes nothing at all', (t) => {
	const breaks = {
		'CHANGELOG.md': () => '# Changelog\n',
		'companion/lib.mjs': (text) => text.replace("name: 'claude-counter', version:", "name: 'renamed', version:")
	};
	for (const [name, edit] of Object.entries(breaks)) {
		const dir = sandbox(t);
		writeFileSync(join(dir, name), edit(readFileSync(join(dir, name), 'utf8')));
		const text = () => ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json', 'package.json',
			'package-lock.json', 'companion/lib.mjs', 'CHANGELOG.md'].map((f) => readFileSync(join(dir, f), 'utf8'));
		const before = text();
		const result = sh(dir, 'bash scripts/bump-version.sh 98.76.54');
		assert.notEqual(result.status, 0, name);
		assert.ok(result.stderr.includes(name), result.stderr);
		assert.deepEqual(text(), before, name);
	}
});

test('manifest parity: root is the Firefox manifest; Chrome differs only where it must', () => {
	const firefox = json(root, 'manifest_firefox.json');
	const chrome = json(root, 'manifest_chrome.json');
	assert.deepEqual(json(root, 'manifest.json'), firefox);
	assert.deepEqual(chrome.background, { service_worker: 'src/background.js' });
	assert.equal(chrome.browser_specific_settings, undefined);
	delete firefox.browser_specific_settings;
	delete firefox.background;
	delete chrome.background;
	delete chrome.minimum_chrome_version;
	assert.deepEqual(chrome, firefox);
});
