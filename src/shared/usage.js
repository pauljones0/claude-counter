/**
 * @file usage.js — Pure helpers shared by content script, popup, background.
 *
 * No DOM, no extension APIs, no network. Loaded as a plain script in the
 * extension (globalThis.ClaudeCounter.shared) and required by Node tests.
 */
(() => {
	'use strict';

	const STALE_AFTER_MS = 20 * 60 * 1000;
	const ALERT_THRESHOLDS = Object.freeze([80, 95]);

	const DEFAULT_SETTINGS = Object.freeze({
		showTokens: true,
		showCacheTimer: true,
		showUsageBars: true,
		showBadge: true,
		alerts: false,
		showSponsored: true,
		sponsoredDismissed: false
	});

	/**
	 * Sponsored slot configuration. Disabled until a sponsor is signed,
	 * paid, and tested. Hardcoded on purpose: nothing is fetched remotely,
	 * no tracking pixel, no user data leaves the browser. When enabling,
	 * set enabled/text/url here and disclose it in the store listing,
	 * README, and changelog before shipping that build.
	 */
	const SPONSORED = Object.freeze({
		enabled: false,
		text: '',
		url: null
	});

	function normalizeSettings(raw) {
		const out = { ...DEFAULT_SETTINGS };
		if (raw && typeof raw === 'object') {
			for (const key of Object.keys(DEFAULT_SETTINGS)) {
				if (typeof raw[key] === 'boolean') out[key] = raw[key];
			}
		}
		return out;
	}

	function windowPct(w) {
		return w && typeof w.utilization === 'number' && Number.isFinite(w.utilization)
			? Math.max(0, Math.min(100, w.utilization))
			: null;
	}

	/** The window closest to its cap: {key, pct} or null. */
	function bindingUsage(usage) {
		const session = windowPct(usage?.five_hour);
		const weekly = windowPct(usage?.seven_day);
		if (session === null && weekly === null) return null;
		if (weekly !== null && (session === null || weekly > session)) {
			return { key: 'seven_day', pct: weekly };
		}
		return { key: 'five_hour', pct: session };
	}

	/** Toolbar badge text: "73", or "W95" when the weekly cap binds. */
	function badgeText(usage, settings) {
		if (settings && !normalizeSettings(settings).showBadge) return '';
		const binding = bindingUsage(usage);
		if (!binding) return '';
		const rounded = Math.round(binding.pct);
		return binding.key === 'seven_day' ? `W${rounded}` : `${rounded}`;
	}

	function badgeColor(usage) {
		const binding = bindingUsage(usage);
		if (!binding) return '#5aa6ff';
		if (binding.pct >= 95) return '#ce2029';
		if (binding.pct >= 80) return '#d97706';
		return '#2c84db';
	}

	function isStale(updatedAtMs, nowMs = Date.now()) {
		if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) return true;
		return nowMs - updatedAtMs > STALE_AFTER_MS;
	}

	function formatAge(updatedAtMs, nowMs = Date.now()) {
		if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) return 'never';
		const diffMs = Math.max(0, nowMs - updatedAtMs);
		const seconds = Math.floor(diffMs / 1000);
		if (seconds < 60) return 'just now';
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours}h ago`;
		return `${Math.floor(hours / 24)}d ago`;
	}

	/**
	 * Sponsored line shows only when a sponsor is configured, the user has
	 * not turned it off or dismissed it, and a limit is actually reached.
	 */
	function shouldShowSponsored(usage, settings, sponsored = SPONSORED) {
		if (!sponsored?.enabled || !sponsored.text) return false;
		const s = normalizeSettings(settings);
		if (!s.showSponsored || s.sponsoredDismissed) return false;
		const binding = bindingUsage(usage);
		return !!binding && binding.pct >= 100;
	}

	/** Thresholds crossed moving prev -> next, per window. */
	function crossedThresholds(prevUsage, nextUsage) {
		const crossed = [];
		for (const key of ['five_hour', 'seven_day']) {
			const prev = windowPct(prevUsage?.[key]);
			const next = windowPct(nextUsage?.[key]);
			if (next === null) continue;
			for (const threshold of ALERT_THRESHOLDS) {
				if (next >= threshold && (prev === null || prev < threshold)) {
					crossed.push({ key, threshold, pct: next });
				}
			}
		}
		return crossed;
	}

	const api = {
		STALE_AFTER_MS,
		ALERT_THRESHOLDS,
		DEFAULT_SETTINGS,
		SPONSORED,
		normalizeSettings,
		bindingUsage,
		badgeText,
		badgeColor,
		isStale,
		formatAge,
		shouldShowSponsored,
		crossedThresholds
	};

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	CC.shared = api;
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
