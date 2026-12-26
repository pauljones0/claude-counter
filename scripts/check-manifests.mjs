#!/usr/bin/env node
// check-manifests.mjs — fail unless every file a manifest names exists.
// CI runs this; build.sh checks the packages themselves.
//
// Usage: node scripts/check-manifests.mjs
import { readFileSync, statSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const isFile = (path) => statSync(new URL(path, root), { throwIfNoEntry: false })?.isFile() === true;

let failed = false;
for (const name of ['manifest.json', 'manifest_chrome.json', 'manifest_firefox.json']) {
	try {
		const m = JSON.parse(readFileSync(new URL(name, root), 'utf8'));
		const paths = [
			...Object.values(m.icons ?? {}),
			...Object.values(m.action.default_icon ?? {}),
			m.action.default_popup,
			...(m.background?.scripts ?? []),
			...(m.background?.service_worker ? [m.background.service_worker] : []),
			...m.content_scripts.flatMap((cs) => [...(cs.js ?? []), ...(cs.css ?? [])]),
			...(m.web_accessible_resources ?? []).flatMap((war) => war.resources),
			`_locales/${m.default_locale}/messages.json`
		];
		const missing = [...new Set(paths)].filter((path) => !isFile(path));
		if (missing.length) throw new Error(`missing ${missing.join(', ')}`);
		console.log(`${name}: all ${new Set(paths).size} files exist`);
	} catch (err) {
		console.error(`check-manifests: ${name}: ${err.message}`);
		failed = true;
	}
}
if (failed) process.exit(1);
