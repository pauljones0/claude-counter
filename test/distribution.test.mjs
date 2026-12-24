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
	}
	const bullets = (text) => text.split('\n').filter((l) => l.startsWith('- '));
	const extra = bullets(firefox).filter((l) => !bullets(chrome).includes(l));
	assert.deepEqual(extra, ['- A background page updates the toolbar badge and optional alerts']);
	assert.equal(bullets(firefox).length, bullets(chrome).length + 1);
});

test('localized descriptions: every packaged language, same structure as English', () => {
	const shape = (text) => text.trim().split('\n').map((l) => (l === '' ? '' : l.startsWith('- ') ? '-' : 'text'));
	const english = read('store/chrome/description.txt');
	const languages = readdirSync(new URL('_locales/', root)).filter((l) => l !== 'en');
	assert.deepEqual(readdirSync(new URL('store/locales/', root)).sort(),
		languages.map((l) => `description.${l}.txt`).sort());
	for (const lang of languages) {
		const text = read(`store/locales/description.${lang}.txt`);
		assert.deepEqual(shape(text), shape(english), lang);
		assert.ok(text.length >= 250 && text.length <= 10000, `${lang}: Edge length limits`);
		assert.doesNotMatch(text, /\*\*|^#/m, lang);
		for (const fact of ['https://claude.ai', 'https://github.com/pauljones0/claude-counter',
			'claudecounter@pauljones0.uk', 'Alt+Shift+C', '90']) {
			assert.ok(text.includes(fact), `${lang}: ${fact}`);
		}
		assert.equal(text.match(/Anthropic/g).length, english.match(/Anthropic/g).length, `${lang}: disclaimers`);
	}
});

test('vendored tokenizer: notices and AMO reviewer notes identify the exact file', () => {
	const hash = createHash('sha256').update(readFileSync(new URL('src/vendor/o200k_base.js', root))).digest('hex');
	for (const file of ['THIRD_PARTY_NOTICES.md', 'store/firefox/LISTING.md']) {
		assert.ok(read(file).includes(hash), file);
		assert.match(read(file), /gpt-tokenizer@\d+\.\d+\.\d+\/dist\/o200k_base\.js/, file);
	}
});

test('Firefox listing: screenshots exist and captions match the shot list', () => {
	const rows = [...read('store/firefox/LISTING.md').matchAll(/^\| `(screenshot-[^`]+)` \| (.+) \|$/gm)];
	assert.equal(rows.length, 5);
	const shots = read('docs/SCREENSHOT_SHOTLIST.md');
	for (const [, file, caption] of rows) {
		assert.ok(existsSync(new URL(`store/chrome/assets/${file}`, root)), file);
		assert.ok(shots.includes(`**Caption:** ${caption}\n`), caption);
	}
});

test('Edge search terms stay within the store limits', () => {
	const section = read('store/edge/LISTING.md').split('## Search terms')[1].split('\n## ')[0];
	const terms = [...section.matchAll(/^- (.+)$/gm)].map((m) => m[1]);
	assert.ok(terms.length > 0 && terms.length <= 7);
	assert.ok(terms.every((t) => t.length <= 30));
	assert.ok(terms.join(' ').split(/\s+/).length <= 21);
});

test('store images have the size their filename promises', () => {
	const files = readdirSync(new URL('store/chrome/assets/', root)).filter((f) => f.endsWith('.png'));
	assert.ok(files.length > 0);
	for (const file of files) {
		const png = readFileSync(new URL(`store/chrome/assets/${file}`, root));
		assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, file.match(/(\d+x\d+)\.png$/)[1], file);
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
	assert.match(values('require')[0], /@\d+\.\d+\.\d+\/.*#sha256=[0-9a-f]{64}$/);
});
