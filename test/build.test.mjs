// Release tooling, exercised for real in throwaway copies of the repo so
// the working tree and dist/ are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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

test('build: a manifest with another version than the archive name fails', (t) => {
	for (const [target, name] of [['chrome', 'manifest_chrome.json'], ['firefox', 'manifest_firefox.json']]) {
		const dir = sandbox(t);
		const path = join(dir, name);
		writeFileSync(path, readFileSync(path, 'utf8').replace(`"version": "${version}"`, '"version": "0.0.1"'));
		const result = sh(dir, `bash build.sh ${target}`);
		assert.notEqual(result.status, 0, target);
		assert.match(result.stderr, /its manifest says version 0\.0\.1/);
		assert.deepEqual(readdirSync(join(dir, 'dist')), [], target);
	}
});

test('compare-packages: other compression passes, other contents do not', (t) => {
	const [a, b] = [sandbox(t), sandbox(t)];
	const compare = () => sh(root, `node scripts/compare-packages.mjs "${a}/dist" "${b}/dist"`);
	const site = join(b, 'fake-python');
	mkdirSync(site);
	writeFileSync(join(site, 'sitecustomize.py'),
		'import zlib\nreal = zlib.compressobj\nzlib.compressobj = lambda level=-1, *rest: real(1, *rest)\n');
	ok(sh(a, 'bash build.sh'));
	ok(sh(b, 'bash build.sh', { PYTHONPATH: site }));
	assert.equal(ok(compare()).stdout.match(/same contents, compressed differently/g).length, 2);
	ok(sh(b, 'bash build.sh'));
	assert.equal(ok(compare()).stdout.match(/identical bytes/g).length, 2);

	writeFileSync(join(b, 'LICENSE'), 'Changed.\n');
	ok(sh(b, 'bash build.sh'));
	assert.match(compare().stderr, /-chrome\.zip differs:\n {2}LICENSE /);
	rmSync(join(b, 'dist', FIREFOX));
	assert.notEqual(compare().status, 0, 'a missing package');
	rmSync(join(a, 'dist'), { recursive: true });
	assert.notEqual(compare().status, 0, 'nothing to compare');
});

test('check-manifests: names the missing file and its manifest', (t) => {
	const dir = sandbox(t);
	const check = () => sh(dir, 'node scripts/check-manifests.mjs');
	assert.equal(ok(check()).stdout.trim().split('\n').length, 3);
	rmSync(join(dir, 'src/styles.css'));
	assert.match(check().stderr, /manifest_chrome\.json: missing src\/styles\.css/);
	writeFileSync(join(dir, 'manifest_chrome.json'), '{');
	const broken = check();
	assert.notEqual(broken.status, 0);
	assert.match(broken.stderr, /manifest_chrome\.json: .*JSON/);
	assert.match(broken.stderr, /manifest_firefox\.json: missing/, 'the others are still checked');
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

test('bump-version: refuses to leave or invent release notes', (t) => {
	const dir = sandbox(t);
	const path = join(dir, 'CHANGELOG.md');
	const bump = (text) => {
		writeFileSync(path, text);
		return sh(dir, 'bash scripts/bump-version.sh 98.76.54');
	};
	const dated = '## [98.76.54] - 2026-01-01\n\n- Done.\n';
	const stranded = bump(`# Changelog\n\n## [Unreleased]\n\n### Fixed\n- Later fix.\n\n${dated}`);
	assert.notEqual(stranded.status, 0);
	assert.match(stranded.stderr, /already exists but \[Unreleased\] still has/);
	const empty = bump('# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n## [0.0.1] - 2020-01-01\n\n- Old.\n');
	assert.notEqual(empty.status, 0);
	assert.match(empty.stderr, /nothing to release/);
	assert.equal(json(dir, 'package.json').version, version, 'nothing was bumped');
	// Running it again after a finished bump is harmless.
	const text = `# Changelog\n\n## [Unreleased]\n\n${dated}`;
	ok(bump(text));
	assert.equal(readFileSync(path, 'utf8'), text);
});

test('bump-version --next: opens one section, which the next release then dates', (t) => {
	const dir = sandbox(t);
	const path = join(dir, 'CHANGELOG.md');
	const old = '## [1.2.2] - 2025-01-01\n\n- Old.\n';
	const next = () => sh(dir, 'bash scripts/bump-version.sh --next 98.76.54');
	writeFileSync(path, `# Changelog\n\n## [Unreleased]\n\n${old}`);
	ok(next());
	assert.equal(readFileSync(path, 'utf8'), `# Changelog\n\n## [98.76.54] - Unreleased\n\n${old}`);
	assert.equal(json(dir, 'package.json').version, '98.76.54');

	for (const [text, why] of [
		[`# Changelog\n\n## [Unreleased]\n\n## [98.0.0] - Unreleased\n\n- Open.\n`, /still open/],
		[`# Changelog\n\n## [Unreleased]\n\n## [98.76.54] - 2026-01-01\n\n- Done.\n`, /already exists/],
		[`# Changelog\n\n${old}`, /no \[Unreleased\] section/]
	]) {
		writeFileSync(path, text);
		const result = next();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, why);
		assert.equal(readFileSync(path, 'utf8'), text);
	}
});

test('a release, then the next version, then its release: the documented cycle', (t) => {
	const dir = sandbox(t);
	const path = join(dir, 'CHANGELOG.md');
	const bump = (args) => ok(sh(dir, `bash scripts/bump-version.sh ${args}`));
	const notes = (v) => sh(dir, `node scripts/release-notes.mjs ${v}`);
	writeFileSync(path, '# Changelog\n\n## [98.0.0] - Unreleased\n\n- First.\n');
	assert.notEqual(notes('98.0.0').status, 0, 'not dated yet');
	bump('98.0.0');
	assert.match(ok(notes('98.0.0')).stdout, /^- First\./);
	bump('--next 98.1.0');
	ok(sh(dir, 'node scripts/check-versions.mjs 98.1.0'));
	assert.notEqual(notes('98.1.0').status, 0, 'nothing in it yet');
	writeFileSync(path, readFileSync(path, 'utf8').replace('- Unreleased\n', '- Unreleased\n\n- Second.\n'));
	bump('98.1.0');
	assert.match(ok(notes('98.1.0')).stdout, /^- Second\.\n\nPackages:/);
	assert.match(readFileSync(path, 'utf8'),
		/^# Changelog\n\n## \[Unreleased\]\n\n## \[98\.1\.0\] - \d{4}-\d\d-\d\d\n\n- Second\.\n\n## \[98\.0\.0\] - \d{4}-/);
});

test('check-versions: names every file that disagrees', (t) => {
	const dir = sandbox(t);
	const check = (v = '') => sh(dir, `node scripts/check-versions.mjs ${v}`);
	ok(check());
	ok(check(version));
	assert.match(check('98.76.54').stderr, /expected 98\.76\.54 everywhere/);
	assert.notEqual(check('v1').status, 0);
	for (const name of ['manifest_chrome.json', 'manifest_firefox.json', 'package.json', 'package-lock.json', 'companion/lib.mjs']) {
		const path = join(dir, name);
		const text = readFileSync(path, 'utf8');
		writeFileSync(path, text.replace(name.endsWith('.mjs') ? `version: '${version}'` : `"version": "${version}"`, (s) => s.replace(version, '0.0.1')));
		const result = check();
		assert.notEqual(result.status, 0, name);
		assert.ok(result.stderr.includes(`${name} has 0.0.1`), result.stderr);
		writeFileSync(path, text);
	}
	ok(check());
});

test('check-versions --release: README must name the version being released, or drop the note', (t) => {
	const dir = sandbox(t);
	const check = (readme, v = version) => {
		writeFileSync(join(dir, 'README.md'), readme);
		return sh(dir, `node scripts/check-versions.mjs --release ${v}`);
	};
	const readme = readFileSync(join(root, 'README.md'), 'utf8');
	const note = (v) => `> **Published versions are older than this page.** The latest GitHub\n> release is ${v} and more.\n`;
	ok(check(note(version)));
	ok(check('# No note\n'));
	assert.match(check(note('0.0.1')).stderr, /latest GitHub release is 0\.0\.1, not/);
	assert.match(check('> **Published versions are older than this page.**\n').stderr, /unknown/);
	assert.notEqual(check(note(version), '').status, 0, 'needs a version');
	// Naming the new version is not enough: the rest of the note must fit it.
	const lacking = (who) => `${note(version)}> ${who} have only the token\n> count: no popup.\n\nMore text.\n`;
	assert.match(check(lacking('Those')).stderr, /which versions lack features/);
	assert.match(check(lacking(`Versions ${version} and older`)).stderr, /which versions lack features/);
	ok(check(lacking('Versions 0.4.3 and older')));
	assert.match(check(`${note(version)}> [Build it](#building-from-source).\n`).stderr, /still says to build from source/);
	ok(check(`${note(version)}\n[Build it](#building-from-source); older ones have no popup.\n`), 'only the note counts');
	const updated = readme.replace(/release is \d+\.\d+\.\d+/, `release is ${version}`);
	if (updated.includes('Published versions are older')) assert.notEqual(check(updated).status, 0, 'version-only update');
	// The real note stays in a form the check can read.
	if (readme.includes('Published versions are older')) {
		assert.match(readme.replace(/\s*\n(?:> ?)?\s*/g, ' '), /latest GitHub release is \d+\.\d+\.\d+/);
	}
});

test('release notes: the version section plus how to verify, or a failure', (t) => {
	const dir = sandbox(t);
	const notes = (text, v = '1.2.3') => {
		writeFileSync(join(dir, 'CHANGELOG.md'), text);
		return sh(dir, `node scripts/release-notes.mjs ${v}`, { GITHUB_REPOSITORY: 'someone/fork' });
	};
	const old = '## [1.2.2] - 2025-01-01\n\n- Old.\n';
	const good = ok(notes(`# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-01-01\n\n### Fixed\n- A fix.\n\n${old}`)).stdout;
	assert.match(good, /^### Fixed\n- A fix\.\n\nPackages:/);
	assert.doesNotMatch(good, /Old\./);
	assert.match(good, /SHA256SUMS\.txt/);
	assert.match(good, /gh attestation verify <file> --repo someone\/fork/);
	for (const [text, why] of [
		[`# Changelog\n\n${old}`, /no ## \[1\.2\.3\] section/],
		[`# Changelog\n\n## [1.2.3] - 2026-01-01\n\n### Fixed\n\n${old}`, /is empty/],
		[`# Changelog\n\n## [1.2.3] - Unreleased\n\n- A fix.\n\n${old}`, /no release date/],
		[`# Changelog\n\n## [Unreleased]\n\n- Missed.\n\n## [1.2.3] - 2026-01-01\n\n- A fix.\n`, /still lists changes/]
	]) {
		const result = notes(text);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, why);
		assert.equal(result.stdout, '');
	}
	assert.notEqual(notes(good, 'v1.2.3').status, 0);
});

test('build: zlib-ng is refused unless asked for', (t) => {
	const dir = sandbox(t);
	const site = join(dir, 'fake-python');
	mkdirSync(site);
	writeFileSync(join(site, 'sitecustomize.py'), "import zlib\nzlib.ZLIBNG_VERSION = '2.2.4'\n");
	const refused = sh(dir, 'bash build.sh chrome', { PYTHONPATH: site, ALLOW_ZLIB_NG: '' });
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /zlib-ng/);
	assert.equal(existsSync(join(dir, 'dist', CHROME)), false);
	assert.match(ok(sh(dir, 'bash build.sh chrome', { PYTHONPATH: site, ALLOW_ZLIB_NG: '1' })).stderr, /warning: zlib-ng/);
});

test('build: another zlib that compresses differently is reported', (t) => {
	const dir = sandbox(t);
	const site = join(dir, 'fake-python');
	mkdirSync(site);
	const warning = /this zlib compresses differently/;
	// Other systems may really ship such a zlib.
	if (process.platform === 'linux') assert.doesNotMatch(ok(sh(dir, 'bash build.sh chrome')).stderr, warning);
	writeFileSync(join(site, 'sitecustomize.py'),
		'import zlib\nreal = zlib.compressobj\nzlib.compressobj = lambda level=-1, *rest: real(1, *rest)\n');
	assert.match(ok(sh(dir, 'bash build.sh chrome', { PYTHONPATH: site })).stderr, warning);
});
