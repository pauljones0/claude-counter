/**
 * @file storage.js — Pure storage-schema and multi-writer merge logic.
 *
 * storage.local is written by content tabs, popup, and background.
 * All merge semantics live here (pure, tested) instead of inline in
 * the content orchestrator: history/profiles union, newer-wins for
 * snapshot/context/draft, clear-history tombstone, schema version.
 * The background serializes writes (callers may also serialize with a
 * Web Lock); this module decides WHAT a valid message and its merged
 * write are. The few functions that touch storage (applyStorageWrite,
 * sendStorageWrite, setWithQuotaRecovery) are handed their area or
 * extension API, so the background and its senders share one path.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	if (!base.core) throw new Error('ClaudeCounter storage.js loaded before core.js');
	base.core.assertDeps('storage.js', ['mergeHistory', 'mergeProfiles']);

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
	const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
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
			&& optional((id) => typeof id === 'string' && ID_RE.test(id))(v.orgId),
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
			write,
			opts: {
				replace: message.replace === true,
				allowSponsoredReset: message.allowSponsoredReset === true,
				orgId: typeof orgId === 'string' && ID_RE.test(orgId) ? orgId : null
			}
		};
	}

	/** Stored keys a merge needs to see: the written ones, the clear
	 * tombstone, the settings in force, and for a context the snapshot
	 * naming the live org. */
	function storageReadKeys(write) {
		return [...new Set([...Object.keys(write), 'ccHistoryClearedAt', 'ccSettings',
			...(write.ccContext ? ['ccSnapshot'] : [])])];
	}

	/** Drop history points at/before a clear-history tombstone. */
	function applyClearTombstone(history, clearedAtMs) {
		if (!Array.isArray(history)) return [];
		if (!(typeof clearedAtMs === 'number' && clearedAtMs > 0)) return history;
		return history.filter((pt) => pt && typeof pt.t === 'number' && pt.t > clearedAtMs);
	}

	/** The same tombstone, applied to every profile's own history. */
	function clearProfiles(profiles, clearedAtMs) {
		if (!clearedAtMs || !profiles || typeof profiles !== 'object') return profiles;
		return Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id,
			profile && Array.isArray(profile.history)
				? { ...profile, history: applyClearTombstone(profile.history, clearedAtMs) }
				: profile]));
	}

	/**
	 * Merge a proposed write over freshly re-read stored state.
	 * @param {Object} stored - current storage.local values for write keys (+ tombstone)
	 * @param {Object} write - proposed key/value pairs
	 * @param {{orgId?: string|null, replace?: boolean}} [opts]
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

	/** User choices that hold for every write, replace included, and
	 * whatever a tab with older settings still has in memory. */
	function enforcePrivacy(stored, merged, { allowSponsoredReset = false }) {
		Object.assign(merged, dropOrgNames(merged));
		// Dismissal is sticky against stale-tab settings writes; the
		// popup reset opts in explicitly via allowSponsoredReset.
		if (merged.ccSettings && stored.ccSettings?.sponsoredDismissed && !allowSponsoredReset) {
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
		}
		return merged;
	}

	function mergeValues(stored, write, { orgId = null, replace = false }) {
		const merged = { ...write };
		delete merged.ccSchemaVersion;

		// Tombstone is monotonic but future-clamped: one bad future
		// value must not poison history recording indefinitely.
		const tombCap = Date.now() + 300000;
		const clearedAt = Math.min(tombCap, Math.max(
			typeof stored.ccHistoryClearedAt === 'number' ? stored.ccHistoryClearedAt : 0,
			typeof write.ccHistoryClearedAt === 'number' ? write.ccHistoryClearedAt : 0
		)) || null;
		if (replace) {
			// A stale tab switching orgs must not bring back points
			// the user cleared while it was asleep.
			if (write.ccHistoryClearedAt) merged.ccHistoryClearedAt = clearedAt;
			if (write.ccHistory) merged.ccHistory = applyClearTombstone(write.ccHistory, clearedAt);
			if (write.ccProfiles) merged.ccProfiles = clearProfiles(write.ccProfiles, clearedAt);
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
		// Future-dated stored values (corrupt/imported) must not win
		// newer-wins forever: clamp both sides to now + 5min skew.
		const clampTs = (v) => Math.min(v || 0, Date.now() + 300000);
		// A chat's context must describe the same org as the live
		// snapshot. Across orgs that decides, not the timestamp.
		const liveOrg = (write.ccSnapshot || stored.ccSnapshot)?.orgId;
		const contextOrg = write.ccContext?.orgId;
		const foreignContext = !!(contextOrg && liveOrg && contextOrg !== liveOrg);
		if (foreignContext) delete merged.ccContext;
		for (const key of ['ccSnapshot', 'ccContext', 'ccDraft']) {
			if (key === 'ccContext' && contextOrg && stored.ccContext?.orgId
				&& stored.ccContext.orgId !== contextOrg) continue;
			if (write[key] && stored[key]
				&& clampTs(stored[key].updatedAt) > clampTs(write[key].updatedAt)) {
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
		const entries = Object.entries(profiles)
			.filter(([, p]) => p && typeof p === 'object')
			.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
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

	/**
	 * Sender side of cc:storage-write (content tabs and popup). An
	 * {ok: false} reply is the single writer's final answer and rejects.
	 * Only when no worker answers (e.g. mid-update) does the sender
	 * write directly, under the same validation and merge.
	 */
	async function sendStorageWrite(ext, write, opts = {}) {
		const message = { type: 'cc:storage-write', write, ...opts };
		let reply = null;
		if (ext.runtime?.sendMessage) {
			try { reply = await ext.runtime.sendMessage(message); } catch { /* unreachable */ }
		}
		if (reply?.ok) return reply.merged;
		if (reply?.ok === false) throw new Error(`Storage write refused: ${reply.error || 'unknown'}`);
		const request = validateStorageWrite(message);
		if (!request.ok) throw new Error(`Storage write refused: ${request.error}`);
		return applyStorageWrite(ext.storage.local, request.write, request.opts);
	}

	// ---------- One-file backup (settings + history + profiles) ----------
	// Continuity without sync: the user carries one JSON file between
	// browsers/devices. Import is validated and size-capped, then the
	// caller merges through mergeStorageWrite like every other write,
	// so the clear-history tombstone and sticky dismissal still hold.
	const BACKUP_KIND = 'claude-counter-backup';
	const BACKUP_MAX_BYTES = 2 * 1024 * 1024; // matches the background write cap

	const cleanText = (v, max) => (typeof v === 'string'
		? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) || null : null);
	const cleanWindow = (w) => {
		if (!w || typeof w !== 'object' || typeof w.utilization !== 'number'
			|| !Number.isFinite(w.utilization)) return null;
		return {
			utilization: Math.max(0, Math.min(100, w.utilization)),
			resets_at: cleanText(w.resets_at, 40),
			...(typeof w.window_hours === 'number' && w.window_hours > 0
				? { window_hours: Math.min(w.window_hours, 24 * 31) } : {})
		};
	};
	/** Shallow-allowlist a usage object from an untrusted backup file:
	 * windows, buckets, plan only. Org names/context never ride along. */
	function cleanUsage(usage) {
		if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
		const out = {
			five_hour: cleanWindow(usage.five_hour),
			seven_day: cleanWindow(usage.seven_day)
		};
		const buckets = (Array.isArray(usage.buckets) ? usage.buckets : []).slice(0, 32)
			.filter((b) => b && typeof b === 'object' && typeof b.pct === 'number' && Number.isFinite(b.pct))
			.map((b) => ({
				key: cleanText(b.key, 80) || 'limit',
				label: cleanText(b.label, 60) || 'Limit',
				pct: Math.max(0, Math.min(100, b.pct)),
				resets_at: cleanText(b.resets_at, 40),
				...(typeof b.window_hours === 'number' && b.window_hours > 0
					? { window_hours: Math.min(b.window_hours, 24 * 31) } : {})
			}));
		if (buckets.length) out.buckets = buckets;
		const plan = cleanText(usage.plan, 60);
		if (plan) out.plan = plan;
		return out.five_hour || out.seven_day || buckets.length ? out : null;
	}
	/** Profiles reduced to what continuity needs: identity key, last
	 * usage, history. Context (chat-derived) is dropped. */
	function cleanProfiles(raw) {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
		const out = {};
		for (const [id, p] of Object.entries(raw).slice(0, 50)) {
			if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
			if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
			out[id.slice(0, 128)] = {
				accountId: id.slice(0, 128),
				usage: cleanUsage(p.usage),
				history: base.normalizeHistory
					? base.normalizeHistory(Array.isArray(p.history) ? p.history.slice(-2000) : [])
					: [],
				updatedAt: typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt)
					? Math.min(p.updatedAt, Date.now() + 300000) : 0
			};
		}
		return base.mergeProfiles ? base.mergeProfiles({}, out) : out;
	}

	function buildBackup({ settings = null, history = [], profiles = null } = {}, nowMs = Date.now()) {
		return {
			kind: BACKUP_KIND,
			version: 1,
			exported_at: new Date(nowMs).toISOString(),
			settings: base.normalizeSettings ? base.normalizeSettings(settings) : {},
			history: base.normalizeHistory ? base.normalizeHistory(history) : [],
			profiles: cleanProfiles(profiles)
		};
	}

	/** Parse + validate a backup file's text. Null on anything off:
	 * wrong kind/version, oversize, wrong shapes. Absent sections
	 * stay absent (null) so import only touches what the file has. */
	function parseBackup(text) {
		if (typeof text !== 'string' || !text || text.length > BACKUP_MAX_BYTES) return null;
		let data;
		try { data = JSON.parse(text); } catch { return null; }
		if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
		if (data.kind !== BACKUP_KIND || data.version !== 1) return null;
		const has = (k) => Object.prototype.hasOwnProperty.call(data, k);
		if (!has('settings') && !has('history') && !has('profiles')) return null;
		if (has('settings') && (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings))) return null;
		if (has('history') && !Array.isArray(data.history)) return null;
		if (has('profiles') && (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles))) return null;
		if (Array.isArray(data.history) && data.history.length > 5000) return null;
		const exportedAt = typeof data.exported_at === 'string' ? Date.parse(data.exported_at) : NaN;
		return {
			exportedAtMs: Number.isFinite(exportedAt) ? exportedAt : null,
			settings: has('settings') && base.normalizeSettings ? base.normalizeSettings(data.settings) : null,
			history: has('history')
				? (base.compactHistory ? base.compactHistory(data.history) : base.normalizeHistory(data.history))
				: null,
			profiles: has('profiles') ? cleanProfiles(data.profiles) : null
		};
	}

	// ---------- Copyable summary + redacted diagnostics ----------
	/** Plain-text usage summary for pasting anywhere. Percentages
	 * lead the way the popup leads (settings.usageDisplay). */
	function summaryText({ snapshot = null, settings = null } = {}, nowMs = Date.now()) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : {};
		const usage = snapshot?.usage || null;
		if (!usage) return 'Claude Counter: no usage yet. Open claude.ai.';
		const leadLeft = s.usageDisplay !== 'used';
		const line = (label, pct, resetsAt) => {
			if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
			const shown = Math.round(leadLeft ? 100 - pct : pct);
			const reset = resetsAt && base.resetLabel ? base.resetLabel({ resets_at: resetsAt }, nowMs) : '';
			return `${label}: ${shown}% ${leadLeft ? 'left' : 'used'}${reset ? ` · ${reset}` : ''}`;
		};
		const lines = ['Claude Counter summary'];
		const session = line('Session (5h)', usage.five_hour?.utilization, usage.five_hour?.resets_at);
		const weekly = line('Weekly (7d)', usage.seven_day?.utilization, usage.seven_day?.resets_at);
		if (session) lines.push(session);
		if (weekly) lines.push(weekly);
		for (const b of Array.isArray(usage.buckets) ? usage.buckets : []) {
			const sessionish = /five|5h|session/i.test(String(b?.key || ''))
				|| (typeof b?.window_hours === 'number' && b.window_hours > 0 && b.window_hours <= 6);
			const bucketLine = line(`${cleanText(b?.label, 40) || 'Limit'} ${sessionish ? 'session' : 'weekly'}`, b?.pct, b?.resets_at);
			if (bucketLine) lines.push(bucketLine);
		}
		const callout = base.bindingCallout ? base.bindingCallout(usage) : null;
		if (callout) lines.push(callout);
		if (typeof snapshot.updatedAt === 'number' && base.formatAge) {
			lines.push(`Updated ${base.formatAge(snapshot.updatedAt, nowMs)}`);
		}
		return lines.join('\n');
	}

	/**
	 * Redacted diagnostics for a bug report: version, snapshot
	 * age/source/state, which windows/buckets/plan are present,
	 * counts, and settings toggles. Never org id, org name,
	 * percentages, plan price, or any conversation content.
	 */
	function diagnosticsText({ version = null, snapshot = null, settings = null, history = [], profiles = null } = {}, nowMs = Date.now()) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : {};
		const usage = snapshot?.usage || null;
		const buckets = Array.isArray(usage?.buckets) ? usage.buckets : [];
		const source = typeof snapshot?.source === 'string' && /^[a-z-]{1,20}$/.test(snapshot.source)
			? snapshot.source : 'unknown';
		const state = ['ok', 'no-limits', 'limit-refused', 'error'].includes(snapshot?.state)
			? snapshot.state : 'unknown';
		const toggles = Object.keys(base.DEFAULT_SETTINGS || {})
			.filter((k) => typeof s[k] === 'boolean')
			.map((k) => `${k}=${s[k] ? 'on' : 'off'}`);
		return [
			'Claude Counter diagnostics',
			`Version: ${cleanText(version, 20) || 'unknown'}`,
			`Snapshot: ${snapshot ? 'present' : 'absent'}`
				+ (snapshot ? `, age ${base.formatAge ? base.formatAge(snapshot.updatedAt, nowMs) : 'unknown'}`
					+ `, source ${source}, state ${state}` : ''),
			`Windows: session ${usage?.five_hour ? 'present' : 'absent'}, weekly ${usage?.seven_day ? 'present' : 'absent'}`,
			`Buckets: ${buckets.length} present; plan ${usage?.plan ? 'reported' : 'not reported'}`,
			`History points: ${Array.isArray(history) ? history.length : 0}; profiles: ${profiles && typeof profiles === 'object' ? Object.keys(profiles).length : 0}`,
			`Settings: ${toggles.join(', ')}`,
			`Display: usageDisplay=${s.usageDisplay}, badgeMode=${s.badgeMode}, theme=${s.theme}, language=${s.language}, effort=${s.effortLevel}, peakMode=${s.peakMode}, alertThresholds=${(s.alertThresholds || []).join('/')}`
		].join('\n');
	}

	Object.assign(base, {
		SCHEMA_VERSION, STORAGE_KEYS, migrateStored, validateStorageWrite,
		applyClearTombstone, clearProfiles, mergeStorageWrite, trimProfilesForQuota,
		isQuotaError, quotaFallbackWrites, setWithQuotaRecovery,
		applyStorageWrite, sendStorageWrite,
		BACKUP_KIND, BACKUP_MAX_BYTES, buildBackup, parseBackup,
		summaryText, diagnosticsText
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
