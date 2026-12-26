#!/usr/bin/env node
// amo-descriptions.mjs — write the translated Firefox Add-ons descriptions,
// ready to paste, to dist/amo/. store/locales/ holds plain text shared with
// Chrome; AMO's version has bold headings and one extra Privacy line. The
// English one is store/firefox/description.txt.
//
// Usage: node scripts/amo-descriptions.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** "A background page updates the toolbar badge and optional alerts" */
export const BACKGROUND_LINE = {
	de: 'Eine Hintergrundseite aktualisiert das Symbol in der Symbolleiste und die optionalen Hinweise',
	es: 'Una página en segundo plano actualiza la insignia de la barra de herramientas y las alertas opcionales',
	fr: 'Une page en arrière-plan met à jour le badge de la barre d’outils et les alertes facultatives',
	ja: 'バックグラウンドページがツールバーのバッジと任意の通知を更新します',
	pt: 'Uma página em segundo plano atualiza o selo da barra de ferramentas e os alertas opcionais'
};

const INTRO_BLOCKS = 3; // tagline, what it is, overview; the rest have headings
const SOURCE_BULLET = /^- .*https:\/\/github\.com\/pauljones0\/claude-counter$/m;

export function amoDescription(plain, backgroundLine) {
	if (plain.match(new RegExp(SOURCE_BULLET, 'gm'))?.length !== 1) {
		throw new Error('expected one bullet ending in the source link');
	}
	return plain
		.replace(SOURCE_BULLET, (bullet) => `- ${backgroundLine}\n${bullet}`)
		.split('\n\n')
		.map((block, i) => (i < INTRO_BLOCKS ? block : block.replace(/^(.+)\n/, '**$1**\n\n')))
		.join('\n\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const root = new URL('../', import.meta.url);
	mkdirSync(new URL('dist/amo/', root), { recursive: true });
	for (const [locale, line] of Object.entries(BACKGROUND_LINE)) {
		const name = `description.${locale}.txt`;
		const text = readFileSync(new URL(`store/locales/${name}`, root), 'utf8');
		writeFileSync(new URL(`dist/amo/${name}`, root), amoDescription(text, line));
		console.log(`dist/amo/${name}`);
	}
}
