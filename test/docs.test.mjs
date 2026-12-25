import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');
const flat = (rel) => read(rel).replace(/\s+/g, ' ');
const LISTINGS = ['store/chrome/description.txt', 'store/firefox/description.txt'];

test('docs: README and both store listings carry support and key disclosures', () => {
	for (const file of ['README.md', ...LISTINGS]) {
		const text = flat(file);
		for (const re of [/claudecounter@pauljones0\.uk/, /not affiliated with Anthropic/,
			/the open chat/, /90 days/, /project names/, /No ads or sponsored content/i]) {
			assert.match(text, re, file);
		}
	}
	assert.match(read('store/chrome/LISTING.md'), /claudecounter@pauljones0\.uk/);
});

test('docs: Chrome and Firefox descriptions make the same claims', () => {
	const claims = (file) => read(file).split('\n')
		.map((l) => l.replaceAll('**', '').trim().toLowerCase())
		.filter((l) => l && !l.startsWith('- a background page'));
	assert.deepEqual(claims(LISTINGS[0]), claims(LISTINGS[1]));
	assert.doesNotMatch(read(LISTINGS[1]), /^#/m, 'AMO Markdown has no headings');
});

test('docs: the summary fits Chrome and package.json repeats it', () => {
	const { message } = JSON.parse(read('_locales/en/messages.json')).extensionDescription;
	assert.ok(message.length <= 132);
	assert.equal(JSON.parse(read('package.json')).description, message);
});

test('docs: README states the browser minimums from the manifests', () => {
	const { gecko } = JSON.parse(read('manifest_firefox.json')).browser_specific_settings;
	assert.match(flat('README.md'), new RegExp(`Firefox ${parseInt(gecko.strict_min_version, 10)} or newer`));
	const { minimum_chrome_version: chrome } = JSON.parse(read('manifest_chrome.json'));
	assert.match(flat('README.md'), new RegExp(`version ${chrome} or newer`));
});

test('docs: vendored tokenizer matches its published checksum', () => {
	const hash = createHash('sha256').update(readFileSync(new URL('src/vendor/o200k_base.js', root))).digest('hex');
	for (const file of ['THIRD_PARTY_NOTICES.md', 'store/firefox/LISTING.md']) assert.ok(read(file).includes(hash), file);
});

test('docs: every notifications disclosure mentions backup import', () => {
	for (const file of ['README.md', 'PRIVACY.md', 'SECURITY.md', ...LISTINGS,
		'store/chrome/LISTING.md', 'store/firefox/LISTING.md']) {
		assert.match(flat(file), /backup (that has|with) alerts on/, file);
	}
});

test('docs: bug template asks for diagnostics and warns that issues are public', () => {
	const text = flat('.github/ISSUE_TEMPLATE/bug_report.md');
	for (const re of [/Copy diagnostics/, /Issues are public/, /chat text/]) assert.match(text, re);
});

test('docs: relative links in README and LISTING resolve', () => {
	for (const file of ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'store/chrome/LISTING.md', 'store/edge/LISTING.md', 'store/firefox/LISTING.md']) {
		for (const [, href] of read(file).matchAll(/\]\((?!https?:|#|mailto:)([^)#]+)\)/g)) {
			assert.ok(existsSync(new URL(href, new URL(file, root))), `${file}: ${href}`);
		}
	}
});

test('docs: listings say the affiliation and no-ads lines once, and do not overstate labels', () => {
	for (const file of LISTINGS) {
		const text = read(file);
		assert.equal(text.match(/affiliated/g).length, 1, file);
		assert.equal(text.match(/\bads\b/g).length, 1, file);
		assert.doesNotMatch(text, /labelled as an estimate/, file);
	}
});

test('docs: README names the export button as the page shows it', () => {
	const [, label] = read('src/content/ui.js').match(/exportButton\.textContent = '([^']+)'/);
	assert.ok(read('README.md').includes(`"${label}" button`));
});

test('docs: the lastActiveOrg cookie is disclosed wherever access is described', () => {
	for (const file of ['README.md', 'PRIVACY.md', 'store/chrome/LISTING.md']) assert.match(read(file), /lastActiveOrg/, file);
});

test('docs: never-released changelog milestones say so', () => {
	const headings = read('CHANGELOG.md').match(/^## .+$/gm);
	for (const v of ['0.6.0', '0.5.0']) assert.match(headings.find((h) => h.includes(`[${v}]`)), /Never released/);
	assert.ok(headings.includes('## [0.4.3] - 2026-03-28'), 'date of the v0.4.3 tag');
});

test('docs: shot list sections are in capture order', () => {
	const order = [...read('docs/SCREENSHOT_SHOTLIST.md').matchAll(/^### Shot (\d)/gm)].map((m) => Number(m[1]));
	assert.deepEqual(order, [1, 2, 3, 4, 5]);
});

test('docs: screenshot script cannot fake claude.ai or write store images', () => {
	const code = read('scripts/screenshots.mjs').replace(/^\s*(\/\/|\/?\*).*$/gm, '');
	assert.doesNotMatch(code, /store\/|cc-usageRow|composer|inpage/i);
	const shots = read('docs/SCREENSHOT_SHOTLIST.md');
	for (const n of [1, 2, 3, 4, 5]) assert.ok(shots.includes(`screenshot-${n}-1280x800.png`), `shot ${n}`);
	for (const f of ['promo-small-440x280.png', 'promo-marquee-1400x560.png']) assert.ok(shots.includes(f), f);
});
