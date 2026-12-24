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
	importScripts('shared/usage.js', 'shared/analytics.js', 'shared/advanced.js', 'shared/reliability.js', 'shared/events.js');
}

const shared = globalThis.ClaudeCounter.shared;
const ext = globalThis.browser || globalThis.chrome;

let badgeSeq = 0;
let lastBadge = '';
let badgeChain = Promise.resolve();
function refreshBadge() {
	// Serialize: interleaved awaited setBadgeText/setTitle from two
	// refreshes could leave the older sig on screen.
	badgeChain = badgeChain.then(() => refreshBadgeNow()).catch(() => {});
	return badgeChain;
}
async function refreshBadgeNow() {
	const seq = ++badgeSeq;
	const stored = await ext.storage.local.get(['ccSnapshot', 'ccSettings']);
	if (seq !== badgeSeq) return; // newer refresh in flight wins
	const usage = stored.ccSnapshot?.usage || null;
	const text = shared.badgeText(usage, stored.ccSettings);
	const binding = shared.bindingUsage(usage);
	// Stale readings grey out instead of looking live.
	const stale = shared.snapshotStaleInfo ? shared.snapshotStaleInfo(stored.ccSnapshot)?.stale : false;
	const title = binding
		? `Claude Counter — ${binding.label || binding.key} ${Math.round(100 - binding.pct)}% left (${Math.round(binding.pct)}% used)${stale ? ` (stale, updated ${shared.formatAge(stored.ccSnapshot.updatedAt)})` : ''}`
		: 'Claude Counter';
	const sig = `${text}|${title}|${stale ? 'stale' : 'fresh'}`;
	if (sig === lastBadge) return;
	await ext.action.setBadgeText({ text });
	if (text) {
		await ext.action.setBadgeBackgroundColor({ color: stale ? '#6b7280' : shared.badgeColor(usage) });
	}
	await ext.action.setTitle({ title });
	lastBadge = sig; // only after writes succeed, so failures retry
}

async function maybeAlert(prevSnapshot, nextSnapshot) {
	if (!nextSnapshot?.usage) return;
	// Org switch: prev is another account's reading; crossings/resets
	// computed across accounts are false alerts.
	if (prevSnapshot?.orgId && nextSnapshot.orgId && prevSnapshot.orgId !== nextSnapshot.orgId) return;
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
			await ext.notifications.create(`cc-reset-${key}-${nextSnapshot.usage?.[key]?.resets_at || 'x'}`, {
				type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
				title: `Claude ${key} limit reset`, message: 'Usage window reset detected.'
			});
		}
	}
}

let digestInFlight = false;
async function maybeWeeklyDigest() {
	if (digestInFlight) return;
	digestInFlight = true;
	try { await maybeWeeklyDigestNow(); } finally { digestInFlight = false; }
}
async function maybeWeeklyDigestNow() {
	if (!shared.shouldSendWeeklyDigest || !shared.weeklyDigest) return;
	const gate = await ext.storage.local.get(['ccSettings', 'ccDigestLastWeek']);
	const settings = shared.normalizeSettings(gate.ccSettings);
	if (!shared.shouldSendWeeklyDigest(gate.ccDigestLastWeek, Date.now(), settings)) return;
	const stored = await ext.storage.local.get(['ccHistory', 'ccSnapshot']);
	if (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] }))) return;
	const digest = shared.weeklyDigest(stored.ccHistory || [], stored.ccSnapshot?.usage || null);
	await ext.notifications.create(`cc-digest-${digest.weekKey}`, {
		type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
		title: 'Claude Counter weekly digest',
		message: `${digest.totalPoints.toFixed(1)}pt of weekly quota burned last week (local history). Open the popup for the full digest.`
	});
	await ext.storage.local.set({ ccDigestLastWeek: digest.weekKey });
}

/**
 * Queue-at-reset reminder: local notification only, never auto-sends
 * a message. Triggered by the content script (which sees the reset
 * pass) or re-checked here on snapshot changes/startup. No alarms
 * permission is requested, so delivery is best-effort while the
 * browser/content script is alive — documented in README.
 */
async function maybeQueueResetNotify() {
	const stored = await ext.storage.local.get(['ccSettings', 'ccSnapshot', 'ccQueueReminder']);
	const settings = shared.normalizeSettings(stored.ccSettings);
	if (!shared.queueReminderState) return;
	if (!settings.queueReminder) {
		// Clear armed state on disable so re-enabling later doesn't
		// fire for a long-past reset.
		if (stored.ccQueueReminder) await ext.storage.local.set({ ccQueueReminder: null });
		return;
	}
	const result = shared.queueReminderState(stored.ccSnapshot?.usage || null, settings, stored.ccQueueReminder || null);
	if (result.shouldNotify
		&& (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] })))) {
		return; // don't consume the reminder without permission
	}
	if (!result.shouldNotify) {
		if (JSON.stringify(result.armed) !== JSON.stringify(stored.ccQueueReminder || null)) {
			await ext.storage.local.set({ ccQueueReminder: result.armed });
		}
		return;
	}
	// Notify first (idempotent ID), then persist consumed state: a
	// failed create must not eat the reminder.
	await ext.notifications.create(`cc-queue-reset-${result.armed?.notifiedForMs || 'x'}`, {
		type: 'basic',
		iconUrl: ext.runtime.getURL('icons/icon128.png'),
		title: 'Claude limit reset',
		message: 'Your queued work can go now — Claude Counter never sends it for you.'
	});
	await ext.storage.local.set({ ccQueueReminder: result.armed });
}
ext.runtime.onMessage?.addListener((message, sender) => {
	// Only our own content script (same extension id) may trigger this.
	if (message?.type === 'cc:queue-reset' && sender?.id === ext.runtime.id) {
		maybeQueueResetNotify();
	}
});

ext.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	if (changes.ccSnapshot || changes.ccSettings) refreshBadge();
	if (changes.ccSnapshot) {
		maybeAlert(changes.ccSnapshot.oldValue, changes.ccSnapshot.newValue);
		maybeQueueResetNotify();
	}
});

ext.runtime.onInstalled.addListener((details) => {
	refreshBadge();
	if (details?.reason === 'install') {
		ext.tabs?.create({ url: ext.runtime.getURL('src/welcome/welcome.html') }).catch?.(() => {});
	}
});
ext.runtime.onStartup?.addListener(() => { refreshBadge(); maybeWeeklyDigest(); maybeQueueResetNotify(); });
refreshBadge();
maybeWeeklyDigest();
