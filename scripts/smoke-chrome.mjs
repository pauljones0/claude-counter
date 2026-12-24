#!/usr/bin/env node
// smoke-chrome.mjs — load the built Chrome package in a real, headless
// Chrome and check that every part starts without an error: service
// worker, popup, welcome page, content scripts and the page bridge.
//
// claude.ai is never contacted: DNS is blocked and the one page opened
// there is an empty document served from here. No screenshots are taken.
//
// Usage: bash build.sh chrome && node scripts/smoke-chrome.mjs [package.zip]
//   CHROME_BIN   Chrome binary (default google-chrome)
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
		await new Promise((r) => setTimeout(r, 50));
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
			const isPage = msg.params.request.url === 'https://claude.ai/new';
			cdp.send('Fetch.fulfillRequest', {
				requestId: msg.params.requestId,
				responseCode: isPage ? 200 : 204,
				responseHeaders: [{ name: 'content-type', value: 'text/html' }],
				body: isPage ? Buffer.from('<!doctype html><title>stub</title><main></main>').toString('base64') : ''
			}, sessionId).catch((err) => errors.push(err.message));
		}
	});
	const send = (method, params) => cdp.send(method, params, sessionId);
	await Promise.all([send('Runtime.enable'), send('Log.enable')]);
	const evaluate = async (expression, contextId) =>
		(await send('Runtime.evaluate', { expression, contextId, returnByValue: true })).result.value;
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

const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
	'--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
	'--disable-background-networking', '--disable-component-update', '--host-resolver-rules=MAP * ~NOTFOUND',
	'--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
	`--user-data-dir=${join(work, 'profile')}`, 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const exited = new Promise((r) => { chrome.once('exit', r); chrome.once('error', r); });

try {
	const cdp = connect(chrome);
	console.log(`${(await cdp.send('Browser.getVersion')).product}, ${zip}`);
	const { id } = await cdp.send('Extensions.loadUnpacked', { path: unpacked });
	const base = `chrome-extension://${id}`;

	const popup = await openPage(cdp, `${base}/src/popup/popup.html`);
	check(await until(() => popup.evaluate(`document.getElementById('version').textContent.includes(${JSON.stringify(version)})`)),
		`popup ran and shows version ${version}`);
	check(await popup.evaluate('!document.querySelector(\'[id*="sponsored"], [data-setting="showSponsored"]\')'),
		'popup renders no sponsored module');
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

	const site = await openPage(cdp, 'https://claude.ai/new', (page) => page.send('Fetch.enable', { patterns: [{ urlPattern: '*://claude.ai/*' }] }));
	const isolated = await until(() => site.contexts.find((c) => c.origin === base));
	check(isolated, 'content scripts injected');
	if (isolated) {
		check(await until(() => site.evaluate('!!(ClaudeCounter.shared && ClaudeCounter.tokens && ClaudeCounter.ui)', isolated.id)),
			'content modules loaded');
	}
	check(await until(() => site.evaluate('window.__claudeCounterBridgeV1 === true')), 'page bridge installed');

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
