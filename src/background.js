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
	importScripts('shared/core.js', 'shared/usage.js', 'shared/i18n.js', 'shared/analytics.js', 'shared/advanced.js', 'shared/reliability.js', 'shared/storage.js', 'shared/events.js');
}

const shared = globalThis.ClaudeCounter.shared;
const ext = globalThis.browser || globalThis.chrome;
if (!shared?.mergeStorageWrite) throw new Error('Claude Counter: shared modules failed to load');

/**
 * Single-writer storage store. Content tabs (claude.ai origin) and
 * popup/background (extension origin) cannot serialize with each
 * other via Web Locks (origin-scoped), so all merge writes funnel
 * here via runtime messages and run on one promise chain. The
 * message wakes the service worker; senders fall back to a direct
 * merged write only if this handler is unreachable.
 */
let storeChain = Promise.resolve();
function storeWrite(write, { replace = false, orgId = null, allowSponsoredReset = false } = {}) {
	const run = async () => {
		const keys = [...new Set([...Object.keys(write), 'ccHistoryClearedAt'])];
		const stored = await ext.storage.local.get(keys);
		const merged = shared.mergeStorageWrite(stored, write, { orgId, replace, allowSponsoredReset });
		if (Object.keys(merged).length) await ext.storage.local.set(merged);
		return merged;
	};
	storeChain = storeChain.then(run, run);
	return storeChain;
}
function lockedWrite(values) {
	return storeWrite(values);
}
const swallow = (label) => (err) => console.warn(`Claude Counter ${label}`, err);

function trustedSender(sender) {
	if (sender?.id !== ext.runtime.id) return false;
	// Popup/welcome/background have our own extension URL; the content
	// script reports the claude.ai page. Anything else is refused.
	if (!sender.url && !sender.origin) return true; // some Firefox paths omit both
	if (isExtensionPage(sender)) return true;
	return sender.url ? String(sender.url).startsWith('https://claude.ai/')
		: sender.origin === 'https://claude.ai';
}

/** True only for this extension's own pages (popup, welcome). */
function isExtensionPage(sender) {
	return sender?.id === ext.runtime.id
		&& String(sender.url || '').startsWith(ext.runtime.getURL(''));
}

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

ext.runtime.onMessage?.addListener((message, sender, sendResponse) => {
	if (message?.type !== 'cc:storage-write' || !trustedSender(sender)) return undefined;
	const write = message.write;
	if (!write || typeof write !== 'object' || Array.isArray(write)) return undefined;
	const keys = Object.keys(write);
	if (!keys.length || keys.some((k) => !shared.STORAGE_KEYS.includes(k))) return undefined;
	// Per-key shape validation: the store is an authority, not a
	// pass-through for arbitrary shapes that poison later merges.
	const ARRAY_KEYS = ['ccHistory', 'ccForecastLog'];
	const OBJECT_KEYS = ['ccSettings', 'ccSnapshot', 'ccProfiles', 'ccContext', 'ccDraft', 'ccQueueReminder'];
	const NUMBER_KEYS = ['ccSchemaVersion', 'ccHistoryClearedAt', 'ccRefreshRequest'];
	for (const k of keys) {
		const v = write[k];
		if (v === null) continue;
		if (ARRAY_KEYS.includes(k) && !Array.isArray(v)) return undefined;
		if (OBJECT_KEYS.includes(k) && (typeof v !== 'object' || Array.isArray(v))) return undefined;
		if (k === 'ccHistory' && v.length > 5000) return undefined;
		if (k === 'ccForecastLog' && v.length > 1000) return undefined;
		if (NUMBER_KEYS.includes(k) && !Number.isFinite(v)) return undefined;
		if (k === 'ccDigestLastWeek' && (typeof v !== 'string' || v.length > 40)) return undefined;
	}
	try {
		if (JSON.stringify(write).length > 2097152) return undefined;
	} catch { return undefined; }
	storeWrite(write, {
		replace: message.replace === true,
		orgId: typeof message.orgId === 'string' && ORG_ID_RE.test(message.orgId) ? message.orgId : null,
		// Only the popup's own button may undo a sponsored-line
		// dismissal; a claude.ai tab never can.
		allowSponsoredReset: message.allowSponsoredReset === true && isExtensionPage(sender)
	})
		.then((merged) => sendResponse({ ok: true, merged }))
		.catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
	return true; // async response
});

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
		? `Claude Counter — ${binding.label || binding.key} ${Math.round(100 - binding.pct)}% left, runs out first${stale ? ` (old numbers, updated ${shared.formatAge(stored.ccSnapshot.updatedAt)})` : ''}`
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
	const locale = shared.resolveLocale
		? shared.resolveLocale(globalThis.navigator?.language, settings.language) : 'en';
	const windowName = (key) => key === 'seven_day' ? shared.t('weeklyShort', locale)
		: key === 'five_hour' ? shared.t('sessionShort', locale) : key;
	// Each notification kind gates on its own toggle: reset alerts
	// must work for someone who never turned threshold alerts on.
	if (!settings.alerts && !settings.resetAlerts) return;
	// notifications is an optional permission, requested from the popup.
	if (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] }))) return;

	for (const { key, threshold, pct } of settings.alerts
		? shared.crossedThresholds(prevSnapshot?.usage, nextSnapshot.usage, settings.alertThresholds) : []) {
		await ext.notifications.create(`cc-${key}-${threshold}`, {
			type: 'basic',
			iconUrl: ext.runtime.getURL('icons/icon128.png'),
			title: shared.tf('notifyTitle', locale, { window: windowName(key), pct: Math.round(pct) }),
			message: shared.tf('notifyBody', locale, { threshold, window: windowName(key) })
		});
	}
	if (settings.resetAlerts && shared.detectResets) {
		for (const { key } of shared.detectResets(prevSnapshot?.usage, nextSnapshot.usage)) {
			await ext.notifications.create(`cc-reset-${key}-${nextSnapshot.usage?.[key]?.resets_at || 'x'}`, {
				type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
				title: shared.tf('resetNotifyTitle', locale, { window: windowName(key) }),
				message: shared.t('resetNotifyBody', locale)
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
	await lockedWrite({ ccDigestLastWeek: digest.weekKey });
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
		if (stored.ccQueueReminder) await lockedWrite({ ccQueueReminder: null });
		return;
	}
	const result = shared.queueReminderState(stored.ccSnapshot?.usage || null, settings, stored.ccQueueReminder || null);
	if (result.shouldNotify
		&& (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] })))) {
		return; // don't consume the reminder without permission
	}
	if (!result.shouldNotify) {
		if (JSON.stringify(result.armed) !== JSON.stringify(stored.ccQueueReminder || null)) {
			await lockedWrite({ ccQueueReminder: result.armed });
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
	await lockedWrite({ ccQueueReminder: result.armed });
}
ext.runtime.onMessage?.addListener((message, sender) => {
	// Only our own content script (same extension id) may trigger this.
	if (message?.type === 'cc:queue-reset' && trustedSender(sender)) {
		maybeQueueResetNotify().catch(swallow('queue'));
	}
});

// Clicking any of our notifications lands on claude.ai, where the
// numbers live. tabs.create needs no extra permission.
ext.notifications?.onClicked?.addListener((notificationId) => {
	ext.notifications.clear?.(notificationId);
	ext.tabs?.create({ url: 'https://claude.ai' })?.catch?.(() => {});
});

ext.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	if (changes.ccSnapshot || changes.ccSettings) refreshBadge();
	if (changes.ccSnapshot) {
		maybeAlert(changes.ccSnapshot.oldValue, changes.ccSnapshot.newValue).catch(swallow('alert'));
		maybeQueueResetNotify().catch(swallow('queue'));
	}
});

ext.runtime.onInstalled.addListener((details) => {
	refreshBadge();
	if (details?.reason === 'install') {
		ext.tabs?.create({ url: ext.runtime.getURL('src/welcome/welcome.html') }).catch?.(() => {});
	}
});
ext.runtime.onStartup?.addListener(() => { refreshBadge(); maybeWeeklyDigest().catch(swallow('digest')); maybeQueueResetNotify().catch(swallow('queue')); });
refreshBadge();
maybeWeeklyDigest().catch(swallow('digest'));
