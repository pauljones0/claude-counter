#!/usr/bin/env node
// smoke-firefox.mjs — install the built Firefox package in a real,
// headless Firefox and check that every part starts without an error:
// background, popup, welcome page, content scripts and the page bridge.
// Then use a stand-in chat page (smoke-site.mjs): bars, tokens, draft, stream.
//
// claude.ai is never contacted: all traffic goes to a proxy in this
// process, which answers for claude.ai itself and refuses every other host.
//
// Usage: bash build.sh firefox && node scripts/smoke-firefox.mjs [package.xpi]
//   FIREFOX_BIN   Firefox binary (default firefox). Needs openssl.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { connect as connectTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_PATH, answer, useChatPage } from './smoke-site.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'manifest_firefox.json'), 'utf8'));
const { version } = manifest;
const ADDON_ID = manifest.browser_specific_settings.gecko.id;
const UUID = '5b0c2f1e-7d3a-4c56-9e8f-0a1b2c3d4e5f'; // fixed, so page URLs are known
const xpi = resolve(process.argv[2] || join(root, `dist/claude-counter-${version}-firefox.xpi`));
const TIMEOUT_MS = 20000;
const problems = [];

if (!existsSync(xpi)) {
	console.error(`${xpi} not found: run bash build.sh firefox first`);
	process.exit(1);
}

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

const listen = (server) => new Promise((res, reject) => {
	server.once('error', reject);
	server.listen(0, '127.0.0.1', () => res(server.address().port));
});

/** A proxy that is the whole internet: a stub claude.ai and nothing else. */
async function startProxy(work) {
	const [key, cert] = [join(work, 'key.pem'), join(work, 'cert.pem')];
	const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
		'-subj', '/CN=claude.ai', '-addext', 'subjectAltName=DNS:claude.ai', '-keyout', key, '-out', cert], { encoding: 'utf8' });
	if (made.status !== 0) throw new Error(`openssl: ${made.error?.message || made.stderr}`);
	const site = createHttps({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
		const { status, type, body, cookie } = answer(req.method, req.url);
		res.writeHead(status, { 'content-type': type, ...(cookie && { 'set-cookie': cookie }) });
		res.end(body);
	});
	const sitePort = await listen(site);
	const proxy = createHttp((req, res) => { res.writeHead(403); res.end(); });
	proxy.on('connect', (req, client) => {
		client.on('error', () => {});
		if (req.url !== 'claude.ai:443') { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
		const upstream = connectTcp(sitePort, '127.0.0.1', () => {
			client.write('HTTP/1.1 200 OK\r\n\r\n');
			upstream.pipe(client).pipe(upstream);
		});
		upstream.on('error', () => client.destroy());
	});
	const port = await listen(proxy);
	return { port, close() { proxy.close(); site.close(); site.closeAllConnections(); } };
}

/** Marionette, Firefox's own remote protocol: "<length>:<json>" over TCP. */
async function connectMarionette(port) {
	const socket = connectTcp(port, '127.0.0.1');
	const pending = new Map();
	let nextId = 1;
	let buffer = Buffer.alloc(0);
	const failAll = (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); };
	socket.on('error', failAll);
	socket.on('close', () => failAll(new Error('Firefox closed the connection')));
	const hello = new Promise((res, reject) => { pending.set(0, { resolve: res, reject }); });
	socket.on('data', (chunk) => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const colon = buffer.indexOf(':');
			const end = colon + 1 + Number(buffer.toString('latin1', 0, Math.max(colon, 0)));
			if (colon < 0 || buffer.length < end) return;
			const msg = JSON.parse(buffer.toString('utf8', colon + 1, end));
			buffer = buffer.subarray(end);
			const [id, error, result] = Array.isArray(msg) ? msg.slice(1) : [0, null, msg];
			const waiter = pending.get(id);
			pending.delete(id);
			if (error) waiter?.reject(new Error(`${error.error}: ${error.message}`));
			else waiter?.resolve(result);
		}
	});
	await hello;
	return {
		close: () => socket.destroy(),
		send: (method, params = {}) => new Promise((res, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, TIMEOUT_MS * 2);
			pending.set(id, {
				resolve: (v) => { clearTimeout(timer); res(v); },
				reject: (e) => { clearTimeout(timer); reject(e); }
			});
			const body = Buffer.from(JSON.stringify([0, id, method, params]));
			socket.write(Buffer.concat([Buffer.from(`${body.length}:`), body]));
		})
	};
}

const work = mkdtempSync(join(tmpdir(), 'cc-smoke-ff-'));
const profile = join(work, 'profile');
mkdirSync(profile);
let proxy, firefox, client, exited;

try {
	proxy = await startProxy(work);
	const prefs = {
		'marionette.port': 0, // any free port, reported in MarionetteActivePort
		'network.proxy.type': 1,
		'network.proxy.http': '127.0.0.1',
		'network.proxy.http_port': proxy.port,
		'network.proxy.ssl': '127.0.0.1',
		'network.proxy.ssl_port': proxy.port,
		'network.proxy.no_proxies_on': '',
		'extensions.webextensions.uuids': JSON.stringify({ [ADDON_ID]: UUID }),
		'browser.shell.checkDefaultBrowser': false,
		'datareporting.policy.dataSubmissionEnabled': false
	};
	writeFileSync(join(profile, 'user.js'),
		Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(''));
	firefox = spawn(process.env.FIREFOX_BIN || 'firefox',
		['--headless', '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', 'about:blank'],
		// The flag allows reading the browser console; newer versions want the variable.
		{ stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
	let gone = null;
	exited = new Promise((r) => {
		firefox.once('exit', (code) => { gone = `Firefox exited (${code})`; r(); });
		firefox.once('error', (err) => { gone = err.message; r(); });
	});
	const portFile = join(profile, 'MarionetteActivePort');
	const port = await until(() => {
		if (gone) throw new Error(gone);
		return existsSync(portFile) && Number(readFileSync(portFile, 'utf8'));
	});
	if (!port) throw new Error('Firefox did not start Marionette');
	client = await connectMarionette(port);
	const { capabilities } = await client.send('WebDriver:NewSession', { acceptInsecureCerts: true });
	console.log(`Firefox ${capabilities.browserVersion}, ${xpi}`);

	/** Run a function body in the browser itself or in the open page. */
	const run = async (context, script) => {
		await client.send('Marionette:SetContext', { value: context });
		return (await client.send('WebDriver:ExecuteScript', { script, args: [], sandbox: null })).value;
	};
	const inPage = (expression) => run('content', `return (${expression});`);
	const open = async (url) => {
		await client.send('Marionette:SetContext', { value: 'content' });
		await client.send('WebDriver:Navigate', { url });
		check(await inPage('location.href') === url, `${new URL(url).pathname} loads`);
	};
	const click = async (selector) => {
		await client.send('Marionette:SetContext', { value: 'content' });
		const { value } = await client.send('WebDriver:FindElement', { using: 'css selector', value: selector });
		// WebDriver refuses to click what is hidden or covered.
		await client.send('WebDriver:ElementClick', { id: Object.values(value)[0] });
	};

	await client.send('Addon:Install', { path: xpi, temporary: true });
	check(await run('chrome', `return WebExtensionPolicy.getByID(${JSON.stringify(ADDON_ID)})?.mozExtensionHostname`) === UUID,
		'package installs');
	const base = `moz-extension://${UUID}`;

	await open(`${base}/src/popup/popup.html`);
	check(await until(() => inPage(`document.getElementById('version').textContent.includes(${JSON.stringify(version)})`)),
		`popup ran and shows version ${version}`);
	check(await inPage('!document.querySelector(\'[id*="sponsored"], [data-setting="showSponsored"]\')'),
		'popup renders no sponsored module');
	await inPage(`void browser.storage.local.set({ ccSnapshot: { state: 'ok', source: 'usage', orgId: 'smoke', updatedAt: Date.now(),
		usage: { five_hour: { utilization: 75, resets_at: new Date(Date.now() + 36e5).toISOString(), window_hours: 5 }, seven_day: null } } })`);
	check(await until(() => inPage(`document.getElementById('session-pct').textContent === '25% left'
		&& Math.abs(document.getElementById('session-fill').offsetWidth / document.getElementById('session-bar').clientWidth - 0.25) < 0.02`)),
	'popup draws the session bar at 25% of its width');
	await click('#settings-details > summary');
	await click('[data-setting="showTokens"]');
	// Settings are saved by the background script, so this proves it runs.
	check(await until(() => inPage('browser.storage.local.get("ccSettings").then((s) => s.ccSettings?.showTokens === false)')),
		'clicking a setting saves it through the background script');
	check(await inPage('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), 'popup does not scroll sideways');

	await open(`${base}/src/welcome/welcome.html`);
	check(await inPage('[...document.images].every((img) => img.naturalWidth > 0)'), 'welcome images load');

	// Token counts were switched off above; the chat page needs them.
	await open(`${base}/src/popup/popup.html`);
	await inPage('void browser.storage.local.set({ ccSettings: { showTokens: true } })');
	await open(`https://claude.ai${CHAT_PATH}`);
	await useChatPage({
		until, check, inPage, click,
		type: async (selector, text) => {
			await client.send('Marionette:SetContext', { value: 'content' });
			const { value } = await client.send('WebDriver:FindElement', { using: 'css selector', value: selector });
			await client.send('WebDriver:ElementSendKeys', { id: Object.values(value)[0], text });
		}
	});

	// The browser console sees every context, content scripts included.
	const errors = await run('chrome', `return Services.console.getMessageArray()
		.filter((m) => m instanceof Ci.nsIScriptError && !(m.flags & Ci.nsIScriptError.warningFlag)
			&& [m.sourceName, m.errorMessage].some((s) => s.includes(${JSON.stringify(UUID)})))
		.map((m) => m.errorMessage + ' (' + m.sourceName + ':' + m.lineNumber + ')')`);
	check(errors.length === 0, `no errors from the extension${errors.length ? `: ${errors.join(' | ')}` : ''}`);
} catch (err) {
	problems.push(err.message);
} finally {
	client?.close();
	firefox?.kill('SIGKILL');
	await exited;
	proxy?.close();
	rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (problems.length) { console.error(`SMOKE TEST FAILED: ${problems.join('; ')}`); process.exit(1); }
console.log('Firefox smoke test passed.');
