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
	importScripts('shared/core.js', 'shared/usage.js', 'shared/i18n.js', 'shared/i18n-extension.js', 'shared/analytics.js', 'shared/advanced.js', 'shared/reliability.js', 'shared/storage.js', 'shared/transfer.js', 'shared/events.js');
}

const shared = globalThis.ClaudeCounter.shared;
const ext = globalThis.browser || globalThis.chrome;
if (!shared?.mergeStorageWrite) throw new Error('Claude Counter: shared modules failed to load');

const swallow = (label) => (err) => console.warn(`Claude Counter ${label}`, err);

/** Wrap an async job so overlapping triggers run one after another.
 * Each run re-reads storage, so it sees what the previous one wrote. */
function serialized(job) {
	let chain = Promise.resolve();
	return (...args) => {
		const result = chain.then(() => job(...args));
		chain = result.catch(() => {}); // a failed run never blocks the next
		return result;
	};
}

/**
 * Single-writer storage store. Content tabs (claude.ai origin) and
 * popup/background (extension origin) cannot serialize with each
 * other via Web Locks (origin-scoped), so all merge writes funnel
 * here via runtime messages and run on one promise chain. The
 * message wakes the service worker; senders fall back to a direct
 * merged write only if this handler is unreachable.
 */
const onStoreChain = serialized((job) => job());

/** Queued at every worker start, so it runs before any write. */
function migrateStore() {
	return onStoreChain(async () => {
		const head = await ext.storage.local.get(['ccSchemaVersion', 'ccHistoryClearedAt']);
		// The whole store is only read when a step may need it.
		const patch = shared.migrateStored(head.ccSchemaVersion >= shared.SCHEMA_VERSION
			? head : await ext.storage.local.get([...shared.STORAGE_KEYS]));
		if (Object.keys(patch).length) await shared.setWithQuotaRecovery(ext.storage.local, patch);
	});
}

/** History is trimmed to its age limit as points are added. This
 * covers a store that gets no more points (recording off), and drops
 * the record of an account not used for that long. At most daily: it reads the bulk keys. */
function pruneStore() {
	return onStoreChain(async () => {
		const now = Date.now();
		const { ccPrunedAt } = await ext.storage.local.get(['ccPrunedAt']);
		if (ccPrunedAt <= now && now - ccPrunedAt < 86400000) return;
		const stored = await ext.storage.local.get(['ccHistory', 'ccProfiles', 'ccForecastLog', 'ccContext']);
		if (!stored.ccHistory && !stored.ccProfiles && !stored.ccForecastLog && !stored.ccContext) return;
		const cutoff = now - shared.HISTORY_MAX_AGE_MS;
		await ext.storage.local.set({ ...shared.expiredHistoryPatch(stored, cutoff), ccPrunedAt: now });
	});
}

function storeWrite(write, opts = {}) {
	return onStoreChain(() => shared.applyStorageWrite(ext.storage.local, write, opts));
}

function trustedSender(sender) {
	if (sender?.id !== ext.runtime.id) return false;
	// Popup/welcome/background have our own extension URL; the content
	// script reports the claude.ai page. Anything else is refused,
	// a sender that names neither a URL nor an origin included.
	if (isExtensionPage(sender)) return true;
	return sender.url ? String(sender.url).startsWith('https://claude.ai/')
		: sender.origin === 'https://claude.ai';
}

/** True only for this extension's own pages (popup, welcome). */
function isExtensionPage(sender) {
	return sender?.id === ext.runtime.id
		&& String(sender.url || '').startsWith(ext.runtime.getURL(''));
}

let lastBadge = '';
// Serialized: interleaved setBadgeText/setTitle from two refreshes
// could leave the older reading on screen.
const queueBadgeRefresh = serialized(refreshBadgeNow);
const refreshBadge = () => queueBadgeRefresh().catch(swallow('badge'));
const localeFor = (settings) => shared.resolveLocale(globalThis.navigator?.language, settings.language);

async function refreshBadgeNow() {
	const stored = await ext.storage.local.get(['ccSnapshot', 'ccSettings']);
	const usage = stored.ccSnapshot?.usage || null;
	const text = shared.badgeText(usage, stored.ccSettings);
	const binding = shared.bindingUsage(usage);
	// Stale readings grey out instead of looking live.
	const stale = shared.snapshotStaleInfo ? shared.snapshotStaleInfo(stored.ccSnapshot)?.stale : false;
	const locale = localeFor(shared.normalizeSettings(stored.ccSettings));
	const title = binding ? `Claude Counter — ${[
		`${limitName(binding.key, usage, locale)}: ${shared.tf('pctLeft', locale, { n: Math.round(100 - binding.pct) })}`,
		shared.t('runsOutFirst', locale),
		stale ? shared.tf('oldNumbers', locale, { age: shared.formatAge(stored.ccSnapshot.updatedAt, Date.now(), locale) }) : ''
	].filter(Boolean).join(' · ')}` : 'Claude Counter';
	const sig = `${text}|${title}|${stale ? 'stale' : 'fresh'}`;
	if (sig === lastBadge) return;
	await ext.action.setBadgeText({ text });
	if (text) {
		await ext.action.setBadgeBackgroundColor({ color: stale ? '#6b7280' : shared.badgeColor(usage) });
	}
	await ext.action.setTitle({ title });
	lastBadge = sig; // only after writes succeed, so failures retry
}


/** What people call a limit: never the raw key ("seven_day_opus"). */
function limitName(key, usage, locale) {
	if (key === 'five_hour') return shared.t('sessionShort', locale);
	if (key === 'seven_day') return shared.t('weeklyShort', locale);
	const bucket = (Array.isArray(usage?.buckets) ? usage.buckets : []).find((b) => b?.key === key);
	return bucket?.label || shared.t('limitGeneric', locale);
}

/** The same name as it reads inside a sentence: "weekly", not "Weekly". */
function limitInSentence(key, usage, locale) {
	if (key === 'five_hour') return shared.t('windowSession', locale);
	if (key === 'seven_day') return shared.t('windowWeekly', locale);
	return limitName(key, usage, locale);
}

/** One failed notification must not swallow the ones after it. */
async function notify(id, options) {
	try { await ext.notifications.create(id, options); } catch (err) { swallow('notification')(err); }
}

async function maybeAlert(prevSnapshot, nextSnapshot) {
	if (!nextSnapshot?.usage) return;
	// Org switch: prev is another account's reading; crossings/resets
	// computed across accounts are false alerts.
	if (prevSnapshot?.orgId && nextSnapshot.orgId && prevSnapshot.orgId !== nextSnapshot.orgId) return;
	const stored = await ext.storage.local.get(['ccSettings']);
	const settings = shared.normalizeSettings(stored.ccSettings);
	const locale = localeFor(settings);
	const bucketOf = (key) => nextSnapshot.usage.buckets?.find?.((b) => b?.key === key);
	const windowName = (key) => limitInSentence(key, nextSnapshot.usage, locale);
	// Each notification kind gates on its own toggle: reset alerts
	// must work for someone who never turned threshold alerts on.
	if (!settings.alerts && !settings.resetAlerts) return;
	// notifications is an optional permission, requested from the popup.
	if (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] }))) return;

	for (const { key, threshold, pct } of settings.alerts
		? shared.crossedThresholds(prevSnapshot?.usage, nextSnapshot.usage, settings.alertThresholds) : []) {
		await notify(`cc-${key}-${threshold}`, {
			type: 'basic',
			iconUrl: ext.runtime.getURL('icons/icon128.png'),
			title: shared.tf('notifyTitle', locale, { window: windowName(key), pct: Math.round(pct) }),
			message: shared.tf('notifyBody', locale, { threshold, window: windowName(key) })
		});
	}
	if (settings.resetAlerts && shared.detectResets) {
		for (const { key } of shared.detectResets(prevSnapshot?.usage, nextSnapshot.usage)) {
			await notify(`cc-reset-${key}-${(nextSnapshot.usage[key] || bucketOf(key))?.resets_at || 'x'}`, {
				type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
				title: shared.tf('resetNotifyTitle', locale, { window: windowName(key) }),
				message: shared.t('resetNotifyBody', locale)
			});
		}
	}
}

const maybeWeeklyDigest = serialized(maybeWeeklyDigestNow);
async function maybeWeeklyDigestNow() {
	if (!shared.shouldSendWeeklyDigest || !shared.weeklyDigest) return;
	const gate = await ext.storage.local.get(['ccSettings', 'ccDigestLastWeek']);
	const settings = shared.normalizeSettings(gate.ccSettings);
	if (!shared.shouldSendWeeklyDigest(gate.ccDigestLastWeek, Date.now(), settings)) return;
	const stored = await ext.storage.local.get(['ccHistory']);
	if (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] }))) return;
	const digest = shared.weeklyDigest(stored.ccHistory || []);
	const locale = localeFor(settings);
	await ext.notifications.create(`cc-digest-${digest.weekKey}`, {
		type: 'basic', iconUrl: ext.runtime.getURL('icons/icon128.png'),
		title: shared.t('digestTitle', locale),
		message: shared.tf('digestBody', locale, {
			points: digest.totalPoints.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
		})
	});
	await storeWrite({ ccDigestLastWeek: digest.weekKey });
}

/**
 * Queue-at-reset reminder: local notification only, never auto-sends
 * a message. Triggered by the content script (which sees the reset
 * pass, even from a hidden tab) or re-checked here on snapshot and
 * settings changes and every worker start. No alarms permission is
 * requested, so without an open claude.ai tab it can arrive late;
 * the popup and README say so. One-shot: firing turns it off.
 */
async function maybeQueueResetNotifyNow() {
	const stored = await ext.storage.local.get(['ccSettings', 'ccSnapshot', 'ccQueueReminder']);
	const settings = shared.normalizeSettings(stored.ccSettings);
	if (!shared.queueReminderState) return;
	if (!settings.queueReminder) {
		// Clear armed state on disable so re-enabling later doesn't
		// fire for a long-past reset.
		if (stored.ccQueueReminder) await storeWrite({ ccQueueReminder: null });
		return;
	}
	const result = shared.queueReminderState(stored.ccSnapshot?.usage || null, settings, stored.ccQueueReminder || null,
		Date.now(), stored.ccSnapshot?.orgId || null);
	if (result.shouldNotify
		&& (!ext.notifications || !(await ext.permissions.contains({ permissions: ['notifications'] })))) {
		return; // don't consume the reminder without permission
	}
	if (!result.shouldNotify) {
		if (JSON.stringify(result.armed) !== JSON.stringify(stored.ccQueueReminder || null)) {
			await storeWrite({ ccQueueReminder: result.armed });
		}
		return;
	}
	const locale = localeFor(settings);
	const { window: which } = result.armed;
	const name = which === 'session' ? shared.t('windowSession', locale)
		: which === 'weekly' ? shared.t('windowWeekly', locale) : which;
	// Notify first (idempotent ID), then persist consumed state: a
	// failed create must not eat the reminder.
	await ext.notifications.create(`cc-queue-reset-${result.armed?.notifiedForMs || 'x'}`, {
		type: 'basic',
		iconUrl: ext.runtime.getURL('icons/icon128.png'),
		title: name ? shared.tf('resetNotifyTitle', locale, { window: name }) : shared.t('queueTitle', locale),
		message: shared.t('queueBody', locale)
	});
	await finishReminder();
}

/** The promised one reminder is done. Settings are re-read on the
 * store chain, so a change made meanwhile in the popup survives. */
function finishReminder() {
	return onStoreChain(async () => {
		const { ccSettings } = await ext.storage.local.get(['ccSettings']);
		// A full store must not leave it armed: it would fire again.
		await shared.setWithQuotaRecovery(ext.storage.local,
			{ ccSettings: { ...ccSettings, queueReminder: false }, ccQueueReminder: null });
	});
}
// Serialized: the snapshot change and the content script's message
// arrive together at a reset; only the first may consume the reminder.
const maybeQueueResetNotify = serialized(maybeQueueResetNotifyNow);

/** Runtime message contract: one handler per type. A handler that
 * returns a promise answers the sender with its result. */
const MESSAGE_HANDLERS = {
	'cc:storage-write': async (message, sender) => {
		const request = shared.validateStorageWrite(message);
		if (!request.ok) return request;
		const opts = {
			...request.opts,
			fromPage: !isExtensionPage(sender),
			userImport: message.userImport === true && isExtensionPage(sender)
		};
		return { ok: true, merged: await storeWrite(request.write, opts) };
	},
	// Only a trigger: the reminder decision is re-made from storage.
	'cc:queue-reset': () => { maybeQueueResetNotify().catch(swallow('queue')); }
};
ext.runtime.onMessage?.addListener((message, sender, sendResponse) => {
	const type = message?.type;
	if (typeof type !== 'string' || !Object.hasOwn(MESSAGE_HANDLERS, type) || !trustedSender(sender)) return undefined;
	const reply = MESSAGE_HANDLERS[type](message, sender);
	if (!reply) return undefined;
	reply.catch((err) => ({ ok: false, error: String(err?.message || err) })).then(sendResponse);
	return true; // async response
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
	}
	// Settings too: arming must not wait for the next reading.
	if (changes.ccSnapshot || changes.ccSettings) maybeQueueResetNotify().catch(swallow('queue'));
});

// Readings age without any storage change. With no alarms permission,
// switching tabs is the wake-up that lets an old badge turn grey. The
// event needs no permission; which tab it was is never looked at.
ext.tabs?.onActivated?.addListener(() => { refreshBadge(); });

// Every worker start (install, update, wake) passes through here.
migrateStore().catch(swallow('migration'));
pruneStore().catch(swallow('prune'));

ext.runtime.onInstalled.addListener((details) => {
	refreshBadge();
	if (details?.reason === 'install') {
		ext.tabs?.create({ url: ext.runtime.getURL('src/welcome/welcome.html') }).catch?.(() => {});
	}
});
ext.runtime.onStartup?.addListener(() => { refreshBadge(); maybeWeeklyDigest().catch(swallow('digest')); maybeQueueResetNotify().catch(swallow('queue')); });
refreshBadge();
maybeQueueResetNotify().catch(swallow('queue'));
maybeWeeklyDigest().catch(swallow('digest'));
