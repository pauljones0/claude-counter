/**
 * @file transfer.js — What leaves and enters the browser as a file:
 * history CSV/JSON export, history import, and the one-file backup.
 * Also store upkeep: schema migrations and history expiry.
 * Pure, no DOM/network. Popup and background only: claude.ai pages do
 * not load it. Files are untrusted input, so imports are allowlisted
 * and size-capped here, then merged through storage.js like any write.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	if (!base.core) throw new Error('ClaudeCounter transfer.js loaded before core.js');
	base.core.assertDeps('transfer.js', ['normalizeSettings', 'normalizeHistory', 'compactHistory', 'mergeProfiles']);
	const { num, cleanText } = base.core;

	// ---------- Store upkeep: migrations and expiry (background only) ----------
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
			...base.dropOrgNames(stored),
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

	// ---------- History export and import ----------
	/** Quote per RFC 4180; defuse text a spreadsheet would run as a formula. */
	function csvCell(value) {
		if (value === null || value === undefined) return '';
		if (typeof value !== 'string') return String(value);
		const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
		return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
	}

	// Exports carry the model/context fields but never account id,
	// conversation id, or project name: these files get shared.
	function historyToCsv(rawHistory) {
		const rows = ['timestamp_iso,session_pct,weekly_pct,model,context_tokens,cache_warm,effort'];
		for (const pt of base.normalizeHistory(rawHistory)) {
			rows.push([
				new Date(pt.t).toISOString(),
				pt.session === null ? '' : pt.session.toFixed(2),
				pt.weekly === null ? '' : pt.weekly.toFixed(2),
				csvCell(pt.model), csvCell(pt.contextTokens), csvCell(pt.cacheWarm), csvCell(pt.effort)
			].join(','));
		}
		return rows.join('\n') + '\n';
	}

	function historyToJson(rawHistory) {
		return JSON.stringify({
			exported_by: 'Claude Counter',
			points: base.normalizeHistory(rawHistory).map((pt) => ({
				timestamp: new Date(pt.t).toISOString(),
				session_pct: pt.session,
				weekly_pct: pt.weekly,
				// undefined fields are dropped by JSON.stringify
				model: pt.model,
				context_tokens: pt.contextTokens,
				weighted_tokens: pt.weightedTokens,
				cache_warm: pt.cacheWarm,
				effort: pt.effort,
				credits_balance: pt.creditsBalance,
				credits_spent: pt.creditsSpent
			}))
		}, null, 2) + '\n';
	}

	/** Parse exported history JSON (our format or raw points) for import. */
	function parseHistoryImport(text) {
		let data;
		try { data = JSON.parse(text); } catch { return null; }
		const rawPoints = Array.isArray(data) ? data : Array.isArray(data?.points) ? data.points : null;
		if (!rawPoints) return null;
		const points = rawPoints.filter((p) => p && typeof p === 'object').map((p) => ({
			t: num(p.t) ?? (p.timestamp ? Date.parse(p.timestamp) : null),
			session: num(p.session) ?? num(p.session_pct),
			weekly: num(p.weekly) ?? num(p.weekly_pct),
			// normalizeHistory below type-checks and drops absent fields.
			model: p.model,
			effort: p.effort,
			cacheWarm: p.cacheWarm ?? p.cache_warm,
			contextTokens: p.contextTokens ?? p.context_tokens,
			weightedTokens: p.weightedTokens ?? p.weighted_tokens,
			creditsBalance: p.creditsBalance ?? p.credits_balance,
			creditsSpent: p.creditsSpent ?? p.credits_spent
		})).filter((p) => num(p.t) > 0 && (p.session !== null || p.weekly !== null));
		return base.normalizeHistory ? base.normalizeHistory(points) : points;
	}

	// ---------- One-file backup (settings + history + profiles) ----------
	// Continuity without sync: the user carries one JSON file between
	// browsers/devices. Import is validated and size-capped, then the
	// caller merges through mergeStorageWrite like every other write,
	// so the clear-history tombstone and sticky dismissal still hold.
	const BACKUP_KIND = 'claude-counter-backup';
	const BACKUP_MAX_BYTES = 2 * 1024 * 1024; // matches the background write cap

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

	const api = {
		SCHEMA_VERSION, STORAGE_KEYS, migrateStored, expiredHistoryPatch,
		csvCell, historyToCsv, historyToJson, parseHistoryImport, BACKUP_KIND, BACKUP_MAX_BYTES, buildBackup, parseBackup
	};
	Object.assign(base, api);
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
