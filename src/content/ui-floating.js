/**
 * @file ui-floating.js — Floating fallback pill (closed Shadow DOM).
 *
 * Last resort of the selector cascade: when no composer/header anchor
 * matches (claude.ai layout change), usage still shows in a small
 * fixed pill instead of vanishing. Closed shadow root so page CSS
 * cannot restyle it and our styles cannot leak out; host carries
 * data-cc so the shared MutationObserver ignores it. While visible
 * it retries anchoring every 30s via the onRetry callback and hides
 * itself once the real UI attaches. The × hides it for this tab,
 * reloads included. Only wide windows have a free corner beside the
 * message column; on narrower ones the pill would sit on the send button
 * or the conversation, so it stays away and the toolbar badge remains.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const HIDDEN_KEY = 'cc-pill-hidden';

	function createFloatingPill({ onRetry = null, retryMs = 30000, hideLabel = () => 'Hide' } = {}) {
		let host = null;
		let textEl = null;
		let retryTimer = null;
		let closeEl = null;
		let pill = null;
		let action = ''; // what clicking the text does
		const setPillText = (text) => {
			textEl.textContent = text;
			textEl.setAttribute('aria-label', action ? `${text}. ${action}` : text);
		};
		// Session storage can be blocked; then it lasts until a reload.
		let dismissed = false;
		try { dismissed = globalThis.sessionStorage.getItem(HIDDEN_KEY) === '1'; } catch { /* unavailable */ }

		function ensureHost() {
			if (host && document.contains(host)) return;
			host = document.createElement('div');
			host.setAttribute('data-cc', 'floating');
			const shadow = host.attachShadow({ mode: 'closed' });
			const style = document.createElement('style');
			style.textContent = [
				':host{position:fixed;right:12px;bottom:12px;z-index:40;max-width:200px}',
				'@media (max-width:1399px){:host{display:none}}',
				'.pill{display:flex;align-items:center;font:12px/1.4 system-ui,sans-serif;background:#fff;color:#4f4c42;',
				'border:1px solid #ddd6c4;border-radius:999px;font-variant-numeric:tabular-nums}',
				'button{font:inherit;color:inherit;background:none;border:0;border-radius:999px;cursor:pointer;min-height:26px}',
				'.text{padding:4px 2px 4px 12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
				'.close{flex:none;min-width:26px;padding:0}',
				'button:hover{color:#a34a2c}',
				'button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}',
				':host([data-theme="dark"]) .pill{background:#262521;color:#c9c4b6;border-color:#5a564a}',
				':host([data-theme="dark"]) button:hover{color:#e08a6d}',
				'@media (forced-colors:active){.pill{background:Canvas;border-color:ButtonText}button{color:ButtonText}button:focus-visible{outline-color:Highlight}}',
				'@media print{:host{display:none}}'
			].join('');
			textEl = document.createElement('button');
			textEl.type = 'button';
			textEl.className = 'text';
			textEl.addEventListener('click', () => { if (onRetry) onRetry(); });
			shadow.appendChild(style);
			closeEl = document.createElement('button');
			closeEl.type = 'button';
			closeEl.className = 'close';
			closeEl.textContent = '\u00d7';
			closeEl.addEventListener('click', () => {
				dismissed = true;
				try { globalThis.sessionStorage.setItem(HIDDEN_KEY, '1'); } catch { /* unavailable */ }
				hide();
			});
			pill = document.createElement('div');
			pill.className = 'pill';
			pill.appendChild(textEl);
			pill.appendChild(closeEl);
			shadow.appendChild(pill);
			document.body.appendChild(host);
		}

		function hide() {
			if (host) host.style.display = 'none';
			if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
		}

		return {
			/** `lang` is ours: the host page may be in another language. */
			show(text, title = 'Claude Counter', lang = '') {
				if (dismissed) return;
				ensureHost();
				if (lang) host.setAttribute('lang', lang);
				closeEl.title = hideLabel();
				closeEl.setAttribute('aria-label', hideLabel());
				// On the wrapper: the button's own name already says it.
				if (title) { pill.title = title; action = title; }
				if (text) setPillText(text);
				host.style.display = '';
				if (onRetry && !retryTimer) {
					retryTimer = setInterval(() => { try { onRetry(); } catch { /* retry again next round */ } }, retryMs);
				}
			},
			update(text) {
				if (host && host.style.display !== 'none' && text) setPillText(text);
			},
			/** Follow claude.ai's theme, not the OS one. */
			setDark(isDark) {
				if (host) host.setAttribute('data-theme', isDark ? 'dark' : 'light');
			},
			hide,
			isVisible() {
				return !!host && document.contains(host) && host.style.display !== 'none';
			}
		};
	}

	CC.floating = { createFloatingPill };
})();
