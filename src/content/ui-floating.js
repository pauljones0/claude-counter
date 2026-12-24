/**
 * @file ui-floating.js — Floating fallback pill (closed Shadow DOM).
 *
 * Last resort of the selector cascade: when no composer/header anchor
 * matches (claude.ai layout change), usage still shows in a small
 * fixed pill instead of vanishing. Closed shadow root so page CSS
 * cannot restyle it and our styles cannot leak out; host carries
 * data-cc so the shared MutationObserver ignores it. While visible
 * it retries anchoring every 30s via the onRetry callback and hides
 * itself once the real UI attaches.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	function createFloatingPill({ onRetry = null, retryMs = 30000 } = {}) {
		let host = null;
		let textEl = null;
		let retryTimer = null;

		function ensureHost() {
			if (host && document.contains(host)) return;
			host = document.createElement('div');
			host.setAttribute('data-cc', 'floating');
			const shadow = host.attachShadow({ mode: 'closed' });
			const style = document.createElement('style');
			style.textContent = [
				':host{position:fixed;right:12px;bottom:12px;z-index:2147483000}',
				'.pill{font:12px/1.4 system-ui,sans-serif;background:#fff;color:#201f1c;',
				'border:1px solid #ddd6c4;border-radius:999px;padding:7px 14px;font-variant-numeric:tabular-nums;',
				'box-shadow:0 6px 20px rgba(0,0,0,.14);cursor:pointer;white-space:nowrap}',
				'.pill:hover{border-color:#a34a2c}',
				'.pill:focus-visible{outline:2px solid #a34a2c;outline-offset:2px}',
				':host([data-theme="dark"]) .pill{background:#262521;color:#f3f0e8;border-color:#5a564a;box-shadow:0 6px 20px rgba(0,0,0,.4)}',
				':host([data-theme="dark"]) .pill:hover{border-color:#e08a6d}',
				':host([data-theme="dark"]) .pill:focus-visible{outline-color:#e08a6d}'
			].join('');
			textEl = document.createElement('button');
			textEl.type = 'button';
			textEl.className = 'pill';
			textEl.title = 'Claude Counter (floating fallback — composer anchor not found; click to retry)';
			textEl.addEventListener('click', () => { if (onRetry) onRetry(); });
			shadow.appendChild(style);
			shadow.appendChild(textEl);
			document.body.appendChild(host);
		}

		return {
			show(text) {
				ensureHost();
				if (text) textEl.textContent = text;
				host.style.display = '';
				if (onRetry && !retryTimer) {
					retryTimer = setInterval(() => { try { onRetry(); } catch { /* retry again next round */ } }, retryMs);
				}
			},
			update(text) {
				if (host && host.style.display !== 'none' && text) textEl.textContent = text;
			},
			/** Follow claude.ai's theme, not the OS one. */
			setDark(isDark) {
				if (host) host.setAttribute('data-theme', isDark ? 'dark' : 'light');
			},
			hide() {
				if (host) host.style.display = 'none';
				if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
			},
			isVisible() {
				return !!host && document.contains(host) && host.style.display !== 'none';
			}
		};
	}

	CC.floating = { createFloatingPill };
})();
