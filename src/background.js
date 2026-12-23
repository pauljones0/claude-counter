/**
 * @file background.js — Toolbar badge + optional usage alerts.
 *
 * Chrome: MV3 service worker (importScripts below).
 * Firefox: event page, shared/usage.js is listed before this file in
 * manifest_firefox.json, so importScripts is skipped there.
 *
 * Reads only the snapshot/settings the content script and popup write to
 * storage.local. No network requests.
 */
'use strict';

if (typeof importScripts === 'function' && !globalThis.ClaudeCounter?.shared) {
	importScripts('shared/usage.js', 'shared/analytics.js');
}

const shared = globalThis.ClaudeCounter.shared;
const ext = globalThis.browser || globalThis.chrome;

async function refreshBadge() {
	const stored = await ext.storage.local.get(['ccSnapshot', 'ccSettings']);
	const usage = stored.ccSnapshot?.usage || null;
	const text = shared.badgeText(usage, stored.ccSettings);
	await ext.action.setBadgeText({ text });
	if (text) {
		await ext.action.setBadgeBackgroundColor({ color: shared.badgeColor(usage) });
	}
	const binding = shared.bindingUsage(usage);
	await ext.action.setTitle({
		title: binding
			? `Claude Counter — ${binding.label || binding.key} ${Math.round(binding.pct)}%`
			: 'Claude Counter'
	});
}

async function maybeAlert(prevSnapshot, nextSnapshot) {
	if (!nextSnapshot?.usage) return;
	const stored = await ext.storage.local.get(['ccSettings']);
	const settings = shared.normalizeSettings(stored.ccSettings);
	if (!settings.alerts) return;
	// notifications is an optional permission, requested from the popup.
	if (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] }))) return;

	for (const { key, threshold, pct } of shared.crossedThresholds(prevSnapshot?.usage, nextSnapshot.usage, settings.alertThresholds)) {
		await ext.notifications.create(`cc-${key}-${threshold}`, {
			type: 'basic',
			iconUrl: ext.runtime.getURL('icons/icon128.png'),
			title: `Claude ${key} usage at ${Math.round(pct)}%`,
			message: `Crossed ${threshold}% of your ${key} limit.`
		});
	}
	if (settings.resetAlerts && shared.detectResets) {
		for (const { key } of shared.detectResets(prevSnapshot?.usage, nextSnapshot.usage)) {
			await ext.notifications.create(`cc-reset-${key}-${Date.now()}`, {
				type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
				title: `Claude ${key} limit reset`, message: 'Usage window reset detected.'
			});
		}
	}
}

ext.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	if (changes.ccSnapshot || changes.ccSettings) refreshBadge();
	if (changes.ccSnapshot) {
		maybeAlert(changes.ccSnapshot.oldValue, changes.ccSnapshot.newValue);
	}
});

ext.runtime.onInstalled.addListener((details) => {
	refreshBadge();
	if (details?.reason === 'install') {
		ext.tabs?.create({ url: ext.runtime.getURL('src/welcome/welcome.html') }).catch?.(() => {});
	}
});
ext.runtime.onStartup?.addListener(refreshBadge);
refreshBadge();
