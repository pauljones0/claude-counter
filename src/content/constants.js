/**
 * @file constants.js — Shared constants for Claude Counter.
 *
 * Defines DOM selectors used to anchor UI elements into claude.ai's interface,
 * timing/limit constants, and theme-aware color tokens for progress bars.
 *
 * All values are frozen to prevent accidental mutation from other modules.
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	/** DOM selectors for anchoring Claude Counter UI into claude.ai's layout. */
	CC.DOM = Object.freeze({
		CHAT_MENU_TRIGGER: '[data-testid="chat-menu-trigger"]',
		MODEL_SELECTOR_DROPDOWN: '[data-testid="model-selector-dropdown"]',
		CHAT_PROJECT_WRAPPER: '.chat-project-wrapper',
		BRIDGE_SCRIPT_ID: 'cc-bridge-script',
		// Selector cascade, first match wins: semantic/data-attr ->
		// ARIA role -> class -> structural. A claude.ai layout rename
		// degrades to a nearby anchor; if nothing matches, ui.js shows
		// the floating pill (ui-floating.js) and retries every 30s.
		USAGE_ANCHORS: Object.freeze([
			'[data-testid="model-selector-dropdown"]',
			'[data-testid="chat-input-grid-container"]',
			'[data-testid="chat-input-grid-area"]',
			'[data-testid="chat-input"]',
			'div[contenteditable="true"][role="textbox"][aria-label]',
			'div[contenteditable="true"][role="textbox"]',
			'.chat-input-grid-container',
			'form div[contenteditable="true"]',
			'main textarea[placeholder]',
			'textarea[placeholder]'
		]),
		HEADER_ANCHORS: Object.freeze([
			'[data-testid="chat-menu-trigger"]',
			'[data-testid="chat-title"]',
			'header button[aria-haspopup="menu"]',
			'header [role="heading"]',
			'.chat-project-wrapper',
			'header'
		]),
		// Scope for the shared MutationObserver once anchors exist.
		MAIN_SCOPES: Object.freeze([
			'[data-testid="chat-input-grid-container"]',
			'main',
			'[role="main"]'
		])
	});

	/** First element matching any selector in the list, or null. */
	CC.queryFirst = (selectors) => {
		for (const selector of selectors || []) {
			try {
				const el = document.querySelector(selector);
				if (el) return el;
			} catch { /* invalid selector in a future edit: skip it */ }
		}
		return null;
	};

	CC.CONST = Object.freeze({
		CACHE_WINDOW_MS: 5 * 60 * 1000,
		CONTEXT_LIMIT_TOKENS: 200000
	});

	CC.COLORS = Object.freeze({
		PROGRESS_FILL_DARK: '#d97757',
		PROGRESS_FILL_LIGHT: '#c15f3c',
		PROGRESS_OUTLINE_DARK: '#4d4a40',
		PROGRESS_OUTLINE_LIGHT: '#e0dacb',
		PROGRESS_MARKER_DARK: '#ffffff',
		PROGRESS_MARKER_LIGHT: '#111111',
		RED_WARNING: '#b3261e',
		// Severity fills (state, not brand), matched to the popup.
		SEV_OK_LIGHT: '#4c7a57', SEV_WATCH_LIGHT: '#b7791f', SEV_RISK_LIGHT: '#b3261e',
		SEV_OK_DARK: '#8fbc9a', SEV_WATCH_DARK: '#e0a458', SEV_RISK_DARK: '#f08a80',
		BOLD_LIGHT: '#141413',
		BOLD_DARK: '#faf9f5'
	});
})();
