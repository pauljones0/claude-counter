/**
 * @file constants.js — Shared constants for Claude Counter.
 *
 * Defines DOM selectors used to anchor UI elements into claude.ai's interface
 * and timing/limit constants. Colours live in styles.css.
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

})();
