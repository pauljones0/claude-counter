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
 * message column; on narrower ones, or with a side panel open there, the
 * pill would sit on something in use, so it stays away and the toolbar
 * badge remains.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const HIDDEN_KEY = 'cc-pill-hidden';
	const PANELS = 'aside, [role="complementary"], [role="dialog"], form, fieldset, button, a, input, textarea, iframe';

	/** Shown again up to once a second while a page streams: equal writes
	 * would dirty the layout that cornerIsFree() then has to read. */
	function setAttr(el, name, value) {
		if (el.getAttribute(name) !== value) el.setAttribute(name, value);
	}
	function setStyle(el, name, value) {
		if (el.style[name] !== value) el.style[name] = value;
	}

	/** Is the page empty under the pill? What lies there must be the page's
	 * own backdrop, reaching from the left third to the right edge; side
	 * panels and message text start or end elsewhere. */
	function cornerIsFree(host) {
		const box = host.getBoundingClientRect?.();
		if (!box?.width || !document.elementsFromPoint) return true;
		const { innerWidth } = globalThis;
		const y = (box.top + box.bottom) / 2;
		return [box.left + 2, box.right - 2].every((x) => {
			const under = document.elementsFromPoint(x, y).find((el) => el !== host);
			if (!under) return true;
			if (under.closest(PANELS)) return false;
			const { left, right } = under.getBoundingClientRect();
			return left < innerWidth / 3 && right > innerWidth - 32;
		});
	}

	/** How long the answer to a click that found nothing stays up. */
	const FAILED_NOTE_MS = 6000;

	/** `onRetry(clicked)` returns whether the real row is back. */
	function createFloatingPill({ onRetry = null, retryMs = 30000, hideLabel = () => 'Hide', failedLabel = () => '' } = {}) {
		let host = null;
		let textEl = null;
		let retryTimer = null;
		let closeEl = null;
		let pill = null;
		let action = ''; // what clicking the text does
		/** `level`: '' | 'low' (under 10% left) | 'limit'. */
		let usage = ['', '']; // [text, level] last asked for
		let failedTimer = null; // set while the failure note is up
		const paint = (text, level) => {
			setAttr(host, 'data-level', level);
			if (textEl.textContent !== text) textEl.textContent = text;
			setAttr(textEl, 'aria-label', action ? `${text}. ${action}` : text);
		};
		const setPillText = (text, level) => {
			usage = [text, level];
			if (!failedTimer) paint(text, level);
		};
		const clearFailed = () => {
			if (!failedTimer) return;
			clearTimeout(failedTimer);
			failedTimer = null;
			paint(...usage);
		};
		/** Out of sight while something else is in the corner. Panels open
		 * and close, windows resize: asked on every show() and resize. */
		const yieldCorner = () => setStyle(host, 'visibility', cornerIsFree(host) ? '' : 'hidden');
		function retryNow() {
			if (!onRetry) return;
			let attached = false;
			try { attached = onRetry(true); } catch { /* same as not found */ }
			const note = attached ? '' : failedLabel();
			if (!note) return;
			clearTimeout(failedTimer);
			failedTimer = setTimeout(clearFailed, FAILED_NOTE_MS);
			paint(note, '');
			yieldCorner();
		}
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
				'border:1px solid #ddd6c4;border-radius:14px;font-variant-numeric:tabular-nums}',
				'button{font:inherit;color:inherit;background:none;border:0;border-radius:999px;cursor:pointer;min-height:26px}',
				'.text{padding:4px 2px 4px 12px;min-width:0;text-align:left;text-wrap:balance}',
				// Same rule as the row: red, and never by hue alone.
				':host(:is([data-level="low"],[data-level="limit"])) .text{color:#a3122f;font-weight:600}',
				':host([data-level="limit"]) .pill{border-color:#a3122f}',
				'.close{flex:none;min-width:26px;padding:0}',
				'button:hover{color:#a34a2c}',
				'button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}',
				':host([data-theme="dark"]) .pill{background:#262521;color:#c9c4b6;border-color:#5a564a}',
				':host([data-theme="dark"]) button:hover{color:#e08a6d}',
				':host([data-theme="dark"]:is([data-level="low"],[data-level="limit"])) .text{color:#ff8092}',
				':host([data-theme="dark"][data-level="limit"]) .pill{border-color:#ff8092}',
				'@media (prefers-contrast:more){.pill{color:#201f1c;border-color:currentColor}:host([data-theme="dark"]) .pill{color:#f3f0e8;border-color:currentColor}}',
				'@media (forced-colors:active){.pill{background:Canvas;border-color:ButtonText}button{color:ButtonText}button:focus-visible{outline-color:Highlight}}',
				'@media print{:host{display:none}}'
			].join('');
			textEl = document.createElement('button');
			textEl.type = 'button';
			textEl.className = 'text';
			textEl.addEventListener('click', retryNow);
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
			if (host) setStyle(host, 'display', 'none');
			clearFailed();
			globalThis.removeEventListener?.('resize', yieldCorner);
			if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
		}

		return {
			/** `lang` is ours: the host page may be in another language. */
			show(text, title = 'Claude Counter', lang = '', level = '') {
				if (dismissed) return;
				ensureHost();
				if (lang) setAttr(host, 'lang', lang);
				const label = hideLabel();
				setAttr(closeEl, 'title', label);
				setAttr(closeEl, 'aria-label', label);
				// On the wrapper: the button's own name already says it.
				if (title) { setAttr(pill, 'title', title); action = title; }
				if (text) setPillText(text, level);
				setStyle(host, 'display', '');
				yieldCorner();
				globalThis.addEventListener?.('resize', yieldCorner); // the same listener is added once
				if (onRetry && !retryTimer) {
					// Anchoring reads computed styles: not worth it unseen.
					retryTimer = setInterval(() => {
						if (document.hidden) return;
						try { onRetry(); } catch { /* retry again next round */ }
					}, retryMs);
				}
			},
			update(text, level = '') {
				if (host && host.style.display !== 'none' && text) setPillText(text, level);
			},
			/** Follow claude.ai's theme, not the OS one. */
			setDark(isDark) {
				if (host) setAttr(host, 'data-theme', isDark ? 'dark' : 'light');
			},
			hide,
			isVisible() {
				return !!host && document.contains(host) && host.style.display !== 'none';
			}
		};
	}

	CC.floating = { createFloatingPill };
})();
