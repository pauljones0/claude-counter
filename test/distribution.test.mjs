import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');
const json = (rel) => JSON.parse(read(rel));
const summary = json('_locales/en/messages.json').extensionDescription.message;

test('manifests: Chrome and Firefox differ only where the browsers require it', () => {
	const chrome = json('manifest_chrome.json');
	const firefox = json('manifest_firefox.json');
	assert.deepEqual(json('manifest.json'), firefox, 'repo-root manifest is the Firefox one');

	assert.equal(chrome.browser_specific_settings, undefined);
	assert.ok(Number(chrome.minimum_chrome_version) >= 105, 'popup.css uses :has()');
	assert.deepEqual(chrome.background, { service_worker: 'src/background.js' });
	assert.equal(firefox.minimum_chrome_version, undefined);
	assert.equal(firefox.background.service_worker, undefined);

	for (const m of [chrome, firefox]) {
		delete m.background;
		delete m.browser_specific_settings;
		delete m.minimum_chrome_version;
	}
	assert.deepEqual(chrome, firefox);
});

test('Firefox: AMO id and data collection declaration', () => {
	const { gecko } = json('manifest_firefox.json').browser_specific_settings;
	assert.equal(gecko.id, '{cf7799c8-d878-41ff-8005-167bee7ab3d6}', 'changing the id orphans installed users');
	assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
	assert.ok(parseFloat(gecko.strict_min_version) >= 142);
});

test('store summary: listing packs quote the packaged text', () => {
	for (const store of ['chrome', 'firefox']) {
		assert.ok(read(`store/${store}/LISTING.md`).includes(`\n${summary}\n`), store);
	}
});

test('store descriptions: same facts, disclosures present, no unsupported markup', () => {
	const chrome = read('store/chrome/description.txt');
	const firefox = read('store/firefox/description.txt');
	assert.ok(chrome.length >= 250 && chrome.length <= 10000, 'Edge length limits');
	assert.doesNotMatch(chrome, /\*\*|^#/m, 'Chrome and Edge show plain text');
	assert.doesNotMatch(firefox, /^#/m, 'AMO has no headings');
	for (const text of [chrome, firefox]) {
		assert.match(text, /not affiliated with Anthropic/);
		assert.match(text, /No ads or sponsored content/);
		assert.match(text, /usage limits/, 'the phrase people search for');
		assert.match(text, /open chat as a Markdown file/, 'on by default, so disclosed');
	}
	const bullets = (text) => text.split('\n').filter((l) => l.startsWith('- '));
	const extra = bullets(firefox).filter((l) => !bullets(chrome).includes(l));
	assert.deepEqual(extra, ['- A background page updates the toolbar badge and optional alerts']);
	assert.equal(bullets(firefox).length, bullets(chrome).length + 1);
});

test('store descriptions: no word repeated past the Chrome spam guidance', () => {
	// The product name and what it measures, in each language.
	const words = { en: ['claude', 'usage'], de: ['claude', 'nutzung', 'limits'], es: ['claude', 'uso', 'límites'],
		fr: ['claude', 'utilisation', 'limites'], ja: ['claude', '使用量', '上限'], pt: ['claude', 'uso', 'limites'] };
	assert.deepEqual(Object.keys(words).sort(), readdirSync(new URL('_locales/', root)).sort());
	for (const [loc, list] of Object.entries(words)) {
		const text = read(loc === 'en' ? 'store/chrome/description.txt' : `store/locales/description.${loc}.txt`);
		for (const word of list) {
			// Japanese words have no spaces around them, so count those anywhere.
			const re = /[^\p{Script=Latin}]/u.test(word) ? new RegExp(word, 'giu') : new RegExp(`(?<!\\p{L})${word}(?!\\p{L})`, 'giu');
			const uses = (text.match(re) || []).length;
			assert.ok(uses >= 1 && uses <= 5, `${loc}: "${word}" appears ${uses} times`);
		}
	}
});

test('store descriptions: saved account data and the cookie are disclosed in every language', () => {
	const files = ['store/chrome/description.txt', 'store/firefox/description.txt',
		...readdirSync(new URL('store/locales/', root)).map((f) => `store/locales/${f}`)];
	for (const file of files) {
		const bullets = read(file).split('\n').filter((l) => l.startsWith('- '));
		assert.equal(bullets.filter((l) => l.includes('lastActiveOrg')).length, 1, `${file}: cookie`);
		assert.equal(bullets.filter((l) => /API/.test(l)).length, 1, `${file}: API key names`);
	}
});

test('localized descriptions: one per packaged language, same outline, chat download disclosed', () => {
	const files = readdirSync(new URL('store/locales/', root)).sort();
	const locales = readdirSync(new URL('_locales/', root)).filter((l) => l !== 'en').sort();
	assert.deepEqual(files, locales.map((l) => `description.${l}.txt`));
	const blocks = (text) => text.split(/\n\n/).length;
	const features = (text) => text.split(/\n\n/)[3].split('\n').filter((l) => l.startsWith('- ')).length;
	const english = read('store/chrome/description.txt');
	for (const file of files) {
		const text = read(`store/locales/${file}`);
		assert.equal(blocks(text), blocks(english), file);
		assert.equal(features(text), features(english), file);
		assert.match(text, /Markdown/, file);
		assert.doesNotMatch(text, /\*\*|^#/m, `${file}: plain text`);
	}
});

test('store listings tell reviewers about the chat download', () => {
	const chrome = read('store/chrome/LISTING.md');
	const section = (text, name) => text.split(`## ${name}\n`)[1].split('\n## ')[0];
	assert.match(section(chrome, 'Single purpose'), /Markdown/);
	for (const text of [chrome, read('store/firefox/LISTING.md')]) assert.match(section(text, 'Reviewer notes'), /Markdown/);
});

test('privacy policy: both copies match and carry the Limited Use statement', () => {
	const policy = read('PRIVACY.md');
	assert.equal(read('docs/PRIVACY.md'), policy);
	assert.match(policy, /including the Limited Use requirements/);
});

test('Edge listing: every packaged locale has a description and search terms within the limits', () => {
	const doc = read('store/edge/LISTING.md');
	const rows = [...doc.matchAll(/^\| `(\w+)` \| `([^`]+)` \| (\w+) \|$/gm)].map((m) => m.slice(1));
	const extra = read('build.sh').match(/for loc in \(([^)]*)\)/)[1].match(/\w+/g);
	assert.deepEqual(rows.map(([loc]) => loc).sort(), [...readdirSync(new URL('_locales/', root)), ...extra].sort());
	const sections = doc.split('\n### ').slice(1).map((s) => s.split('\n## ')[0]);
	assert.deepEqual(sections.map((s) => s.split('\n')[0]).sort(), [...new Set(rows.map((r) => r[2]))].sort());
	for (const [loc, file] of rows) {
		assert.ok(loc === 'en' ? file === 'store/chrome/description.txt' : file.endsWith(`.${loc.split('_')[0]}.txt`), loc);
		const { length } = read(file);
		assert.ok(length >= 250 && length <= 10000, `${file}: ${length} characters`);
	}
	for (const section of sections) {
		const terms = [...section.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
		assert.ok(terms.length > 0 && terms.length <= 7, section);
		assert.equal(new Set(terms).size, terms.length);
		assert.ok(terms.every((t) => t.length <= 30), section);
		assert.ok(terms.join(' ').split(/\s+/).length <= 21, section);
	}
});

test('store images have the size their filename promises', () => {
	// No images until real captures exist (docs/SCREENSHOT_SHOTLIST.md).
	for (const store of ['chrome', 'firefox']) {
		const dir = new URL(`store/${store}/assets/`, root);
		const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png')) : [];
		for (const file of files) {
			const png = readFileSync(new URL(file, dir));
			assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, file.match(/(\d+x\d+)\.png$/)[1], `${store}/${file}`);
		}
	}
});

test('build.sh packages every locale', () => {
	const build = read('build.sh');
	for (const loc of readdirSync(new URL('_locales/', root))) {
		assert.ok(build.includes(`_locales/${loc}/messages.json`), loc);
	}
});

test('userscript: claude.ai only, no privileges, remote tokenizer pinned', () => {
	const header = read('userscript/claude-counter.user.js').split('==/UserScript==')[0];
	const values = (key) => [...header.matchAll(new RegExp(`^// @${key}\\s+(\\S+)$`, 'gm'))].map((m) => m[1]);
	assert.deepEqual(values('match'), ['https://claude.ai/*']);
	assert.deepEqual(values('grant'), ['none']);
	assert.equal(values('require').length, 1);
	const bundled = createHash('sha256').update(readFileSync(new URL('src/vendor/o200k_base.js', root))).digest('hex');
	const [, version] = read('THIRD_PARTY_NOTICES.md').match(/gpt-tokenizer@(\d+\.\d+\.\d+)/);
	assert.equal(values('require')[0],
		`https://unpkg.com/gpt-tokenizer@${version}/dist/o200k_base.js#sha256=${bundled}`, 'same file as the extension');
});
