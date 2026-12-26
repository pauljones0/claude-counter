#!/usr/bin/env node
// smoke-chrome.mjs — load the built Chrome package in a real, headless
// Chrome and check that every part starts without an error: service
// worker, popup, welcome page, content scripts and the page bridge. Then
// use a stand-in chat page (smoke-site.mjs): bars, tokens, draft, stream.
//
// claude.ai is never contacted: DNS is blocked and its page and API
// answers are served from here. No screenshots are taken.
// Works back to minimum_chrome_version, which CI also runs.
//
// Usage: bash build.sh chrome && node scripts/smoke-chrome.mjs [package.zip]
//   CHROME_BIN   Chrome binary (default google-chrome)
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_PATH, answer, useChatPage } from './smoke-site.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, 'manifest_chrome.json'), 'utf8'));
const zip = resolve(process.argv[2] || join(root, `dist/claude-counter-${version}-chrome.zip`));
const work = mkdtempSync(join(tmpdir(), 'cc-smoke-'));
const unpacked = join(work, 'extension');
const problems = [];
const TIMEOUT_MS = 20000;

function check(ok, label) {
	console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}`);
	if (!ok) problems.push(label);
}

/** Poll until fn returns something truthy; null on timeout. */
async function until(fn) {
	const end = Date.now() + TIMEOUT_MS;
	while (Date.now() < end) {
		const value = await fn();
		if (value) return value;
		await new Promise((r) => { setTimeout(r, 50); });
	}
	return null;
}

/** DevTools protocol over fds 3/4: NUL-separated JSON, no open port. */
function connect(child) {
	const pending = new Map();
	const listeners = new Set();
	let nextId = 1;
	let buffer = '';
	const failAll = (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); };
	child.on('error', failAll);
	child.on('exit', (code) => failAll(new Error(`Chrome exited (${code})`)));
	child.stdio[3].on('error', failAll);
	child.stdio[4].setEncoding('utf8').on('data', (chunk) => {
		const parts = (buffer + chunk).split('\0');
		buffer = parts.pop();
		for (const msg of parts.map((part) => JSON.parse(part))) {
			const waiter = pending.get(msg.id);
			if (!waiter) { for (const fn of listeners) fn(msg); continue; }
			pending.delete(msg.id);
			if (msg.error) waiter.reject(new Error(msg.error.message));
			else waiter.resolve(msg.result);
		}
	});
	return {
		listeners,
		send: (method, params = {}, sessionId = undefined) => new Promise((res, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, TIMEOUT_MS);
			pending.set(id, {
				resolve: (v) => { clearTimeout(timer); res(v); },
				reject: (e) => { clearTimeout(timer); reject(e); }
			});
			child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
		})
	};
}

/** Attach to a target and collect its uncaught errors and error logs. */
async function attach(cdp, targetId) {
	const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
	const errors = [];
	const contexts = [];
	cdp.listeners.add((msg) => {
		if (msg.sessionId !== sessionId) return;
		if (msg.method === 'Runtime.exceptionThrown') {
			const d = msg.params.exceptionDetails;
			errors.push(d.exception?.description || d.text);
		} else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
			errors.push(`${msg.params.entry.text} ${msg.params.entry.url || ''}`);
		} else if (msg.method === 'Runtime.executionContextCreated') {
			contexts.push(msg.params.context);
		} else if (msg.method === 'Fetch.requestPaused') {
			const { status, type, body, cookie } = answer(msg.params.request.method, msg.params.request.url);
			cdp.send('Fetch.fulfillRequest', {
				requestId: msg.params.requestId,
				responseCode: status,
				responseHeaders: [{ name: 'content-type', value: type }, ...(cookie ? [{ name: 'set-cookie', value: cookie }] : [])],
				body: Buffer.from(body).toString('base64')
			}, sessionId).catch((err) => errors.push(err.message));
		}
	});
	const send = (method, params) => cdp.send(method, params, sessionId);
	await Promise.all([send('Runtime.enable'), send('Log.enable')]);
	const evaluate = async (expression, contextId) =>
		(await send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true })).result.value;
	return { send, evaluate, errors, contexts };
}

async function openPage(cdp, url, prepare = async () => {}) {
	const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
	const page = await attach(cdp, targetId);
	await prepare(page);
	await page.send('Page.navigate', { url });
	const loaded = await until(() => page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`));
	check(loaded, `${new URL(url).pathname} loads`);
	return page;
}

/** A real mouse click on the middle of an element: it must be visible and on top. */
async function click(page, selector) {
	const point = await page.evaluate(`(() => {
		const el = document.querySelector(${JSON.stringify(selector)});
		el.scrollIntoView({ block: 'center', behavior: 'instant' });
		const r = el.getBoundingClientRect();
		const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
		return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
	})()`);
	check(point, `${selector} is visible and clickable`);
	if (!point) return;
	for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
}

function checkErrors(target, label) {
	check(target.errors.length === 0, `${label}: no errors${target.errors.length ? `: ${target.errors.join(' | ')}` : ''}`);
}

mkdirSync(unpacked);
const unzip = spawnSync('python3', ['-I', '-m', 'zipfile', '-e', zip, unpacked], { encoding: 'utf8' });
if (unzip.status !== 0) {
	rmSync(work, { recursive: true, force: true });
	console.error(`Cannot unpack ${zip}: ${unzip.error?.message || unzip.stderr}`);
	process.exit(1);
}

const binary = process.env.CHROME_BIN || 'google-chrome';
const major = Number(spawnSync(binary, ['--version'], { encoding: 'utf8' }).stdout?.match(/ (\d+)\./)?.[1]);
// Older versions have no Extensions.loadUnpacked, newer ones no
// --load-extension; full headless mode was called "chrome" before 109.
const viaFlag = major < 130;
/** Chrome's id for an unpacked extension: its path, hashed, as a-p digits. */
const idFromPath = (path) => createHash('sha256').update(path).digest('hex').slice(0, 32)
	.replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));

const chrome = spawn(binary, [
	`--headless=${major < 109 ? 'chrome' : 'new'}`, ...(viaFlag ? [`--load-extension=${unpacked}`] : []), '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
	'--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
	'--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
	`--user-data-dir=${join(work, 'profile')}`, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const exited = new Promise((r) => { chrome.once('exit', r); chrome.once('error', r); });

try {
	const cdp = connect(chrome);
	console.log(`${(await cdp.send('Browser.getVersion')).product}, ${zip}`);
	const { id } = viaFlag ? { id: idFromPath(unpacked) } : await cdp.send('Extensions.loadUnpacked', { path: unpacked });
	const base = `chrome-extension://${id}`;

	const popup = await openPage(cdp, `${base}/src/popup/popup.html`);
	check(await until(() => popup.evaluate(`document.getElementById('version').textContent.includes(${JSON.stringify(version)})`)),
		`popup ran and shows version ${version}`);
	check(await popup.evaluate('!document.querySelector(\'[id*="sponsored"], [data-setting="showSponsored"]\')'),
		'popup renders no sponsored module');
	await popup.send('Page.bringToFront'); // a hidden tab draws no frames
	await popup.evaluate(`void chrome.storage.local.set({ ccSnapshot: { state: 'ok', source: 'usage', orgId: 'smoke', updatedAt: Date.now(),
		usage: { five_hour: { utilization: 75, resets_at: new Date(Date.now() + 36e5).toISOString(), window_hours: 5 }, seven_day: null } } })`);
	check(await until(() => popup.evaluate(`document.getElementById('session-pct').textContent === '25% left'
		&& Math.abs(document.getElementById('session-fill').offsetWidth / document.getElementById('session-bar').clientWidth - 0.25) < 0.02`)),
	'popup draws the session bar at 25% of its width');
	await click(popup, '#settings-details > summary');
	await click(popup, '[data-setting="showTokens"]');
	check(await until(() => popup.evaluate(`chrome.storage.local.get('ccSettings').then((s) => s.ccSettings?.showTokens === false)`)),
		'clicking a setting saves it');
	check(await popup.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), 'popup does not scroll sideways');
	const welcome = await openPage(cdp, `${base}/src/welcome/welcome.html`);
	check(await welcome.evaluate('[...document.images].every((img) => img.naturalWidth > 0)'), 'welcome images load');

	// The open extension page wakes the worker if it had gone idle.
	await popup.evaluate('void chrome.storage.local.set({ ccSmoke: 1 })');
	const target = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
		.find((t) => t.type === 'service_worker' && t.url === `${base}/src/background.js`));
	check(target, 'service worker registered');
	if (target) {
		const worker = await attach(cdp, target.targetId);
		check(await worker.evaluate('typeof ClaudeCounter.shared.mergeStorageWrite === "function"'), 'service worker loaded shared modules');
		checkErrors(worker, 'service worker');
	}

	// Token counts were switched off above; the chat page needs them.
	await popup.evaluate('void chrome.storage.local.set({ ccSettings: { showTokens: true } })');
	const site = await openPage(cdp, `https://claude.ai${CHAT_PATH}`, (page) => page.send('Fetch.enable', { patterns: [{ urlPattern: '*://claude.ai/*' }] }));
	const isolated = await until(() => site.contexts.find((c) => c.origin === base));
	check(isolated, 'content scripts injected');
	if (isolated) {
		check(await until(() => site.evaluate('!!(ClaudeCounter.shared && ClaudeCounter.tokens && ClaudeCounter.ui)', isolated.id)),
			'content modules loaded');
	}
	await site.send('Page.bringToFront');
	await useChatPage({
		until, check, inPage: (expression) => site.evaluate(expression), click: (selector) => click(site, selector),
		type: async (selector, text) => { await click(site, selector); await site.send('Input.insertText', { text }); }
	});
	if (isolated) {
		check(await until(() => site.evaluate('ClaudeCounter.tokenizer.isLoaded()', isolated.id)), 'the real tokenizer loads on demand');
	}

	checkErrors(popup, 'popup');
	checkErrors(welcome, 'welcome');
	checkErrors(site, 'claude.ai content scripts');
} catch (err) {
	problems.push(err.message);
} finally {
	chrome.kill('SIGKILL');
	await exited;
	rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (problems.length) { console.error(`SMOKE TEST FAILED: ${problems.join('; ')}`); process.exit(1); }
console.log('Smoke test passed.');
