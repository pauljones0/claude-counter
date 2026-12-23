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
		// Ordered fallbacks so a claude.ai layout rename degrades to a
		// nearby anchor instead of no UI at all. First match wins.
		USAGE_ANCHORS: Object.freeze([
			'[data-testid="model-selector-dropdown"]',
			'[data-testid="chat-input-grid-container"]',
			'[data-testid="chat-input-grid-area"]',
			'div[contenteditable="true"][role="textbox"]',
			'textarea[placeholder]'
		]),
		HEADER_ANCHORS: Object.freeze([
			'[data-testid="chat-menu-trigger"]',
			'[data-testid="chat-title"]',
			'header button[aria-haspopup="menu"]',
			'header'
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
		PROGRESS_FILL_DARK: '#2c84db',
		PROGRESS_FILL_LIGHT: '#5aa6ff',
		PROGRESS_OUTLINE_DARK: '#787877',
		PROGRESS_OUTLINE_LIGHT: '#bfbfbf',
		PROGRESS_MARKER_DARK: '#ffffff',
		PROGRESS_MARKER_LIGHT: '#111111',
		RED_WARNING: '#ce2029',
		BOLD_LIGHT: '#141413',
		BOLD_DARK: '#faf9f5'
	});
})();
