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
				'.pill{font:12px/1.4 system-ui,sans-serif;background:rgba(20,20,19,.92);color:#faf9f5;',
				'border:1px solid rgba(250,249,245,.14);border-radius:999px;padding:7px 14px;font-variant-numeric:tabular-nums;',
				'box-shadow:0 8px 28px rgba(0,0,0,.28);cursor:pointer;white-space:nowrap}',
				'.pill:hover{border-color:rgba(250,249,245,.6)}',
				'.pill:focus-visible{outline:2.5px solid #faf9f5;outline-offset:2px;box-shadow:0 0 0 6px #141413}'
			].join('');
			textEl = document.createElement('button');
			textEl.type = 'button';
			textEl.className = 'pill';
			textEl.addEventListener('click', () => { if (onRetry) onRetry(); });
			shadow.appendChild(style);
			shadow.appendChild(textEl);
			document.body.appendChild(host);
		}

		return {
			show(text, title) {
				ensureHost();
				if (title) textEl.title = title;
				if (text) textEl.textContent = text;
				host.style.display = '';
				if (onRetry && !retryTimer) {
					retryTimer = setInterval(() => { try { onRetry(); } catch { /* retry again next round */ } }, retryMs);
				}
			},
			update(text) {
				if (host && host.style.display !== 'none' && text) textEl.textContent = text;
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
