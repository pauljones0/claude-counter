/**
 * @file storage.js — Pure storage-schema and multi-writer merge logic.
 *
 * storage.local is written by content tabs, popup, and background.
 * All merge semantics live here (pure, tested) instead of inline in
 * the content orchestrator: history/profiles union, newer-wins for
 * snapshot/context/draft, clear-history tombstone, schema version.
 * Callers serialize with a Web Lock where available; this module
 * decides WHAT the merged write is, never performs it.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	if (!base.mergeHistory || !base.mergeProfiles) {
		// Fail loudly in dev/tests rather than silently degrading:
		// load order is usage -> analytics -> advanced -> reliability
		// -> storage -> events in every manifest/popup/background.
		throw new Error('ClaudeCounter storage.js loaded before advanced.js');
	}

	const SCHEMA_VERSION = 1;
	const STORAGE_KEYS = Object.freeze([
		'ccSchemaVersion', 'ccSettings', 'ccSnapshot', 'ccHistory',
		'ccHistoryClearedAt', 'ccProfiles', 'ccForecastLog', 'ccContext',
		'ccDraft', 'ccQueueReminder', 'ccDigestLastWeek', 'ccRefreshRequest'
	]);

	/** Patch needed to bring stored state to the current schema. */
	function migrateStored(stored) {
		const patch = {};
		if (!stored || typeof stored !== 'object') return { ccSchemaVersion: SCHEMA_VERSION };
		// Never stamp a future schema back down; unknown-newer stores
		// are left alone (consumers normalize defensively).
		if (typeof stored.ccSchemaVersion !== 'number' || stored.ccSchemaVersion < SCHEMA_VERSION) {
			patch.ccSchemaVersion = SCHEMA_VERSION;
		}
		if (stored.ccHistoryClearedAt !== undefined
			&& !(typeof stored.ccHistoryClearedAt === 'number' && Number.isFinite(stored.ccHistoryClearedAt))) {
			patch.ccHistoryClearedAt = null;
		}
		return patch;
	}

	/** Drop history points at/before a clear-history tombstone. */
	function applyClearTombstone(history, clearedAtMs) {
		if (!Array.isArray(history)) return [];
		if (!(typeof clearedAtMs === 'number' && clearedAtMs > 0)) return history;
		return history.filter((pt) => pt && typeof pt.t === 'number' && pt.t > clearedAtMs);
	}

	/**
	 * Merge a proposed write over freshly re-read stored state.
	 * @param {Object} stored - current storage.local values for write keys (+ tombstone)
	 * @param {Object} write - proposed key/value pairs
	 * @param {{orgId?: string|null, replace?: boolean}} [opts]
	 *   replace=true is for org-switch/clear: values win wholesale,
	 *   no union-merge resurrection.
	 * @returns {Object} the object to pass to storage.local.set
	 */
	function mergeStorageWrite(stored, write, { orgId = null, replace = false, allowSponsoredReset = false } = {}) {
		stored = stored && typeof stored === 'object' ? stored : {};
		const merged = { ...write, ccSchemaVersion: SCHEMA_VERSION };
		if (replace) return merged;

		// Tombstone is monotonic but future-clamped: one bad future
		// value must not poison history recording indefinitely.
		const tombCap = Date.now() + 300000;
		const clearedAt = Math.min(tombCap, Math.max(
			typeof stored.ccHistoryClearedAt === 'number' ? stored.ccHistoryClearedAt : 0,
			typeof write.ccHistoryClearedAt === 'number' ? write.ccHistoryClearedAt : 0
		)) || null;
		if (clearedAt) merged.ccHistoryClearedAt = clearedAt;

		if (write.ccHistory) {
			let union = stored.ccHistory
				? base.mergeHistory(stored.ccHistory, write.ccHistory)
				: write.ccHistory;
			union = applyClearTombstone(union, clearedAt);
			if (orgId) union = union.filter((pt) => !pt.accountId || pt.accountId === orgId);
			merged.ccHistory = union;
		}
		if (write.ccProfiles) {
			merged.ccProfiles = stored.ccProfiles
				? base.mergeProfiles(stored.ccProfiles, write.ccProfiles)
				: write.ccProfiles;
			if (clearedAt) {
				merged.ccProfiles = Object.fromEntries(
					Object.entries(merged.ccProfiles || {}).map(([id, profile]) => [id,
						profile && Array.isArray(profile.history)
							? { ...profile, history: applyClearTombstone(profile.history, clearedAt) }
							: profile])
				);
			}
		}
		// Future-dated stored values (corrupt/imported) must not win
		// newer-wins forever: clamp both sides to now + 5min skew.
		const clampTs = (v) => Math.min(v || 0, Date.now() + 300000);
		for (const key of ['ccSnapshot', 'ccContext', 'ccDraft']) {
			if (write[key] && stored[key]
				&& clampTs(stored[key].updatedAt) > clampTs(write[key].updatedAt)) {
				delete merged[key]; // a newer writer already landed
			}
		}
		if (write.ccForecastLog && Array.isArray(stored.ccForecastLog)) {
			const byKey = new Map();
			for (const o of [...stored.ccForecastLog, ...(Array.isArray(write.ccForecastLog) ? write.ccForecastLog : [])]) {
				if (o && typeof o.t === 'number' && (!clearedAt || o.t > clearedAt)) {
					byKey.set(`${o.t}|${o.window || ''}`, o);
				}
			}
			merged.ccForecastLog = [...byKey.values()].sort((a, b) => a.t - b.t).slice(-200);
		}
		// Dismissal is sticky against stale-tab settings writes; the
		// popup reset opts in explicitly via allowSponsoredReset.
		if (write.ccSettings && stored.ccSettings?.sponsoredDismissed && !allowSponsoredReset) {
			merged.ccSettings = { ...write.ccSettings, sponsoredDismissed: true };
		}
		return merged;
	}

	/** Shrink profiles for a quota-retry: newest 10, 200 points each. */
	function trimProfilesForQuota(profiles) {
		if (!profiles || typeof profiles !== 'object') return {};
		const entries = Object.entries(profiles)
			.filter(([, p]) => p && typeof p === 'object')
			.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
			.slice(0, 10);
		const out = {};
		for (const [id, profile] of entries) {
			out[id] = {
				...profile,
				history: Array.isArray(profile.history) ? profile.history.slice(-200) : []
			};
		}
		return out;
	}

	Object.assign(base, {
		SCHEMA_VERSION, STORAGE_KEYS, migrateStored,
		applyClearTombstone, mergeStorageWrite, trimProfilesForQuota
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
