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
		const src = read(file).replaceAll("'http://www.w3.org/2000/svg'", "");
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
		const src = read(file).replaceAll("'http://www.w3.org/2000/svg'", '');
		// Only the page bridge requests anything, through the fetch it wrapped.
		assert.doesNotMatch(src, /\bfetch\s*\((?!\))|\b(XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon|RTCPeerConnection)\b/, `${file}: network API`);
		assert.doesNotMatch(src, /['"`]\/\/[a-z0-9-]+\./i, `${file}: protocol-relative URL`);
		for (const m of src.matchAll(/(?:https?|wss?):\/\/[A-Za-z0-9.-]+/g)) {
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

test('version consistency: the userscript is a frozen fork, not a missed bump', () => {
	const script = read('userscript/claude-counter.user.js');
	assert.match(script, /^\/\/ @version\s+0\.4\.3-userscript$/m);
	assert.match(script, /LEGACY \/ UNSUPPORTED: frozen 0\.4\.x fork/);
});

const workflows = readdirSync(new URL('.github/workflows/', root)).map((name) => [name, read(`.github/workflows/${name}`)]);

test('CI guard: every action is pinned to a full commit SHA', () => {
	assert.ok(workflows.length >= 2);
	for (const [name, yml] of workflows) {
		for (const [, action] of yml.matchAll(/uses:\s*([^\s#]+)/g)) {
			if (action.startsWith('./')) continue; // this repository, same commit
			assert.match(action, /@[0-9a-f]{40}$/, `${name}: ${action}`);
		}
		assert.doesNotMatch(yml, /runs-on:.*-latest/, `${name}: runner image must be pinned`);
	}
});

test('CI guard: only the publish job can write, and it runs no repository code', () => {
	for (const [name, yml] of workflows) {
		assert.match(yml, /^permissions:\n {2}contents: read\n/m, `${name}: read-only by default`);
	}
	const [before, publish] = read('.github/workflows/release.yml').split('\n  publish:\n');
	assert.doesNotMatch(before, /: write\b/);
	assert.match(publish, /contents: write/);
	assert.doesNotMatch(publish, /actions\/checkout|\b(npm|npx|node|python3?|bash) /);
	assert.doesNotMatch(publish, /--clobber/, 'published files are never replaced');
});

test('CI guard: jobs run the Node and Python they pin, never the runner image\'s', () => {
	const release = read('build.sh').match(/^RELEASE_PYTHON="(3\.\d+\.\d+)"/m)[1];
	let jobs = 0;
	for (const [name, yml] of workflows) {
		for (const job of yml.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m)) {
			const label = `${name}: ${job.match(/[\w-]+/)[0]}`;
			const code = job.replace(/^\s*#.*$/gm, '');
			jobs++;
			if (/\b(node|npm) /.test(code)) assert.match(code, /actions\/setup-node@/, `${label} needs setup-node`);
			// The test suite runs build.sh too.
			if (/build\.sh|npm test|npm run coverage/.test(code)) assert.match(code, /actions\/setup-python@/, `${label} needs setup-python`);
			for (const [, pin] of code.matchAll(/python(?:-version)?: "([^"]+)"/g)) {
				if (label !== 'test.yml: package' || pin !== '3.11') assert.equal(pin, release, `${label}: Python pin`);
			}
		}
	}
	assert.ok(jobs >= 8, `only ${jobs} jobs found`);
	assert.ok(read('.github/workflows/test.yml').includes(`{ os: ubuntu-24.04, python: "${release}" }`),
		'the packages that get released are built with the release Python');
	assert.match(read('.github/workflows/release.yml'), /\n {2}build:\n[^]*node-version: 24\n/);
});

test('CI guard: what is released is what was tested, with locked tools', () => {
	const release = read('.github/workflows/release.yml');
	const ci = read('.github/workflows/test.yml');
	assert.match(release, /diff tested\/SHA256SUMS\.txt dist\/SHA256SUMS\.txt/);
	for (const [name, yml] of workflows) assert.doesNotMatch(yml, /\bnpx\b|npm (i|install)\b/, `${name}: tools come from a lockfile`);
	// The -min browsers must be the versions the manifests promise.
	const browsers = read('scripts/fetch-browser.sh');
	assert.match(ci, /browser: \[chrome, chrome-min, firefox, firefox-min\]/);
	const { minimum_chrome_version: chrome } = JSON.parse(read('manifest_chrome.json'));
	const firefox = JSON.parse(read('manifest_firefox.json')).browser_specific_settings.gecko.strict_min_version;
	assert.match(browsers, new RegExp(`chrome-min\\) # Chromium ${chrome}\\.`));
	assert.ok(browsers.includes(`/${firefox}/linux-x86_64/en-US/firefox-${firefox}.tar.xz`));
	assert.match(ci, /\| sha256sum -c -\n\s+tar .*\n.*xargs -0 "\$RUNNER_TEMP\/shellcheck\//, 'shellcheck is pinned and checked');
	assert.equal(browsers.match(/^\s+URL=/gm).length, browsers.match(/^\s+SHA=[0-9a-f]{64}$/gm).length);
});

test('CI guard: coverage can see every shipped script', () => {
	// Files no test loads are left out of the report instead of counting as 0%.
	const suite = readdirSync(new URL('test/', root)).filter((f) => f.endsWith('.mjs')).map((f) => read(`test/${f}`)).join('\n');
	for (const file of jsFiles('src').filter((f) => !f.includes('/vendor/'))) {
		const name = file.split('/').pop().replace('.js', '');
		assert.match(suite, new RegExp(`['"\`/]${name}(\\.js)?['"\`]`), `${file} is loaded by no test`);
	}
});

test('guard: text files are LF in every checkout, so package bytes are too', () => {
	assert.match(read('.gitattributes'), /^\* text=auto eol=lf$/m);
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
	const extensionOrder = [...order.toSpliced(3, 0, 'src/shared/i18n-extension.js'), 'src/shared/transfer.js', 'src/shared/events.js'];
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
