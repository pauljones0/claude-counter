/**
 * @file storage.js — Pure storage-schema and multi-writer merge logic.
 *
 * storage.local is written by content tabs, popup, and background.
 * All merge semantics live here (pure, tested) instead of inline in
 * the content orchestrator: history/profiles union, newer-wins for
 * snapshot/context/draft, clear-history tombstone, schema version.
 * The background serializes writes (senders that cannot reach it take a
 * Web Lock instead); this module decides WHAT a valid message and its
 * merged write are. The few functions that touch storage (applyStorageWrite,
 * sendStorageWrite, setWithQuotaRecovery) are handed their area or
 * extension API, so the background and its senders share one path.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	if (!base.core) throw new Error('ClaudeCounter storage.js loaded before core.js');
	const { isId } = base.core;
	base.core.assertDeps('storage.js', ['DEFAULT_SETTINGS', 'pastTime', 'normalizeHistory', 'mergeHistory', 'mergeProfiles']);

	/**
	 * Ordered migrations: MIGRATIONS[n] takes a store from version n to
	 * n + 1. Each step gets the stored state with earlier steps already
	 * applied and returns only the keys it changes. Append; never edit
	 * or reorder a released step.
	 */
	const MIGRATIONS = Object.freeze([
		// 0 -> 1: adopts pre-versioning stores; no shape changed.
		() => ({}),
		// 1 -> 2: organization names (often an email address) are no
		// longer kept, nor profiles left from before they were turned off.
		(stored) => ({
			...dropOrgNames(stored),
			...(stored.ccProfiles && stored.ccSettings?.keepAccountProfiles === false ? { ccProfiles: {} } : {})
		})
	]);
	const SCHEMA_VERSION = MIGRATIONS.length;
	const STORAGE_KEYS = Object.freeze([
		'ccSchemaVersion', 'ccSettings', 'ccSnapshot', 'ccHistory',
		'ccHistoryClearedAt', 'ccProfiles', 'ccForecastLog', 'ccContext',
		'ccDraft', 'ccQueueReminder', 'ccDigestLastWeek', 'ccRefreshRequest',
		'ccFetchStatus', 'ccPrunedAt'
	]);

	/** The snapshot and profiles in `values`, without account names. */
	function dropOrgNames({ ccSnapshot, ccProfiles }) {
		const without = (o, key) => (o?.[key] === undefined ? o
			: Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)));
		const clean = (r) => (r && typeof r === 'object' ? {
			...without(r, 'label'),
			...(r.usage && { usage: without(r.usage, 'org') }),
			...(r.previousUsage && { previousUsage: without(r.previousUsage, 'org') })
		} : r);
		return {
			...(ccSnapshot && { ccSnapshot: clean(ccSnapshot) }),
			...(ccProfiles && { ccProfiles: Object.fromEntries(Object.entries(ccProfiles).map(([id, p]) => [id, clean(p)])) })
		};
	}

	/** Patch needed to bring stored state to the current schema. */
	function migrateStored(stored, steps = MIGRATIONS) {
		stored = stored && typeof stored === 'object' ? stored : {};
		const found = stored.ccSchemaVersion;
		const version = Number.isFinite(found) && found > 0 ? Math.floor(found) : 0;
		let patch = {};
		for (const step of steps.slice(version)) patch = { ...patch, ...step({ ...stored, ...patch }) };
		// Never stamp a future schema back down; unknown-newer stores
		// are left alone (consumers normalize defensively).
		if (version < steps.length) patch.ccSchemaVersion = steps.length;
		// Repair, not migration: corruption can happen at any version.
		if (stored.ccHistoryClearedAt !== undefined
			&& !(typeof stored.ccHistoryClearedAt === 'number' && Number.isFinite(stored.ccHistoryClearedAt))) {
			patch.ccHistoryClearedAt = null;
		}
		return patch;
	}

	// ---------- cc:storage-write message contract ----------
	const STORAGE_MESSAGE_MAX_CHARS = 2 * 1024 * 1024;
	const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
	const isTimestamp = (v) => typeof v === 'number' && Number.isFinite(v);
	const optional = (check) => (v) => v === undefined || v === null || check(v);
	const isTime = optional(isTimestamp);
	const isPlain = (v) => v === null || (typeof v === 'string' ? v.length <= 200 : typeof v !== 'object');
	/** Records with a time and plain values only (history, forecasts). */
	const isPoints = (v, max) => Array.isArray(v) && v.length <= max
		&& v.every((pt) => isObject(pt) && isTimestamp(pt.t) && Object.values(pt).every(isPlain));
	const isWindow = optional((w) => isObject(w) && isTimestamp(w.utilization));
	const isUsage = optional((u) => isObject(u) && isWindow(u.five_hour) && isWindow(u.seven_day)
		&& optional(Array.isArray)(u.buckets));
	const isDated = (v) => isObject(v) && isTime(v.updatedAt);
	/** Keys other contexts may write by message, with the shape each
	 * must have. Background-owned keys (ccSchemaVersion,
	 * ccDigestLastWeek, ccPrunedAt) are deliberately absent. */
	const MESSAGE_KEY_SHAPES = Object.freeze({
		ccSettings: (v) => isObject(v) && Object.values(v).every((x) => isPlain(x)
			|| (Array.isArray(x) && x.length <= 100 && x.every(isTimestamp))),
		ccSnapshot: (v) => isDated(v) && isUsage(v.usage) && isUsage(v.previousUsage) && isTime(v.resetsAtMs)
			&& optional(isId)(v.orgId),
		ccHistory: (v) => isPoints(v, 5000),
		ccHistoryClearedAt: isTimestamp,
		ccProfiles: (v) => isObject(v) && Object.values(v).every(optional((p) => isDated(p)
			&& isUsage(p.usage) && optional((h) => isPoints(h, 5000))(p.history))),
		ccForecastLog: (v) => isPoints(v, 1000),
		ccContext: isDated,
		ccDraft: isDated,
		ccQueueReminder: (v) => isObject(v) && isTime(v.resetMs),
		ccRefreshRequest: isTimestamp,
		// {state: ok | checking | signed-out | error, at, retryAtMs}:
		// how the last usage fetch went, so the popup can say why.
		ccFetchStatus: (v) => isObject(v) && Object.values(v).every(isPlain) && isTime(v.at) && isTime(v.retryAtMs)
	});
	// ---------- What a stored reading may contain ----------
	// Allowlists: a field not named here is dropped before it is saved,
	// so new code or a forged page event cannot put chat text in storage.
	const number = (v) => (isTimestamp(v) ? v : undefined);
	const flag = (v) => (typeof v === 'boolean' ? v : undefined);
	const text = (max) => (v) => (typeof v === 'string' ? v.slice(0, max) : undefined);
	const id = (v) => (isId(v) ? v : undefined);
	const listOf = (shape, max) => (v) => (Array.isArray(v)
		? v.slice(0, max).map((x) => keep(shape, x)).filter((x) => x !== undefined && x !== null) : undefined);
	/** Copy of `value` with only the fields `shape` names. Null stays:
	 * it means "no such limit". A mistyped field is left out. */
	function keep(shape, value) {
		if (value === null || value === undefined) return value;
		if (typeof shape === 'function') return shape(value);
		if (!isObject(value)) return undefined;
		return Object.fromEntries(Object.keys(shape)
			.filter((k) => Object.prototype.hasOwnProperty.call(value, k))
			.map((k) => [k, keep(shape[k], value[k])])
			.filter(([, v]) => v !== undefined));
	}
	const label = text(80);
	const when = (v) => number(v) ?? label(v);
	const WINDOW = { utilization: number, resets_at: when, window_hours: number };
	const BUCKET = { ...WINDOW, key: label, label, pct: number, provenance: label };
	const MONEY = { spent: number, limit: number, balance: number, currency: label, pct: number, provenance: label };
	const USAGE = {
		five_hour: WINDOW, seven_day: WINDOW, buckets: listOf(BUCKET, 64), limits: listOf(BUCKET, 64),
		hasFiveHour: flag, hasSevenDay: flag, plan: label, credits: MONEY, enterprise: MONEY,
		routines: { used: number, limit: number, pct: number, resets_at: when },
		apiSpend: {
			...MONEY, daily: listOf({ date: when, amount: number }, 90),
			keys: listOf({ name: label, spent: number }, 20)
		}
	};
	const CONTEXT = {
		updatedAt: number, orgId: id, conversationId: id, model: label,
		planningTokens: number, measuredTokens: number, contextLimit: number,
		calibrated: { tier: label, estimate: number, low: number, high: number, planning: number, factor: number, label },
		composition: {
			parts: listOf({ key: label, tokens: number, pctOfWindow: number, pctOfUsed: number }, 16),
			used: number, free: number, limit: number, pct: number, level: label
		},
		turnsToFull: { turnsP50: number, turnsP90: number, medianGrowth: number, p90Growth: number },
		compaction: { compacted: flag, summaryIndex: number, summaryChars: number },
		cache: { warmUsd: number, coldUsd: number, penaltyUsd: number, msLeft: number, modelKnown: flag, warn: flag, expired: flag }
	};
	const FORECAST_WINDOW = {
		window: label, label, pct: number, low: number, high: number, currentPct: number,
		afterPct: number, afterHighPct: number, fits: flag, fitsHigh: flag
	};
	const SNAPSHOT = {
		usage: USAGE, previousUsage: USAGE, previousUsageAt: number, state: label, source: label,
		orgId: id, updatedAt: number, fetchedAt: number, resetsAtMs: number
	};
	const DRAFT = {
		updatedAt: number,
		forecast: {
			draftTokens: number, attachmentTokens: number, contextTokens: number, weightedTokens: number,
			expectedOutputTokens: number, cacheWarm: flag, effort: label, firstToRunOut: label,
			session: FORECAST_WINDOW, weekly: FORECAST_WINDOW, bucket: FORECAST_WINDOW
		}
	};
	const points = (v) => (Array.isArray(v) ? base.normalizeHistory(v) : undefined);
	const PROFILE = { accountId: id, updatedAt: number, usage: USAGE, context: CONTEXT, history: points };
	/** One checker per known setting, by the type of its default. Values
	 * are judged by normalizeSettings when read, not here. */
	const SETTINGS = Object.fromEntries(Object.entries(base.DEFAULT_SETTINGS).map(([key, value]) => [key,
		typeof value === 'boolean' ? flag : typeof value === 'string' ? label
			: Array.isArray(value) ? listOf(number, 100) : number]));
	/** Every key a message may write that is not a bare timestamp. */
	const FIELDS = Object.freeze({
		ccSettings: SETTINGS,
		ccQueueReminder: { resetMs: number, window: label, notifiedForMs: number, orgId: id },
		ccFetchStatus: { state: label, at: number, retryAtMs: number, status: number },
		ccSnapshot: SNAPSHOT,
		ccContext: CONTEXT,
		ccDraft: DRAFT,
		ccHistory: points,
		ccForecastLog: listOf({
			t: number, window: label, weightedTokens: number, predictedPct: number, actualPct: number,
			model: label, conversationId: id, accountId: id
		}, 1000),
		ccProfiles: (v) => Object.fromEntries(Object.entries(v)
			.filter(([accountId]) => id(accountId))
			.map(([accountId, p]) => [accountId, keep(PROFILE, p)]))
	});

	/** Only these may be cleared with null. A null must not wipe the
	 * settings or the clear-history marker. */
	const NULLABLE_KEYS = Object.freeze(['ccSnapshot', 'ccContext', 'ccDraft', 'ccQueueReminder']);

	/**
	 * Validate a cc:storage-write runtime message.
	 * @returns {{ok: true, write: Object, opts: Object}|{ok: false, error: string}}
	 */
	function validateStorageWrite(message) {
		const refuse = (error) => ({ ok: false, error });
		const write = message?.write;
		if (!isObject(write)) return refuse('write must be an object');
		const keys = Object.keys(write);
		if (!keys.length) return refuse('empty write');
		for (const key of keys) {
			if (!Object.prototype.hasOwnProperty.call(MESSAGE_KEY_SHAPES, key)) return refuse(`key not writable: ${key.slice(0, 64)}`);
			if (write[key] === null ? !NULLABLE_KEYS.includes(key) : !MESSAGE_KEY_SHAPES[key](write[key])) return refuse(`bad shape: ${key}`);
		}
		try {
			if (JSON.stringify(write).length > STORAGE_MESSAGE_MAX_CHARS) return refuse('write too large');
		} catch { return refuse('write not serializable'); }
		const orgId = message.orgId;
		return {
			ok: true,
			write: Object.fromEntries(keys.map((key) => [key, FIELDS[key] ? keep(FIELDS[key], write[key]) : write[key]])),
			opts: {
				replace: message.replace === true,
				userImport: message.userImport === true,
				fromPage: message.fromPage === true,
				orgId: isId(orgId) ? orgId : null
			}
		};
	}

	/** Stored keys a merge needs to see: the written ones, the clear
	 * tombstone, the settings in force, for a context the snapshot
	 * naming the live org, and for history every point already saved
	 * (see savedPointsOnly). */
	function storageReadKeys(write) {
		return [...new Set([...Object.keys(write), 'ccHistoryClearedAt', 'ccSettings',
			...(write.ccContext ? ['ccSnapshot'] : []),
			...(write.ccHistory || write.ccProfiles ? ['ccHistory', 'ccProfiles'] : [])])];
	}

	/** Drop history points at/before a clear-history tombstone. */
	function applyClearTombstone(history, clearedAtMs) {
		if (!Array.isArray(history)) return [];
		if (!(typeof clearedAtMs === 'number' && clearedAtMs > 0)) return history;
		return history.filter((pt) => pt && typeof pt.t === 'number' && pt.t > clearedAtMs);
	}

	/** A chat context (it names the chat) from before the tombstone. A
	 * tombstone ahead of the clock counts as now: contexts made since
	 * the clock was set back are kept. */
	const isClearedContext = (context, clearedAtMs) => !!context && clearedAtMs > 0
		&& !(context.updatedAt >= Math.min(clearedAtMs, Date.now()));

	/** The same tombstone, applied to every profile's history and context. */
	function clearProfiles(profiles, clearedAtMs) {
		if (!clearedAtMs || !profiles || typeof profiles !== 'object') return profiles;
		return Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id,
			profile && typeof profile === 'object' ? {
				...profile,
				...(Array.isArray(profile.history) && { history: applyClearTombstone(profile.history, clearedAtMs) }),
				...(isClearedContext(profile.context, clearedAtMs) && { context: null })
			} : profile]));
	}

	/** Stored history, forecasts, chat contexts and account records
	 * without what is older than cutoffMs. A record goes entirely once
	 * its account has not been read since then and no point is left.
	 * Only the keys that change are returned. */
	function expiredHistoryPatch({ ccHistory, ccProfiles, ccForecastLog, ccContext } = {}, cutoffMs = 0) {
		const old = (pt) => !(pt?.t >= cutoffMs);
		const expired = (list) => Array.isArray(list) && list.some(old);
		const keep = (list) => list.filter((pt) => !old(pt));
		const patch = {};
		if (expired(ccHistory)) patch.ccHistory = keep(ccHistory);
		if (expired(ccForecastLog)) patch.ccForecastLog = keep(ccForecastLog);
		const oldContext = (context) => !!context && !(context.updatedAt >= cutoffMs);
		if (oldContext(ccContext)) patch.ccContext = null;
		const profiles = Object.entries(ccProfiles || {});
		const unused = (p) => p?.updatedAt < cutoffMs && !(Array.isArray(p.history) && p.history.some((pt) => !old(pt)));
		if (profiles.some(([, p]) => unused(p) || expired(p?.history) || oldContext(p?.context))) {
			patch.ccProfiles = Object.fromEntries(profiles.filter(([, p]) => p && !unused(p)).map(([id, p]) => [id, {
				...p,
				...(expired(p.history) && { history: keep(p.history) }),
				...(oldContext(p.context) && { context: null })
			}]));
		}
		return patch;
	}

	/**
	 * Merge a proposed write over freshly re-read stored state.
	 * @param {Object} stored - current storage.local values for write keys (+ tombstone)
	 * @param {Object} write - proposed key/value pairs
	 * @param {{orgId?: string|null, replace?: boolean, fromPage?: boolean}} [opts]
	 *   fromPage: sent by a claude.ai tab, which may change only
	 *   PAGE_SETTINGS; the rest of ccSettings stays as stored.
	 *   replace=true is for org-switch/clear: values win wholesale,
	 *   no union-merge. The clear tombstone and the privacy rules
	 *   (enforcePrivacy) still apply.
	 * The result never carries ccSchemaVersion: only migrateStored
	 * stamps it, so a write cannot skip or downgrade a migration.
	 * @returns {Object} the object to pass to storage.local.set
	 */
	function mergeStorageWrite(stored, write, opts = {}) {
		stored = stored && typeof stored === 'object' ? stored : {};
		return enforcePrivacy(stored, mergeValues(stored, write, opts), opts);
	}

	/** A filter that keeps only history points already in storage, as
	 * stored. Moving them between accounts' records stays possible. */
	function savedPointsOnly(stored) {
		const list = (points) => base.normalizeHistory(Array.isArray(points) ? points : []);
		const key = (pt) => [pt.t, pt.accountId || '', pt.session, pt.weekly, pt.conversationId || ''].join('|');
		const saved = new Map([stored.ccHistory, ...Object.values(stored.ccProfiles || {}).map((p) => p?.history)]
			.flatMap(list).map((pt) => [key(pt), pt]));
		return (points) => list(points).map((pt) => saved.get(key(pt))).filter(Boolean);
	}

	/** User choices that hold for every write, replace included, and
	 * whatever a tab with older settings still has in memory.
	 * userImport: the user picked a history file in the popup. */
	function enforcePrivacy(stored, merged, { userImport = false }) {
		Object.assign(merged, dropOrgNames(merged));
		// Dismissal is final: no write, import or reset undoes it.
		if (merged.ccSettings && stored.ccSettings?.sponsoredDismissed) {
			merged.ccSettings = { ...merged.ccSettings, sponsoredDismissed: true };
		}
		const settings = merged.ccSettings || stored.ccSettings;
		if (settings?.keepAccountProfiles === false && (merged.ccProfiles || merged.ccSettings)) merged.ccProfiles = {};
		if (settings?.recordHistory === false) {
			const noChat = (o) => (o?.conversationId ? { ...o, conversationId: null } : o);
			if (merged.ccContext) merged.ccContext = noChat(merged.ccContext);
			if (Array.isArray(merged.ccForecastLog)) merged.ccForecastLog = merged.ccForecastLog.map(noChat);
			for (const [id, p] of Object.entries(merged.ccProfiles || {})) {
				if (p?.context) merged.ccProfiles[id] = { ...p, context: noChat(p.context) };
			}
			if (!userImport && (merged.ccHistory || merged.ccProfiles)) {
				const savedOnly = savedPointsOnly(stored);
				if (merged.ccHistory) merged.ccHistory = savedOnly(merged.ccHistory);
				for (const [id, p] of Object.entries(merged.ccProfiles || {})) {
					if (p?.history) merged.ccProfiles[id] = { ...p, history: savedOnly(p.history) };
				}
			}
		}
		return merged;
	}

	/** The settings with a control on claude.ai itself. */
	const PAGE_SETTINGS = Object.freeze(['compactRow', 'sponsoredDismissed']);

	function mergeValues(stored, write, { orgId = null, replace = false, fromPage = false }) {
		const merged = { ...write };
		delete merged.ccSchemaVersion;
		if (fromPage && write.ccSettings) {
			const own = PAGE_SETTINGS.filter((k) => write.ccSettings[k] !== undefined);
			if (own.length) merged.ccSettings = { ...stored.ccSettings, ...Object.fromEntries(own.map((k) => [k, write.ccSettings[k]])) };
			else delete merged.ccSettings;
		}

		// Tombstone is monotonic but future-clamped: one bad future
		// value must not poison history recording indefinitely.
		const tombCap = Date.now() + 300000;
		const clearedAt = Math.min(tombCap, Math.max(
			typeof stored.ccHistoryClearedAt === 'number' ? stored.ccHistoryClearedAt : 0,
			typeof write.ccHistoryClearedAt === 'number' ? write.ccHistoryClearedAt : 0
		)) || null;
		if (isClearedContext(write.ccContext, clearedAt)) {
			// An org switch still has to replace the other org's context.
			if (replace) merged.ccContext = null;
			else delete merged.ccContext;
		}
		if (replace) {
			// A stale tab switching orgs must not bring back points
			// the user cleared while it was asleep.
			if (write.ccHistoryClearedAt) merged.ccHistoryClearedAt = clearedAt;
			if (write.ccHistory) merged.ccHistory = applyClearTombstone(write.ccHistory, clearedAt);
			if (write.ccForecastLog) merged.ccForecastLog = applyClearTombstone(write.ccForecastLog, clearedAt);
			if (write.ccProfiles) merged.ccProfiles = clearProfiles(write.ccProfiles, clearedAt);
			// Clear history: the sender's copy of the profiles may be
			// old, so the stored ones are what gets emptied.
			if (write.ccHistoryClearedAt && write.ccProfiles && stored.ccProfiles) {
				merged.ccProfiles = Object.fromEntries(Object.entries(clearProfiles(stored.ccProfiles, clearedAt))
					.map(([id, p]) => [id, p && { ...p, context: null }]));
			}
			return merged;
		}
		if (clearedAt) merged.ccHistoryClearedAt = clearedAt;
		// The snapshot names the org the reading was taken for. The
		// caller's orgId is its current org, which may have changed
		// while the write sat in a coalescing buffer.
		const writeOrg = write.ccSnapshot?.orgId || orgId;

		if (write.ccHistory) {
			let union = stored.ccHistory
				? base.mergeHistory(stored.ccHistory, write.ccHistory)
				: write.ccHistory;
			union = applyClearTombstone(union, clearedAt);
			if (writeOrg) union = union.filter((pt) => pt && (!pt.accountId || pt.accountId === writeOrg));
			merged.ccHistory = union;
		}
		if (write.ccProfiles) {
			merged.ccProfiles = stored.ccProfiles
				? base.mergeProfiles(stored.ccProfiles, write.ccProfiles)
				: write.ccProfiles;
			merged.ccProfiles = clearProfiles(merged.ccProfiles, clearedAt);
		}
		// A chat's context must describe the same org as the live
		// snapshot. Across orgs that decides, not the timestamp.
		const liveOrg = (write.ccSnapshot || stored.ccSnapshot)?.orgId;
		const contextOrg = write.ccContext?.orgId;
		const foreignContext = !!(contextOrg && liveOrg && contextOrg !== liveOrg);
		if (foreignContext) delete merged.ccContext;
		// A future-dated stored value (corrupt, or saved before the clock
		// was set back) loses to any write, which also repairs it.
		for (const key of ['ccSnapshot', 'ccContext', 'ccDraft']) {
			if (key === 'ccContext' && contextOrg && stored.ccContext?.orgId
				&& stored.ccContext.orgId !== contextOrg) continue;
			if (write[key] && stored[key]
				&& base.pastTime(stored[key].updatedAt) > base.pastTime(write[key].updatedAt)) {
				delete merged[key]; // a newer writer already landed
			}
		}
		// Snapshot and live history must describe the same org: when
		// this snapshot lost to another org's newer one, its history
		// may not replace that org's (it still lands in ccProfiles).
		if (write.ccSnapshot && !merged.ccSnapshot && writeOrg
			&& stored.ccSnapshot?.orgId && stored.ccSnapshot.orgId !== writeOrg) {
			delete merged.ccHistory;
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
		return merged;
	}

	/** Shrink profiles for a quota-retry: newest 10, 200 points each. */
	function trimProfilesForQuota(profiles, maxProfiles = 10, maxPoints = 200) {
		if (!profiles || typeof profiles !== 'object') return {};
		const rank = ([, p]) => Math.min(p.updatedAt || 0, Date.now());
		const entries = Object.entries(profiles)
			.filter(([, p]) => p && typeof p === 'object')
			.sort((a, b) => rank(b) - rank(a))
			.slice(0, maxProfiles);
		const out = {};
		for (const [id, profile] of entries) {
			out[id] = {
				...profile,
				// slice(-0) would keep everything.
				history: Array.isArray(profile.history) && maxPoints > 0 ? profile.history.slice(-maxPoints) : []
			};
		}
		return out;
	}

	const QUOTA_BULK_KEYS = Object.freeze(['ccHistory', 'ccProfiles', 'ccForecastLog']);
	function isQuotaError(err) {
		return /quota/i.test(`${err?.name || ''} ${err?.message || err || ''}`);
	}

	/**
	 * Progressively smaller versions of a write that hit the quota.
	 * Bulk keys already in storage are trimmed too, even when the
	 * write did not include them: they are what fills the quota. The
	 * newest points are kept; settings, snapshot, and the clear-history
	 * tombstone always go through untouched.
	 */
	function quotaFallbackWrites(stored, merged) {
		const current = { ...merged };
		for (const key of QUOTA_BULK_KEYS) {
			if (!(key in current) && stored?.[key]) current[key] = stored[key];
		}
		const shrink = (points, profiles, profilePoints, observations) => {
			const out = { ...current };
			if (Array.isArray(out.ccHistory)) out.ccHistory = out.ccHistory.slice(-points);
			if (out.ccProfiles) out.ccProfiles = trimProfilesForQuota(out.ccProfiles, profiles, profilePoints);
			if (Array.isArray(out.ccForecastLog)) out.ccForecastLog = out.ccForecastLog.slice(-observations);
			return out;
		};
		return [shrink(500, 10, 200, 100), shrink(100, 5, 0, 20)];
	}

	/** area.set(merged), shedding old bulk data only on quota errors.
	 * Resolves to what was actually stored; rejects if nothing fits. */
	async function setWithQuotaRecovery(area, merged) {
		try {
			await area.set(merged);
			return merged;
		} catch (err) {
			if (!isQuotaError(err)) throw err;
			let lastErr = err;
			const stored = await area.get([...QUOTA_BULK_KEYS]);
			for (const smaller of quotaFallbackWrites(stored, merged)) {
				try {
					await area.set(smaller);
					return smaller;
				} catch (retryErr) {
					if (!isQuotaError(retryErr)) throw retryErr;
					lastErr = retryErr;
				}
			}
			throw lastErr;
		}
	}

	/** Re-read, merge, set. Callers must serialize (background chain).
	 * Resolves to what was stored, including any quota trimming. */
	async function applyStorageWrite(area, write, opts = {}) {
		const stored = await area.get(storageReadKeys(write));
		const merged = mergeStorageWrite(stored, write, opts);
		return Object.keys(merged).length ? setWithQuotaRecovery(area, merged) : merged;
	}

	const DIRECT_WRITE_LOCK = 'claude-counter-store';
	const LOCK_WAIT_MS = 3000;
	/** Run a direct write while no other tab is in one. The page shares
	 * these locks, so a lock held too long is not waited for. */
	async function withStoreLock(job) {
		const locks = globalThis.navigator?.locks;
		if (!locks?.request || typeof AbortController !== 'function') return job();
		const waiting = new AbortController();
		const timer = setTimeout(() => waiting.abort(), LOCK_WAIT_MS);
		let started = false;
		const run = () => {
			started = true;
			clearTimeout(timer);
			return job();
		};
		try {
			return await locks.request(DIRECT_WRITE_LOCK, { signal: waiting.signal }, run);
		} catch (err) {
			if (started) throw err; // the write itself failed
			return run();
		}
	}

	/**
	 * Sender side of cc:storage-write (content tabs and popup). An
	 * {ok: false} reply is the single writer's final answer and rejects.
	 * A worker stopped mid-message drops the reply, and the next message
	 * starts a new one, so silence is asked once more (merging the same
	 * write twice changes nothing). Only when no worker answers then
	 * (e.g. mid-update) does the sender write directly, under the same
	 * validation and merge, one tab at a time (Web Locks are per origin: claude.ai tabs, or
	 * popup pages).
	 */
	async function sendStorageWrite(ext, write, opts = {}) {
		const message = { type: 'cc:storage-write', write, ...opts };
		let reply = null;
		for (let tries = 0; tries < 2 && typeof reply?.ok !== 'boolean' && ext.runtime?.sendMessage; tries++) {
			try { reply = await ext.runtime.sendMessage(message); } catch { /* unreachable */ }
		}
		if (reply?.ok) return reply.merged;
		if (reply?.ok === false) throw new Error(`Storage write refused: ${reply.error || 'unknown'}`);
		const request = validateStorageWrite(message);
		if (!request.ok) throw new Error(`Storage write refused: ${request.error}`);
		return withStoreLock(() => applyStorageWrite(ext.storage.local, request.write, request.opts));
	}

	Object.assign(base, {
		SCHEMA_VERSION, STORAGE_KEYS, migrateStored, validateStorageWrite,
		applyClearTombstone, clearProfiles, expiredHistoryPatch, mergeStorageWrite, trimProfilesForQuota,
		isQuotaError, quotaFallbackWrites, setWithQuotaRecovery,
		applyStorageWrite, sendStorageWrite
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
