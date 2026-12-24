#!/usr/bin/env node
// screenshots.mjs — render popup/welcome/in-page fixtures with headless Chrome.
import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.env.CC_SHOT_DIR || '/opt/cursor/artifacts';
mkdirSync(outDir, { recursive: true });
mkdirSync('/tmp/cc-shots', { recursive: true });

const now = Date.now();
const demo = {
	snapshot: {
		usage: {
			five_hour: { utilization: 73.4, resets_at: new Date(now + 64 * 60000).toISOString(), window_hours: 5 },
			seven_day: { utilization: 41.2, resets_at: new Date(now + 74 * 3600000).toISOString(), window_hours: 168 }
		},
		state: 'ok', updatedAt: now, fetchedAt: now, source: 'usage', orgId: 'demo'
	},
	settings: {},
	history: Array.from({ length: 12 }, (_, i) => ({
		t: now - (12 - i) * 3600000, session: 10 + i * 5, weekly: 8 + i * 2
	})),
	context: null, profiles: null, draft: null, observations: []
};

const popupHtml = readFileSync(join(root, 'src/popup/popup.html'), 'utf8')
	.replace('href="popup.css"', `href="file://${root}/src/popup/popup.css"`)
	.replaceAll('src="../shared/', `src="file://${root}/src/shared/`)
	.replace('src="popup.js"', `src="file://${root}/src/popup/popup.js"`)
	.replace('src="../../icons/icon48.png"', `src="file://${root}/icons/icon48.png"`)
	.replace('<script src=', `<script>window.__CC_DEMO__ = ${JSON.stringify(demo)};</script>\n<script src=`);
writeFileSync('/tmp/cc-shots/popup.html', popupHtml);

const welcomeHtml = readFileSync(join(root, 'src/welcome/welcome.html'), 'utf8')
	.replace('href="welcome.css"', `href="file://${root}/src/welcome/welcome.css"`)
	.replaceAll('src="../../icons/', `src="file://${root}/icons/`)
	.replaceAll('src="../shared/', `src="file://${root}/src/shared/`)
	.replace('src="welcome.js"', `src="file://${root}/src/welcome/welcome.js"`);
writeFileSync('/tmp/cc-shots/welcome.html', welcomeHtml);

const inpage = `<!doctype html><html data-mode="dark"><head><meta charset="utf-8">
<style>
body{margin:0;background:#1e1d1a;color:#f3f0e8;font:14px/1.45 system-ui,sans-serif}
.wrap{max-width:760px;margin:40px auto;padding:0 20px}
.bubble{background:#2a2926;border-radius:16px;padding:14px 16px;margin:12px 0}
.composer{border:1px solid #5a564a;border-radius:18px;padding:14px;margin-top:24px}
.cc-usageRow{display:flex;gap:12px;align-items:center;margin-top:10px;color:#c9c4b6;font-size:12px}
.cc-bar{height:5px;background:#5d594c;border-radius:999px;flex:1}
.cc-bar__fill{height:100%;border-radius:999px;background:#f3f0e8;opacity:.72}
.cc-bar__fill.binding{background:#d97757;opacity:1}
.hdr{font-size:12px;color:#c9c4b6;margin-bottom:18px}
</style></head><body><div class="wrap">
<div class="hdr">~19,600 tokens &nbsp; cached for 3:49</div>
<div class="bubble">I'm taking a screenshot for the extension README, say cheese!</div>
<div class="bubble">Cheese!</div>
<div class="composer">Reply…
<div class="cc-usageRow"><span>Session 27% left · Resets in 1h 04m (2:33 AM)</span><div class="cc-bar"><div class="cc-bar__fill binding" style="width:27%"></div></div>
<span>Weekly 59% left · Resets Sun in 3d (3:29 AM)</span><div class="cc-bar"><div class="cc-bar__fill" style="width:59%"></div></div></div>
</div></div></body></html>`;
writeFileSync('/tmp/cc-shots/inpage.html', inpage);

function chromeShot(htmlPath, pngPath, w, h) {
	const r = spawnSync('/usr/bin/google-chrome-stable', [
		'--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
		'--allow-file-access-from-files', '--user-data-dir=/tmp/cc-chrome-shots',
		`--window-size=${w},${h}`, `--screenshot=${pngPath}`, `file://${htmlPath}`
	], { encoding: 'utf8', timeout: 20000 });
	if (r.status !== 0) {
		console.error(r.stderr || r.stdout);
		throw new Error(`chrome screenshot failed for ${htmlPath}`);
	}
}

chromeShot('/tmp/cc-shots/popup.html', join(outDir, 'popup-default.png'), 340, 620);
chromeShot('/tmp/cc-shots/welcome.html', join(outDir, 'welcome.png'), 720, 1100);
chromeShot('/tmp/cc-shots/inpage.html', join(outDir, 'inpage.png'), 900, 520);

function frame(title, innerPng, dest, w, h) {
	const html = `<!doctype html><html><head><meta charset="utf-8"><style>
	body{margin:0;background:#1a1916;color:#f3f0e8;font:28px/1.2 Georgia,serif}
	.wrap{padding:48px 56px}
	h1{margin:0 0 8px;font-size:42px}
	p{margin:0 0 28px;color:#c9c4b6;font:16px/1.4 system-ui,sans-serif}
	img{display:block;margin:0 auto;max-height:620px;border-radius:16px;box-shadow:0 18px 44px rgba(0,0,0,.35)}
	</style></head><body><div class="wrap"><h1>${title}</h1>
	<p>Claude Counter · demo data · independent tool, not affiliated with Anthropic</p>
	<img src="file://${innerPng}" style="max-width:720px;max-height:560px;object-fit:contain;object-position:top"></div></body></html>`;
	const hp = `/tmp/cc-shots/frame-${title.replace(/\W+/g, '-')}.html`;
	writeFileSync(hp, html);
	chromeShot(hp, dest, w, h);
}

frame('Messages left, then quiet bars', join(outDir, 'popup-default.png'), join(root, 'store/chrome/assets/screenshot-1-1280x800.png'), 1280, 800);
frame('Same numbers on claude.ai', join(outDir, 'inpage.png'), join(root, 'store/chrome/assets/screenshot-2-1280x800.png'), 1280, 800);
frame('Get started in three steps', join(outDir, 'welcome.png'), join(root, 'store/chrome/assets/screenshot-3-1280x800.png'), 1280, 800);

// Settings + privacy frames reuse the popup shot with different titles if needed.
frame('Settings stay local', join(outDir, 'popup-default.png'), join(root, 'store/chrome/assets/screenshot-4-1280x800.png'), 1280, 800);
frame('Local only, no tracking', join(outDir, 'welcome.png'), join(root, 'store/chrome/assets/screenshot-5-1280x800.png'), 1280, 800);
copyFileSync(join(outDir, 'inpage.png'), join(root, 'screenshot.png'));

const promo = (w, h, dest) => {
	const html = `<!doctype html><html><head><meta charset="utf-8"><style>
	body{margin:0;width:${w}px;height:${h}px;background:#1e1d1a;color:#f3f0e8;font-family:system-ui,sans-serif;
	display:flex;align-items:center;justify-content:center;gap:20px;padding:0 28px;box-sizing:border-box}
	img{width:${Math.round(h * 0.38)}px;height:${Math.round(h * 0.38)}px;border-radius:18px;flex:none}
	h1{margin:0;font-size:${w < 500 ? 28 : 64}px;line-height:1.05}
	p{margin:8px 0 0;color:#c9c4b6;font-size:${w < 500 ? 15 : 28}px}
	</style></head><body><img src="file://${root}/icons/icon128.png"><div>
	<h1>Claude Counter</h1><p>See how much Claude you have left.</p></div></body></html>`;
	const hp = `/tmp/cc-shots/promo-${w}x${h}.html`;
	writeFileSync(hp, html);
	chromeShot(hp, dest, w, h);
};
promo(440, 280, join(root, 'store/chrome/assets/promo-small-440x280.png'));
promo(1400, 560, join(root, 'store/chrome/assets/promo-marquee-1400x560.png'));
console.log('wrote screenshots to', outDir);
