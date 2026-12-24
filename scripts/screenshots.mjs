#!/usr/bin/env node
// screenshots.mjs — render the real popup and welcome pages with demo data.
//
// Drafts for design review only. This script never draws claude.ai and
// never writes to store/: store and in-page images are captured by hand
// in a real browser (docs/SCREENSHOT_SHOTLIST.md).
//
// Usage: node scripts/screenshots.mjs [--readme]
//   --readme       also refresh screenshot.png (popup, demo data)
//   CC_SHOT_DIR    output folder (default dist/screenshots, git-ignored)
//   CHROME_BIN     Chrome binary (default google-chrome-stable)
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.env.CC_SHOT_DIR || join(root, 'dist/screenshots'));
const chrome = process.env.CHROME_BIN || 'google-chrome-stable';
const work = mkdtempSync(join(tmpdir(), 'cc-shots-'));
mkdirSync(outDir, { recursive: true });

// One clock for every popup render, so reset times agree between images.
// The spare 30s keeps "1h 04m" from ticking over while Chrome starts.
const now = Date.now();
const inMs = (ms) => new Date(now + ms + 30000).toISOString();
const demo = {
	snapshot: {
		usage: {
			five_hour: { utilization: 73.4, resets_at: inMs(64 * 60000), window_hours: 5 },
			seven_day: { utilization: 41.2, resets_at: inMs(74 * 3600000), window_hours: 168 }
		},
		state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'demo'
	},
	settings: {},
	history: Array.from({ length: 12 }, (_, i) => ({
		t: now - (12 - i) * 3600000, session: 10 + i * 5, weekly: 8 + i * 2
	})),
	context: null, profiles: null, draft: null, observations: []
};

/** Load a packaged page from its own folder, so relative paths resolve. */
function page(rel, edit = (html) => html) {
	const base = pathToFileURL(join(root, rel)).href;
	return edit(readFileSync(join(root, rel), 'utf8').replace('<head>', `<head>\n<base href="${base}">`));
}

function popup({ open = [], theme = 'light' } = {}) {
	const data = { ...demo, settings: { theme, language: 'en' } };
	return page('src/popup/popup.html', (html) => {
		for (const id of open) {
			const next = html.replace(new RegExp(`<details([^>]*) id="${id}"`), `<details$1 open id="${id}"`);
			if (next === html) throw new Error(`popup.html has no <details id="${id}">`);
			html = next;
		}
		return html.replace('<script src=', `<script>window.__CC_DEMO__ = ${JSON.stringify(data)};</script>\n<script src=`);
	});
}

function shot(name, html, width, height) {
	const htmlPath = join(work, `${name}.html`);
	const pngPath = join(outDir, `${name}.png`);
	writeFileSync(htmlPath, html);
	const r = spawnSync(chrome, [
		'--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
		'--allow-file-access-from-files', `--user-data-dir=${join(work, 'profile')}`,
		`--window-size=${width},${height}`, `--screenshot=${pngPath}`, pathToFileURL(htmlPath).href
	], { encoding: 'utf8', timeout: 30000 });
	if (r.error || r.status !== 0) throw new Error(`Chrome failed on ${name}: ${r.error?.message || r.stderr}`);
	return pngPath;
}

try {
	const main = shot('popup-default', popup(), 340, 420);
	shot('popup-default-dark', popup({ theme: 'dark' }), 340, 420);
	shot('popup-details', popup({ open: ['details'] }), 340, 1000);
	shot('popup-settings', popup({ open: ['settings-details'] }), 340, 900);
	shot('popup-settings-advanced', popup({ open: ['settings-details', 'advanced-details'] }), 340, 1400);
	shot('welcome', page('src/welcome/welcome.html'), 720, 1100);
	if (process.argv.includes('--readme')) copyFileSync(main, join(root, 'screenshot.png'));
	console.log('wrote demo-data drafts to', outDir);
} finally {
	rmSync(work, { recursive: true, force: true });
}
