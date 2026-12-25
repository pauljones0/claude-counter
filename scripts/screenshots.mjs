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
import { spawn } from 'node:child_process';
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

/** Minimal DevTools client over Chrome's pipe. The one-shot --screenshot
 * flag never exits on some Chrome versions, and cannot measure the page. */
function connect(proc) {
	const [input, output] = [proc.stdio[3], proc.stdio[4]];
	const waiting = new Map();
	let nextId = 0;
	let buffer = '';
	const fail = (err) => {
		for (const { reject } of waiting.values()) reject(err);
		waiting.clear();
	};
	proc.once('error', fail);
	proc.once('exit', () => fail(new Error('Chrome exited early')));
	input.on('error', fail);
	output.setEncoding('utf8').on('data', (chunk) => {
		const parts = (buffer + chunk).split('\0');
		buffer = parts.pop();
		for (const msg of parts.map((part) => JSON.parse(part))) {
			const call = waiting.get(msg.id);
			if (!call) continue;
			waiting.delete(msg.id);
			if (msg.error) call.reject(new Error(msg.error.message));
			else call.resolve(msg.result);
		}
	});
	return (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
		waiting.set(++nextId, { resolve, reject });
		input.write(`${JSON.stringify({ id: nextId, method, params, sessionId })}\0`);
	});
}

/** Render at 2x. The image is as tall as the page, up to maxHeight. */
async function shot(send, name, html, width, maxHeight) {
	const htmlPath = join(work, `${name}.html`);
	const pngPath = join(outDir, `${name}.png`);
	writeFileSync(htmlPath, html);
	const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
	const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
	const size = (height) => send('Emulation.setDeviceMetricsOverride',
		{ width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
	const evaluate = async (expression) => {
		const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
		if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.text}`);
		return r.result.value;
	};
	await size(maxHeight);
	const url = pathToFileURL(htmlPath).href;
	await send('Page.navigate', { url }, sessionId);
	while (!await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`)) {
		await new Promise((r) => { setTimeout(r, 25); });
	}
	// Let the page's own first render and fonts settle before measuring.
	await evaluate('document.fonts.ready.then(() => new Promise((r) => setTimeout(r, 300)))');
	await size(Math.min(maxHeight, await evaluate('Math.ceil(document.body.getBoundingClientRect().bottom)')));
	const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
	writeFileSync(pngPath, Buffer.from(data, 'base64'));
	return pngPath;
}

const proc = spawn(chrome, [
	'--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox', '--no-first-run',
	'--disable-background-networking', '--disable-component-update', '--allow-file-access-from-files',
	'--remote-debugging-pipe', `--user-data-dir=${join(work, 'profile')}`, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const exited = new Promise((r) => { proc.once('exit', r); proc.once('error', r); });
const watchdog = setTimeout(() => proc.kill('SIGKILL'), 30000);

try {
	const send = connect(proc);
	const [main] = await Promise.all([
		shot(send, 'popup-default', popup(), 340, 600),
		shot(send, 'popup-default-dark', popup({ theme: 'dark' }), 340, 600),
		shot(send, 'popup-details', popup({ open: ['details'] }), 340, 1000),
		shot(send, 'popup-settings', popup({ open: ['settings-details'] }), 340, 900),
		shot(send, 'popup-settings-advanced', popup({ open: ['settings-details', 'advanced-details'] }), 340, 1400),
		shot(send, 'welcome', page('src/welcome/welcome.html'), 720, 1100)
	]);
	if (process.argv.includes('--readme')) copyFileSync(main, join(root, 'screenshot.png'));
	console.log('wrote demo-data drafts to', outDir);
} finally {
	clearTimeout(watchdog);
	proc.kill('SIGKILL');
	await exited;
	rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
