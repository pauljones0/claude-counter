import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');

function jsFiles(dir) {
	const out = [];
	for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
		if (entry.isDirectory()) out.push(...jsFiles(`${dir}/${entry.name}`));
		else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(`${dir}/${entry.name}`);
	}
	return out;
}

test('security guard: no code-running or HTML-parsing sinks in shipped JS', () => {
	const files = jsFiles('src').filter((f) => !f.includes('src/vendor/'));
	assert.ok(files.length > 10);
	for (const file of files) {
		const src = read(file);
		assert.doesNotMatch(src, /\beval\s*\(/, `${file}: eval()`);
		assert.doesNotMatch(src, /new\s+Function\s*\(/, `${file}: new Function()`);
		assert.doesNotMatch(src, /document\.write(ln)?\s*\(/, `${file}: document.write`);
		assert.doesNotMatch(src, /set(Timeout|Interval)\s*\(\s*['"`]/, `${file}: string timer`);
		// Any mention, so +=, ["innerHTML"], and aliases are caught too.
		const sink = src.match(/\b(innerHTML|outerHTML|insertAdjacentHTML|srcdoc|DOMParser|(set|parse)HTMLUnsafe|createContextualFragment)\b/);
		assert.equal(sink, null, `${file}: ${sink?.[0]}`);
	}
});

test('security guard: tokenizer is lazy (not a content script), bridge+tokenizer only web-accessible', () => {
	for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		const csJs = m.content_scripts.flatMap((cs) => cs.js || []);
		assert.ok(!csJs.some((f) => f.includes('vendor/o200k_base')), `${name}: tokenizer must load lazily`);
		assert.ok(csJs.includes('src/content/tokenizer-loader.js'), `${name}: loader missing`);
		const war = m.web_accessible_resources.flatMap((r) => r.resources);
		assert.deepEqual([...war].sort(), ['src/injected/bridge.js', 'src/vendor/o200k_base.js'], `${name}: web-accessible allowlist`);
		for (const r of m.web_accessible_resources) {
			assert.deepEqual(r.matches, ['https://claude.ai/*'], `${name}: WAR matches`);
		}
	}
});

test('security guard: permission allowlist (storage + optional notifications only)', () => {
	for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		assert.deepEqual(m.permissions, ['storage'], `${name}: permissions widened`);
		assert.deepEqual(m.optional_permissions || [], ['notifications'], `${name}: optional permissions widened`);
		assert.equal(m.host_permissions, undefined, `${name}: host_permissions must stay absent`);
		// Two entries, both claude.ai-only: document_start early bridge
		// injector + document_idle main bundle. No other origin, ever.
		assert.deepEqual(m.content_scripts.map((cs) => cs.matches),
			[['https://claude.ai/*'], ['https://claude.ai/*']], `${name}: content matches`);
		assert.equal(m.content_scripts[0].run_at, 'document_start', `${name}: early bridge timing`);
		assert.deepEqual(m.content_scripts[0].js, ['src/content/early-bridge.js'], `${name}: early entry is injector only`);
	}
});

test('security guard: no remote code / third-party endpoints in shipped JS', () => {
	const files = jsFiles('src').filter((f) => !f.includes('src/vendor/'));
	for (const file of files) {
		const src = read(file);
		for (const m of src.matchAll(/https?:\/\/[A-Za-z0-9.-]+/g)) {
			assert.ok(
				['https://claude.ai', 'https://github.com'].includes(m[0]),
				`${file}: unexpected remote origin ${m[0]}`);
		}
	}
});

test('version consistency: manifests, package.json, companion, CHANGELOG agree', () => {
	const versions = ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']
		.map((name) => JSON.parse(read(name)).version);
	assert.equal(new Set(versions).size, 1, `manifest versions disagree: ${versions}`);
	const pkg = JSON.parse(read('package.json'));
	assert.equal(pkg.version, versions[0], 'package.json version');
	const lock = JSON.parse(read('package-lock.json'));
	assert.equal(lock.version, versions[0], 'package-lock.json version');
	assert.equal(lock.packages[''].version, versions[0], 'package-lock.json root package version');
	assert.match(read('companion/lib.mjs'), new RegExp(`version: '${versions[0].replace(/\./g, '\\.')}'`), 'companion version');
	assert.match(read('CHANGELOG.md'), new RegExp(`## \\[${versions[0].replace(/\./g, '\\.')}\\]`), 'CHANGELOG entry');
});

test('CI guard: GitHub Actions are pinned (SHA or version tag, never a branch)', () => {
	for (const name of ['test.yml', 'release.yml']) {
		const yml = read(`.github/workflows/${name}`);
		for (const m of yml.matchAll(/uses:\s*([^\s#]+)/g)) {
			const ref = m[1].split('@')[1];
			assert.ok(ref, `${name}: unpinned action ${m[1]}`);
			assert.ok(/^[0-9a-f]{40}$/.test(ref) || /^v\d+(\.\d+)*$/.test(ref),
				`${name}: action ${m[1]} must pin a SHA or version tag, not a branch`);
		}
	}
});

test('build inventory: every manifest-referenced file is packaged by build.sh', () => {
	const build = read('build.sh');
	for (const name of ['manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		const refs = [
			...Object.values(m.icons || {}),
			m.action.default_popup,
			...(m.background?.scripts || []),
			m.background?.service_worker,
			...m.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
			...m.web_accessible_resources.flatMap((r) => r.resources)
		].filter(Boolean);
		for (const ref of refs) {
			assert.ok(existsSync(new URL(ref, root)), `${name}: missing file ${ref}`);
			assert.ok(build.includes(ref), `build.sh does not package ${ref} (referenced by ${name})`);
		}
	}
});

test('guard: background scripts load shared modules before background.js in every manifest', () => {
	for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		const scripts = m.background?.scripts || [];
		if (!scripts.length) continue; // chrome service worker imports instead
		const bg = scripts.indexOf('src/background.js');
		assert.ok(bg >= 0, `${name}: background.js missing`);
		for (const shared of scripts.filter((f) => f.startsWith('src/shared/'))) {
			assert.ok(scripts.indexOf(shared) < bg, `${name}: ${shared} must load before background.js`);
		}
	}
});

test('guard: shared load order identical in every inventory', () => {
	const order = ['core', 'usage', 'i18n', 'analytics', 'advanced', 'reliability', 'storage']
		.map((n) => `src/shared/${n}.js`);
	// Extension pages also need the popup/notification strings; claude.ai
	// pages must not carry them.
	const extensionOrder = [...order.toSpliced(3, 0, 'src/shared/i18n-extension.js'), 'src/shared/events.js'];
	for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
		const m = JSON.parse(read(name));
		const main = m.content_scripts.flatMap((cs) => cs.js || [])
			.filter((f) => f.startsWith('src/shared/'));
		assert.deepEqual(main, order, `${name} content load order`);
		const bg = (m.background?.scripts || []).filter((f) => f.startsWith('src/shared/'));
		if (bg.length) assert.deepEqual(bg, extensionOrder, `${name} background load order`);
	}
	const popup = read('src/popup/popup.html');
	const popupOrder = [...popup.matchAll(/shared\/([\w-]+)\.js/g)].map((m) => `src/shared/${m[1]}.js`);
	assert.deepEqual(popupOrder, extensionOrder, 'popup load order');
	const bgLine = read('src/background.js').split('\n').find((l) => l.includes('importScripts('));
	const bgOrder = [...bgLine.matchAll(/shared\/([\w-]+)\.js/g)].map((m) => `src/shared/${m[1]}.js`);
	assert.deepEqual(bgOrder, extensionOrder, 'background importScripts order');
	const build = read('build.sh');
	for (const f of extensionOrder) assert.ok(build.includes(f), `build.sh missing ${f}`);
});
