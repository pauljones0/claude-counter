import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { BACKGROUND_LINE, amoDescription } from '../scripts/amo-descriptions.mjs';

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

test('docs: translated descriptions keep the English facts and repetition limits', () => {
	const english = read(LISTINGS[0]);
	const count = (text, re) => (text.match(re) || []).length;
	const bullets = (text) => text.split(/\n\n/).map((block) => count(block, /^- /gm));
	// Wording that says the interface labels token counts, which English does not claim.
	const overstated = /gekennzeichnet|se marcan como|signalés comme|são marcados como|明記/;
	for (const name of readdirSync(new URL('store/locales/', root))) {
		const file = `store/locales/${name}`;
		const text = read(file);
		assert.deepEqual(bullets(text), bullets(english), `${file}: bullets per section`);
		assert.ok(text.trimEnd().endsWith('\nclaudecounter@pauljones0.uk'), `${file}: support email`);
		for (const fact of ['https://claude.ai', 'https://github.com/pauljones0/claude-counter', 'Anthropic', 'Alt+Shift+C', '90', 'MCP']) {
			assert.ok(text.includes(fact), `${file}: ${fact}`);
		}
		assert.ok(count(text, /claude/gi) <= count(english, /claude/gi), `${file}: "Claude" repeated more than in English`);
		assert.doesNotMatch(text, overstated, file);
	}
});

test('docs: AMO descriptions are generated from the shared texts, ready to paste', () => {
	// The hand-written English pair shows what the script has to produce.
	const english = amoDescription(read(LISTINGS[0]), 'A background page updates the toolbar badge and optional alerts');
	assert.equal(english.toLowerCase(), read(LISTINGS[1]).toLowerCase());
	const locales = readdirSync(new URL('store/locales/', root)).map((f) => f.split('.')[1]);
	assert.deepEqual(Object.keys(BACKGROUND_LINE).sort(), locales.sort());
	for (const loc of locales) {
		const text = amoDescription(read(`store/locales/description.${loc}.txt`), BACKGROUND_LINE[loc]);
		assert.equal(text.match(/^\*\*.+\*\*$/gm).length, english.match(/^\*\*.+\*\*$/gm).length, loc);
		assert.ok(text.includes(`\n- ${BACKGROUND_LINE[loc]}\n`), loc);
	}
	assert.throws(() => amoDescription('One.\n\nTwo.\n', 'x'));
});

test('docs: README and descriptions say some notes are English only', () => {
	for (const file of ['README.md', ...LISTINGS]) assert.match(flat(file), /some longer estimate notes are English only/i, file);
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
	assert.match(read('README.md'), /download button that saves the current conversation branch as\s+Markdown/i);
});

test('docs: the lastActiveOrg cookie is disclosed wherever access is described', () => {
	const locales = readdirSync(new URL('store/locales/', root)).map((f) => `store/locales/${f}`);
	for (const file of ['README.md', 'PRIVACY.md', 'store/chrome/LISTING.md', 'store/firefox/LISTING.md', ...LISTINGS, ...locales]) {
		assert.match(read(file), /lastActiveOrg/, file);
	}
});

test('docs: drafts are never described as part of the chat download', () => {
	for (const file of ['README.md', ...LISTINGS]) assert.match(flat(file), /draft text is never saved/i, file);
});

test('docs: never-released changelog milestones say so', () => {
	const headings = read('CHANGELOG.md').match(/^## .+$/gm);
	for (const v of ['0.6.0', '0.5.0']) assert.match(headings.find((h) => h.includes(`[${v}]`)), /Never released/);
	assert.ok(headings.includes('## [0.4.3] - 2026-03-28'), 'date of the v0.4.3 tag');
	// README's note is the one place that tracks this; the release check reads it.
	assert.doesNotMatch(read('CHANGELOG.md'), /Published so far/);
});

test('docs: each changelog version uses a heading once', () => {
	for (const section of read('CHANGELOG.md').split(/^## /m).slice(1)) {
		const names = section.match(/^### .+$/gm) || [];
		assert.deepEqual(names, [...new Set(names)], section.split('\n')[0]);
	}
});

test('docs: README says thresholds are percent used and which versions have a popup', () => {
	assert.match(flat('README.md'), /80% and 95% used/);
	assert.match(flat('README.md'), /0\.4\.3 and older have no popup/);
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
	assert.ok(shots.includes('store/firefox/assets/'), 'Firefox captures have their own folder');
	for (const f of ['promo-small-440x280.png', 'promo-marquee-1400x560.png']) assert.ok(shots.includes(f), f);
});
