import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');
const flat = (rel) => read(rel).replace(/\s+/g, ' ');
const LISTINGS = ['store/chrome/description.txt', 'store/firefox/description.txt'];

test('docs: README and both store listings carry support and key disclosures', () => {
	for (const file of ['README.md', ...LISTINGS]) {
		const text = flat(file);
		for (const re of [/claudecounter@pauljones0\.uk/, /not affiliated with Anthropic/,
			/the open chat/, /90 days/, /project names/, /Sponsored line:(\*\*)? (none|no sponsor) is active/]) {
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

test('docs: Chrome summary matches the manifest description and fits', () => {
	const { message } = JSON.parse(read('_locales/en/messages.json')).extensionDescription;
	assert.ok(message.length <= 132);
	assert.ok(read('store/chrome/LISTING.md').includes(`> ${message}\n`));
});

test('docs: relative links in README and LISTING resolve', () => {
	for (const file of ['README.md', 'store/chrome/LISTING.md']) {
		for (const [, href] of read(file).matchAll(/\]\((?!https?:|#|mailto:)([^)#]+)\)/g)) {
			assert.ok(existsSync(new URL(href, new URL(file, root))), `${file}: ${href}`);
		}
	}
});

test('docs: screenshot script cannot fake claude.ai or write store images', () => {
	const code = read('scripts/screenshots.mjs').replace(/^\s*(\/\/|\/?\*).*$/gm, '');
	assert.doesNotMatch(code, /store\/|cc-usageRow|composer|inpage/i);
	const shots = read('docs/SCREENSHOT_SHOTLIST.md');
	for (const n of [1, 2, 3, 4, 5]) assert.ok(shots.includes(`screenshot-${n}-1280x800.png`), `shot ${n}`);
	for (const f of ['promo-small-440x280.png', 'promo-marquee-1400x560.png']) assert.ok(shots.includes(f), f);
});
