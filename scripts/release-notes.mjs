#!/usr/bin/env node
// release-notes.mjs — print the GitHub Release notes for one version,
// taken from its CHANGELOG.md section. Fails when that section is missing
// or empty, when its heading has no release date (bump-version.sh was not
// run), or when [Unreleased] still lists changes: the tag would ship them
// without the notes saying so.
//
// Usage: node scripts/release-notes.mjs X.Y.Z > release-notes.md
import { readFileSync } from 'node:fs';

const version = process.argv[2] || '';
const fail = (message) => { console.error(`release-notes: ${message}`); process.exit(1); };
if (!/^\d+\.\d+\.\d+$/.test(version)) fail('usage: release-notes.mjs <MAJOR.MINOR.PATCH>');

const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const sections = new Map(changelog
	.split(/^## (?=\[)/m).slice(1)
	.map((section) => [section.slice(1, section.indexOf(']')), section.slice(section.indexOf('\n') + 1).trim()]));
/** Sub-headings alone are not notes. */
const hasEntries = (name) => /^(?!#)\s*\S/m.test(sections.get(name) || '');

if (!sections.has(version)) fail(`CHANGELOG.md has no ## [${version}] section`);
const heading = changelog.split('\n').find((line) => line.startsWith(`## [${version}]`));
if (!/\] - \d{4}-\d{2}-\d{2}\s*$/.test(heading)) fail(`"${heading}" has no release date; run scripts/bump-version.sh ${version}`);
if (!hasEntries(version)) fail(`the CHANGELOG.md section for ${version} is empty`);
if (hasEntries('Unreleased')) fail(`CHANGELOG.md still lists changes under [Unreleased]; move them into ${version}`);

console.log(`${sections.get(version)}

Packages: Chrome \`.zip\` (Chrome Web Store / load unpacked) and Firefox \`.xpi\` (AMO / temporary add-on).

Verify a download against \`SHA256SUMS.txt\`, and that this repository's release workflow built it:

\`\`\`bash
sha256sum --ignore-missing -c SHA256SUMS.txt
gh attestation verify <file> --repo ${process.env.GITHUB_REPOSITORY || 'pauljones0/claude-counter'}
\`\`\``);
