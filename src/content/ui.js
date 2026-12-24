/**
 * @file ui.js — All DOM creation and rendering for Claude Counter.
 *
 * Creates and manages two UI regions injected into claude.ai:
 *
 *   1. Header row (next to chat menu): shows "~N tokens" with a mini
 *      context-length bar, plus a "cached for M:SS" countdown timer.
 *
 *   2. Usage row (below the composer toolbar): plain "% left" for the
 *      session (5h) and weekly (7d) windows, severity-coloured bars,
 *      binding window bold, plain pace verdict, refresh button.
 *      Precise used/reset numbers live in the tooltips.
 *
 * The class is theme-aware — it watches <html data-mode="dark|light">
 * and updates bar colors accordingly. All elements use claude.ai's own
 * Tailwind utility classes where possible for visual consistency.
 *
 * Tooltips appear on hover, focus, or long-press (touch) to explain
 * what each metric means. The pointer can move onto them, and Escape
 * closes them wherever the focus is.
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	/** Drafts below this size get no in-page preview (noise). */
	const DRAFT_PREVIEW_MIN_TOKENS = 200;

	/**
	 * Format a duration in seconds as "M:SS".
	 * @param {number} totalSeconds
	 * @returns {string}
	 */
	function formatSeconds(totalSeconds) {
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		return `${minutes}:${String(seconds).padStart(2, '0')}`;
	}

	/** Write text/title only when changed: equal writes still dirty the DOM. */
	function setText(el, text) {
		if (el.textContent === text) return false;
		el.textContent = text;
		return true;
	}
	function setWidth(el, pct) {
		const width = `${Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10}%`;
		if (el.style.width !== width) el.style.width = width;
	}
	function setTitle(el, title) {
		if (el.title !== title) el.title = title;
	}

	let tooltipSeq = 0;
	function setupTooltip(element, tooltip, { topOffset = 10 } = {}) {
		if (!element || !tooltip) return;
		if (element.hasAttribute('data-tooltip-setup')) return;
		element.setAttribute('data-tooltip-setup', 'true');
		element.classList.add('cc-tooltipTrigger');

		let pressTimer;
		let hideTimer;

		// Keyboard and screen-reader users get the same text on focus.
		tooltip.id = tooltip.id || `cc-tooltip-${++tooltipSeq}`;
		element.setAttribute('aria-describedby', tooltip.id);

		let onKey;
		const show = () => {
			clearTimeout(hideTimer);
			document.addEventListener?.('keydown', onKey, true);
			const rect = element.getBoundingClientRect();
			tooltip.style.visibility = 'visible';
			tooltip.style.opacity = '1';
			const tipRect = tooltip.getBoundingClientRect();

			let left = rect.left + rect.width / 2;
			if (left + tipRect.width / 2 > window.innerWidth) left = window.innerWidth - tipRect.width / 2 - 10;
			if (left - tipRect.width / 2 < 0) left = tipRect.width / 2 + 10;

			let top = rect.top - tipRect.height - topOffset;
			if (top < 10) top = rect.bottom + 10;

			tooltip.style.left = `${left}px`;
			tooltip.style.top = `${top}px`;
			tooltip.style.transform = 'translateX(-50%)';
		};

		const hide = () => {
			tooltip.style.opacity = '0';
			tooltip.style.visibility = 'hidden';
			clearTimeout(hideTimer);
			document.removeEventListener?.('keydown', onKey, true);
		};
		onKey = (e) => { if (e.key === 'Escape') hide(); };
		// Time to cross the gap between the trigger and its tooltip.
		const hideSoon = (e) => {
			if (e.pointerType !== 'mouse') return;
			clearTimeout(hideTimer);
			hideTimer = setTimeout(hide, 200);
		};

		element.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch' || e.pointerType === 'pen') {
				pressTimer = setTimeout(() => {
					show();
					hideTimer = setTimeout(hide, 3000);
				}, 500);
			}
		});

		element.addEventListener('pointerup', () => clearTimeout(pressTimer));
		element.addEventListener('pointercancel', () => {
			clearTimeout(pressTimer);
			hide();
		});

		element.addEventListener('pointerenter', (e) => {
			if (e.pointerType === 'mouse') show();
		});

		element.addEventListener('pointerleave', hideSoon);
		tooltip.addEventListener('pointerenter', () => clearTimeout(hideTimer));
		tooltip.addEventListener('pointerleave', hideSoon);

		element.addEventListener('focus', show);
		element.addEventListener('blur', hide);
		element.addEventListener('keydown', onKey);
		if (!element.hasAttribute('tabindex') && element.tabIndex < 0) {
			element.tabIndex = 0;
		}
	}

	function makeTooltip(text) {
		const tip = document.createElement('div');
		tip.className = 'bg-bg-500 text-text-000 cc-tooltip';
		tip.setAttribute('data-cc', 'tooltip');
		tip.setAttribute('role', 'tooltip');
		tip.textContent = text;
		document.body.appendChild(tip);
		return tip;
	}

	function initProgressbar(bar) {
		bar.setAttribute('role', 'progressbar');
		bar.setAttribute('aria-valuemin', '0');
		bar.setAttribute('aria-valuemax', '100');
	}

	class CounterUI {
		constructor({ onUsageRefresh } = {}) {
			this.onUsageRefresh = onUsageRefresh || null;

			this.headerContainer = null;
			this.headerDisplay = null;
			this.lengthGroup = null;
			this.lengthDisplay = null;
			this.cachedDisplay = null;
			this.lengthBar = null;
			this.lengthTooltip = null;
			this.lastCachedUntilMs = null;
			this.pendingCache = false;
			this.cachePenaltyText = '';

			this.usageLine = null;
			this.sessionUsageSpan = null;
			this.weeklyUsageSpan = null;
			this.sessionBar = null;
			this.sessionBarFill = null;
			this.weeklyBar = null;
			this.weeklyBarFill = null;
			this.refreshingUsage = false;
			this.settings = CC.shared ? CC.shared.normalizeSettings(null) : null;
			this.usageUpdatedAtMs = null;
			this.staleSpan = null;
			this.sponsoredLine = null;
			this.lastUsage = null;
			this.onSponsoredDismiss = null;
			this.onExportConversation = null;
			this.paceSpan = null;
			this.preSendSpan = null;
			this.lastPreSend = null;
			this.exportButton = null;
			this.hasConversation = false;

			this._chromeApplied = new WeakMap(); // element -> theme last written
			this._headerKey = null;
		}

		_locale() {
			return CC.shared?.resolveLocale
				? CC.shared.resolveLocale(globalThis.navigator?.language, this.settings?.language) : 'en';
		}

		_t(key, vars) {
			return CC.shared?.tf ? CC.shared.tf(key, this._locale(), vars) : key;
		}

		/** "27% left", or "73% used" when that is the chosen display. */
		_pct(usedPct) {
			const used = Math.max(0, Math.min(100, usedPct));
			return this.settings?.usageDisplay === 'used'
				? this._t('pctUsed', { n: Math.round(used) }) : this._t('pctLeft', { n: Math.round(100 - used) });
		}

		/** Static labels; re-run when the language setting changes. */
		_applyLabels() {
			const locale = this._locale();
			// Our language can differ from claude.ai's own page language.
			for (const el of [this.headerContainer, this.usageLine, this.lengthTooltip,
				this.cacheTooltip, this.sessionTooltip, this.weeklyTooltip, this.bucketTooltip, this.liveSpan]) {
				el?.setAttribute('lang', locale);
			}
			this.exportButton.title = this._t('exportConversation');
			this.exportButton.setAttribute('aria-label', this._t('exportConversation'));
			this.usageLine.setAttribute('aria-label', this._t('usageAria'));
			this.refreshButton.title = this._t('refreshUsage');
			this.refreshButton.setAttribute('aria-label', this._t('refreshUsage'));
			for (const el of [this.sessionGroup, this.sessionBar]) el.setAttribute('aria-label', this._t('inpageSession'));
			for (const el of [this.weeklyGroup, this.weeklyBar]) el.setAttribute('aria-label', this._t('inpageWeekly'));
			this.cacheTooltip.textContent = this._t('cacheTip');
			this.lengthTooltip.textContent = `${this._t('tokensTip')}\n${this._t('tokensTipCompaction')}`;
		}

		getProgressChrome() {
			const root = document.documentElement;
			const mode = root.dataset?.mode;
			const isDark = mode === 'dark' ? true
				: mode === 'light' ? false
				: root.classList?.contains('dark')
					|| !!globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;

			return {
				isDark,
				strokeColor: isDark ? CC.COLORS.PROGRESS_OUTLINE_DARK : CC.COLORS.PROGRESS_OUTLINE_LIGHT,
				fillColor: isDark ? CC.COLORS.PROGRESS_FILL_DARK : CC.COLORS.PROGRESS_FILL_LIGHT,
				boldColor: isDark ? CC.COLORS.BOLD_DARK : CC.COLORS.BOLD_LIGHT,
				sevOk: isDark ? CC.COLORS.SEV_OK_DARK : CC.COLORS.SEV_OK_LIGHT,
				sevWatch: isDark ? CC.COLORS.SEV_WATCH_DARK : CC.COLORS.SEV_WATCH_LIGHT,
				sevRisk: isDark ? CC.COLORS.SEV_RISK_DARK : CC.COLORS.SEV_RISK_LIGHT
			};
		}

		refreshProgressChrome() {
			const chrome = this.getProgressChrome();
			const { strokeColor, fillColor } = chrome;

			const applyBarChrome = (bar, { fillWarn, quiet } = {}) => {
				if (!bar || this._chromeApplied.get(bar) === chrome.isDark) return;
				this._chromeApplied.set(bar, chrome.isDark);
				if (quiet) bar.style.setProperty('--cc-quiet', quiet);
				bar.style.setProperty('--cc-stroke', strokeColor);
				bar.style.setProperty('--cc-fill', fillColor);
				bar.style.setProperty('--cc-fill-warn', fillWarn ?? fillColor);
				bar.style.setProperty('--cc-sev-ok', chrome.sevOk);
				bar.style.setProperty('--cc-sev-watch', chrome.sevWatch);
				bar.style.setProperty('--cc-sev-risk', chrome.sevRisk);
			};
			if (this.usageLine && this._chromeApplied.get(this.usageLine) !== chrome.isDark) {
				this._chromeApplied.set(this.usageLine, chrome.isDark);
				this.usageLine.style.setProperty('--cc-ok-text', chrome.isDark ? '#9cc7a6' : '#38603f');
				this.usageLine.style.setProperty('--cc-risk-text', chrome.isDark ? '#f08a80' : '#b3261e');
				this.usageLine.style.setProperty('--cc-watch-text', chrome.isDark ? '#e0a458' : '#8a5a00');
			}

			applyBarChrome(this.lengthBar, { fillWarn: fillColor, quiet: chrome.boldColor });
			applyBarChrome(this.sessionBar, { fillWarn: CC.COLORS.RED_WARNING, quiet: chrome.boldColor });
			applyBarChrome(this.weeklyBar, { fillWarn: CC.COLORS.RED_WARNING, quiet: chrome.boldColor });
			applyBarChrome(this.bucketBar, { fillWarn: CC.COLORS.RED_WARNING, quiet: chrome.boldColor });
			this.floating?.setDark(chrome.isDark);
		}

		initialize() {
			// Header container (tokens + cache timer)
			this.headerContainer = document.createElement('div');
			this.headerContainer.className = 'text-text-500 text-xs !px-1 cc-header';
			this.headerContainer.setAttribute('data-cc', 'header');

			this.headerDisplay = document.createElement('span');
			this.headerDisplay.className = 'cc-headerItem';

			this.lengthGroup = document.createElement('span');
			this.lengthDisplay = document.createElement('span');
			this.cachedDisplay = document.createElement('span');
			this.cacheTimeSpan = null; // reference to inner time span

			this.lengthGroup.appendChild(this.lengthDisplay);
			this.headerDisplay.appendChild(this.lengthGroup);

			this.exportButton = document.createElement('button');
			this.exportButton.type = 'button';
			this.exportButton.className = 'cc-exportButton cc-hidden';
			this.exportButton.textContent = '↓ MD';
			this.exportButton.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this.onExportConversation) this.onExportConversation();
			});

			// Usage line (session + weekly)
			this._initUsageLine();

			this._setupTooltips();
			this._applyLabels();
			this._observeDom();
		}

		/**
		 * Shared, throttled DOM watching (dom-watch.js) for
		 * theme + re-attach. Watches document.body: header and composer
		 * have no smaller common ancestor that survives navigation, and
		 * while a check is queued every further batch is skipped, so the
		 * scope costs nothing extra. Checks run at most once per second.
		 * When no anchor matches, the floating pill shows and retries
		 * every 30s.
		 */
		_observeDom() {
			if (!CC.domWatch) return;
			CC.domWatch.observe(document.documentElement,
				{ attributes: true, attributeFilter: ['data-mode', 'class'] },
				() => this.refreshProgressChrome());
			this.ensureDomScope();
		}

		/** An observer on a replaced body never fires again (and pins the
		 * old tree in memory), so move it along. */
		ensureDomScope() {
			if (!CC.domWatch || this._domScope === document.body) return;
			this._unobserveDom?.();
			this._domScope = document.body;
			if (!document.contains(this.liveSpan)) document.body.appendChild(this.liveSpan);
			this._unobserveDom = CC.domWatch.observe(document.body,
				{ childList: true, subtree: true },
				() => this._checkAttached(),
				{ anchorSearch: true });
		}

		_checkAttached() {
			const usageMissing = this.usageLine && this.lastUsage && !document.contains(this.usageLine);
			const headerMissing = this.hasConversation && !document.contains(this.headerContainer);
			if (!usageMissing && !headerMissing) {
				this.floating?.hide();
				return;
			}
			// Only what is missing: re-anchoring the usage row reads
			// computed styles, too costly to repeat for a lost header.
			if (headerMissing) this.attachHeader();
			if (!usageMissing || this.attachUsageLine()) this.floating?.hide();
			else this._showFloating();
		}

		_showFloating() {
			if (!CC.floating) return;
			// Bars turned off, or nothing to say: no pill either.
			const text = this._floatingText();
			if (!text || this.settings?.showUsageBars === false) {
				this.floating?.hide();
				return;
			}
			if (!this.floating) {
				this.floating = CC.floating.createFloatingPill({
					onRetry: () => { if (this.attach()) this.floating.hide(); },
					hideLabel: () => this._t('pillHide')
				});
			}
			this.floating.show(text, CC.shared?.t ? `Claude Counter: ${CC.shared.t('pillRetry', this._locale())}` : this._t('floatingTip'));
			if (globalThis.document) this.floating.setDark(this.getProgressChrome().isDark);
		}

		_floatingText() {
			const bits = [];
			const locale = this._locale();
			for (const [key, label] of [['five_hour', 'inpageSession'], ['seven_day', 'inpageWeekly']]) {
				const pct = this.lastUsage?.[key]?.utilization;
				if (typeof pct !== 'number' || !CC.shared?.tf) continue;
				bits.push(`${CC.shared.t(label, locale)} ${this._pct(pct)}`);
			}
			const cap = CC.shared?.bindingBucket?.(this.lastUsage);
			if (cap) bits.push(`${cap.label} ${this._pct(cap.pct)}`);
			return bits.length ? `Claude · ${bits.join(' · ')}` : '';
		}

		_initUsageLine() {
			this.usageLine = document.createElement('div');
			this.usageLine.className =
				'text-text-400 text-[12px] cc-usageRow cc-hidden flex flex-row items-center gap-3 w-full';
			this.usageLine.setAttribute('data-cc', 'usage');
			this.usageLine.setAttribute('role', 'group');

			this.sessionUsageSpan = document.createElement('span');
			this.sessionUsageSpan.className = 'cc-usageText';

			this.sessionBar = document.createElement('div');
			this.sessionBar.className = 'cc-bar cc-bar--usage';
			initProgressbar(this.sessionBar);
			this.sessionBarFill = document.createElement('div');
			this.sessionBarFill.className = 'cc-bar__fill';
			this.sessionBar.appendChild(this.sessionBarFill);

			this.weeklyUsageSpan = document.createElement('span');
			this.weeklyUsageSpan.className = 'cc-usageText';

			this.weeklyBar = document.createElement('div');
			this.weeklyBar.className = 'cc-bar cc-bar--usage';
			initProgressbar(this.weeklyBar);
			this.weeklyBarFill = document.createElement('div');
			this.weeklyBarFill.className = 'cc-bar__fill';
			this.weeklyBar.appendChild(this.weeklyBarFill);

			this.sessionGroup = document.createElement('div');
			this.sessionGroup.setAttribute('role', 'group');
			this.sessionGroup.className = 'cc-usageGroup';
			this.sessionGroup.appendChild(this.sessionUsageSpan);
			this.sessionGroup.appendChild(this.sessionBar);

			this.weeklyGroup = document.createElement('div');
			this.weeklyGroup.setAttribute('role', 'group');
			this.weeklyGroup.className = 'cc-usageGroup cc-usageGroup--weekly';
			this.weeklyGroup.appendChild(this.weeklyUsageSpan);
			this.weeklyGroup.appendChild(this.weeklyBar);

			// A model cap that runs out first: same shape as the windows.
			this.bucketGroup = document.createElement('div');
			this.bucketGroup.setAttribute('role', 'group');
			this.bucketGroup.className = 'cc-usageGroup cc-hidden';
			this.bucketUsageSpan = document.createElement('span');
			this.bucketUsageSpan.className = 'cc-usageText';
			this.bucketBar = document.createElement('div');
			this.bucketBar.className = 'cc-bar cc-bar--usage';
			initProgressbar(this.bucketBar);
			this.bucketBarFill = document.createElement('div');
			this.bucketBarFill.className = 'cc-bar__fill';
			this.bucketBar.appendChild(this.bucketBarFill);
			this.bucketGroup.appendChild(this.bucketUsageSpan);
			this.bucketGroup.appendChild(this.bucketBar);

			this.bucketSpan = document.createElement('span');
			this.bucketSpan.className = 'cc-usageText cc-buckets cc-hidden';
			this.paceSpan = document.createElement('span');
			this.paceSpan.className = 'cc-usageText cc-pace cc-hidden';
			this.preSendSpan = document.createElement('span');
			this.preSendSpan.className = 'cc-usageText cc-presend cc-hidden';

			this.staleSpan = document.createElement('span');
			this.staleSpan.className = 'cc-usageText cc-stale cc-hidden';


			// Polite live region: refresh results and a limit getting
			// low, never the per-tick countdown text. Lives in the body, so
			// it still speaks while the usage row is hidden or detached.
			this.liveSpan = document.createElement('span');
			this.liveSpan.className = 'cc-srOnly';
			this.liveSpan.setAttribute('role', 'status');
			this.liveSpan.setAttribute('data-cc', 'live');
			document.body.appendChild(this.liveSpan);

			// The refresh control for keyboard and assistive tech; a mouse
			// click anywhere on the row is a shortcut for the same thing.
			this.refreshButton = document.createElement('button');
			this.refreshButton.type = 'button';
			this.refreshButton.className = 'cc-refresh';
			this.refreshButton.textContent = '\u21bb';
			this.refreshButton.addEventListener('click', (e) => {
				e.stopPropagation();
				this._refresh(this.refreshButton, 'cc-refreshing');
			});

			this.usageLine.appendChild(this.sessionGroup);
			this.usageLine.appendChild(this.weeklyGroup);
			this.usageLine.appendChild(this.bucketGroup);
			this.usageLine.appendChild(this.bucketSpan);
			this.usageLine.appendChild(this.paceSpan);
			this.usageLine.appendChild(this.preSendSpan);
			this.usageLine.appendChild(this.staleSpan);
			this.usageLine.appendChild(this.refreshButton);

			this.refreshProgressChrome();

			this.usageLine.addEventListener('click', () => this._refresh(this.usageLine, 'cc-usageRow--dim'));
		}

		async _refresh(busyEl, busyClass) {
			if (!this.onUsageRefresh || this.refreshingUsage) return;
			this.refreshingUsage = true;
			busyEl.classList.add(busyClass);
			const before = this.usageUpdatedAtMs;
			this.liveSpan.textContent = this._t('refreshing');
			let ok = true;
			try {
				ok = (await this.onUsageRefresh()) !== false;
			} catch {
				ok = false;
			} finally {
				busyEl.classList.remove(busyClass);
				this.refreshingUsage = false;
				this.liveSpan.textContent = [!ok && this.usageUpdatedAtMs === before && this.lastUsage
					? this._t('oldNumbers', { age: CC.shared.formatAge(before, Date.now(), this._locale()) }) : '',
				this._usageSummary()].filter(Boolean).join('. ');
			}
		}

		_usageSummary() {
			const bits = [];
			for (const [key, name] of [['five_hour', 'inpageSession'], ['seven_day', 'inpageWeekly']]) {
				const pct = this.lastUsage?.[key]?.utilization;
				if (typeof pct === 'number') bits.push(`${this._t(name)} ${this._pct(pct)}`);
			}
			const cap = CC.shared?.bindingBucket?.(this.lastUsage);
			if (cap) bits.push(`${this._capName(cap)} ${this._pct(cap.pct)}`);
			return bits.join(', ');
		}

		/** "Opus weekly" */
		_capName(cap) {
			return `${cap.label} ${this._t(cap.window === 'session' ? 'windowSession' : 'windowWeekly')}`;
		}

		_setupTooltips() {
			// Text comes from _applyLabels() / setUsage().
			this.lengthTooltip = makeTooltip('');
			this.lengthGroup.setAttribute('role', 'group');
			this.cachedDisplay.setAttribute('role', 'group');
			setupTooltip(
				this.lengthGroup,
				this.lengthTooltip,
				{ topOffset: 8 }
			);

			setupTooltip(
				this.cachedDisplay,
				(this.cacheTooltip = makeTooltip('')),
				{ topOffset: 8 }
			);

			this.sessionTooltip = makeTooltip('');
			setupTooltip(this.sessionGroup, this.sessionTooltip, { topOffset: 8 });
			this.weeklyTooltip = makeTooltip('');
			setupTooltip(this.weeklyGroup, this.weeklyTooltip, { topOffset: 8 });
			this.bucketTooltip = makeTooltip('');
			setupTooltip(this.bucketGroup, this.bucketTooltip, { topOffset: 8 });
		}

		applySettings(settings) {
			const before = this._locale();
			if (CC.shared) this.settings = CC.shared.normalizeSettings(settings);
			if (this._locale() !== before) {
				this._applyLabels();
				if (this.lastMetrics) this.setConversationMetrics(this.lastMetrics);
			}
			this._renderHeader();
			this._renderSponsored();
			this.setPreSend(this.lastPreSend);
			if (this.usageLine && this.settings && !this.settings.showUsageBars) {
				this.usageLine.classList.add('cc-hidden');
				this.floating?.hide();
			} else if (this.lastUsage) {
				this.setUsage(this.lastUsage, this.usageUpdatedAtMs);
			}
		}

		_renderSponsored() {
			if (!CC.shared?.SPONSORED?.enabled) return;
			const show = CC.shared.shouldShowSponsored(this.lastUsage, this.settings);
			if (!this.sponsoredLine) {
				if (!show || !this.usageLine) return;
				this.sponsoredLine = document.createElement('span');
				this.sponsoredLine.className = 'cc-usageText cc-sponsored cc-hidden';
				this.usageLine.insertBefore(this.sponsoredLine, this.refreshButton);
			}
			this.sponsoredLine.classList.toggle('cc-hidden', !show);
			if (!show) return;
			this.sponsoredLine.replaceChildren();
			const label = document.createElement('span');
			label.textContent = `${this._t('sponsoredLabel')}: `;
			this.sponsoredLine.appendChild(label);
			this.sponsoredLine.appendChild(document.createTextNode(CC.shared.sponsoredText()));
			const dismiss = document.createElement('button');
			dismiss.type = 'button';
			dismiss.className = 'cc-sponsoredDismiss';
			dismiss.textContent = '\u00d7';
			dismiss.title = this._t('sponsoredHide');
			dismiss.setAttribute('aria-label', this._t('sponsoredHide'));
			dismiss.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this.onSponsoredDismiss) this.onSponsoredDismiss();
			});
			this.sponsoredLine.appendChild(dismiss);
		}

		_renderPace() {
			if (!this.paceSpan || !CC.shared) return;
			// tick() calls this every second/minute; pace text only
			// changes with usage or the minute. Skip recompute+DOM
			// writes when neither moved.
			const paceKey = this.lastUsage
				? [this._locale(), Math.floor(Date.now() / 60000), this.lastUsage.five_hour?.utilization,
					this.lastUsage.seven_day?.utilization, this.lastUsage.five_hour?.resets_at,
					this.lastUsage.seven_day?.resets_at, this.settings?.showPace,
					(this.lastUsage.buckets || []).map((b) => `${b?.key}:${b?.pct}:${b?.resets_at}`).join(',')].join('|')
				: 'none';
			if (paceKey === this._paceKey) return;
			this._paceKey = paceKey;
			const show = this.lastUsage && (!this.settings || this.settings.showPace !== false);
			if (!show) { this.paceSpan.classList.add('cc-hidden'); return; }
			const pace = CC.shared.paceForecast(this.lastUsage);
			// Show the binding window's pace: whichever is closer to cap.
			const binding = CC.shared.bindingUsage(this.lastUsage);
			// A binding model cap is paced on its own numbers; borrowing
			// the weekly window's verdict could say "On track" beside a
			// cap that is about to run out.
			const bucket = CC.shared.bindingBucket ? CC.shared.bindingBucket(this.lastUsage) : null;
			const bucketPace = bucket ? CC.shared.paceForWindow({
				utilization: bucket.pct, resets_at: bucket.resets_at,
				window_hours: bucket.window_hours || (bucket.window === 'session' ? 5 : 168)
			}) : null;
			const chosen = bucketPace || (binding ? (pace[binding.key] || pace.seven_day || pace.five_hour) : null);
			// Plain verdict + shape.
			const verdict = chosen && CC.shared.paceVerdict ? CC.shared.paceVerdict(chosen) : null;
			// Warnings only, like the popup: while people work, silence
			// means it lasts until the reset.
			const warn = verdict?.key === 'burning' || verdict?.key === 'limit';
			const bits = warn ? [`${verdict.shape} ${this._paceLabel(verdict, chosen)}`] : [];
			// Working-hours / peak heuristics live in popup Details.
			this.paceSpan.textContent = bits.join(' · ');
			this.paceSpan.classList.toggle('cc-hidden', !bits.length);
			const severity = chosen && CC.shared.severityFor ? CC.shared.severityFor(chosen.pct, chosen) : null;
			for (const state of ['ok', 'watch', 'risk', 'limit']) {
				this.paceSpan.classList.toggle(`cc-pace--${state}`, severity === state);
			}
		}

		/** Localized twin of paceVerdict().label, warnings only. */
		_paceLabel(verdict, pace) {
			if (verdict.key === 'limit') return this._t('limitReached');
			const fmt = CC.shared.formatDurationMs;
			return pace.etaToLimitMs
				? this._t('paceBurningEta', { eta: fmt(Math.max(0, pace.etaToLimitMs - Date.now()), this._locale()) })
				: this._t('paceBurning');
		}

		/** The extension was updated under this page: saving and settings
		 * are cut off until the tab reloads. */
		setReloadNeeded() {
			this.reloadNeeded = true;
			this._renderStale();
		}

		_renderStale() {
			if (!this.staleSpan || !CC.shared) return;
			if (this.reloadNeeded) {
				this.staleSpan.classList.remove('cc-hidden');
				setText(this.staleSpan, this._t('reloadTab'));
				return;
			}
			const stale = this.lastUsage && CC.shared.isStale(this.usageUpdatedAtMs);
			this.staleSpan.classList.toggle('cc-hidden', !stale);
			if (stale) {
				setText(this.staleSpan, this._t('oldNumbers', { age: CC.shared.formatAge(this.usageUpdatedAtMs, Date.now(), this._locale()) }));
			}
		}

		setPreSend(forecast) {
			this.lastPreSend = forecast || null;
			if (!this.preSendSpan) return;
			const warn = forecast && ((forecast.session && forecast.session.fits === false) ||
				(forecast.weekly && forecast.weekly.fits === false) || forecast.bucket?.fits === false);
			const size = forecast ? (forecast.draftTokens || 0) + (forecast.attachmentTokens || 0) : 0;
			const show = !!forecast && (warn || size >= DRAFT_PREVIEW_MIN_TOKENS)
				&& (!this.settings || this.settings.showPreSendForecast !== false);
			const over = !warn ? null : [forecast.session, forecast.weekly, forecast.bucket].find((w) => w?.fits === false);
			const cost = forecast?.session || forecast?.weekly;
			const warnText = over ? this._t('preSendWarn', {
				window: over === forecast.bucket ? this._capName(over)
					: this._t(over === forecast.session ? 'windowSession' : 'windowWeekly'),
				pct: Math.round(over.pct)
			}) : '';
			const locale = this._locale();
			const n = size.toLocaleString(locale);
			const preview = cost ? this._t('draftPreviewCost', {
				n, pct: cost.pct.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
				window: this._t(cost.window === 'session' ? 'windowSession' : 'windowWeekly')
			}) : this._t('draftPreview', { n });
			setText(this.preSendSpan, !show ? '' : warn ? warnText : preview);
			setTitle(this.preSendSpan, !show || warn || locale !== 'en' ? '' : forecast.label);
			// Spoken when the warning appears, not on every keystroke.
			const spoken = show && warn;
			if (spoken && !this._warnedDraft) this.liveSpan.textContent = warnText;
			this._warnedDraft = spoken;
			this.preSendSpan.classList.toggle('cc-hidden', !show);
			this.preSendSpan.classList.toggle('cc-pace--risk', !!warn);
		}

		attach() {
			const header = this.attachHeader();
			const usage = this.attachUsageLine();
			this.refreshProgressChrome();
			// The pill stands in for the usage row, so a header alone
			// does not replace it while there is usage to show.
			const attached = usage || (header && !this.lastUsage);
			if (attached) this.floating?.hide();
			return attached;
		}

		attachHeader() {
			const chatMenu = CC.queryFirst(CC.DOM.HEADER_ANCHORS);
			if (!chatMenu) return false;
			const anchor = chatMenu.closest(CC.DOM.CHAT_PROJECT_WRAPPER) || chatMenu.parentElement || chatMenu;
			if (!anchor) return false;
			if (anchor.nextElementSibling !== this.headerContainer) {
				anchor.after(this.headerContainer);
			}
			this._renderHeader();
			this.refreshProgressChrome();
			return true;
		}

		attachUsageLine() {
			if (!this.usageLine) return false;
			const modelSelector = CC.queryFirst(CC.DOM.USAGE_ANCHORS);
			if (!modelSelector) return false;
			const gridContainer = modelSelector.closest('[data-testid="chat-input-grid-container"]');
			const gridArea = modelSelector.closest('[data-testid="chat-input-grid-area"]');
			const findToolbarRow = (el, stopAt) => {
				let cur = el;
				while (cur && cur !== document.body) {
					if (stopAt && cur === stopAt) break;
					if (cur !== el && cur.nodeType === 1) {
						const style = window.getComputedStyle(cur);
						if (style.display === 'flex' && style.flexDirection === 'row') {
							const buttons = cur.querySelectorAll('button').length;
							if (buttons > 1) return cur;
						}
					}
					cur = cur.parentElement;
				}
				return null;
			};

			const toolbarRow =
				(gridContainer ? findToolbarRow(modelSelector, gridArea || gridContainer) : null) ||
				findToolbarRow(modelSelector) ||
				modelSelector.parentElement?.parentElement?.parentElement;
			if (!toolbarRow) return false;
			if (toolbarRow.nextElementSibling !== this.usageLine) {
				toolbarRow.after(this.usageLine);
			}
			this.refreshProgressChrome();
			return true;
		}

		setPendingCache(pending) {
			this.pendingCache = pending;
			this._paintCacheTime();
		}

		_paintCacheTime() {
			if (!this.cacheTimeSpan) return;
			const color = this.pendingCache ? '' : this.getProgressChrome().boldColor;
			if (color === this._cacheColor) return;
			this._cacheColor = color;
			this.cacheTimeSpan.style.color = color;
		}

		/** Context bar beside the token count; built once, then updated. */
		_miniBar() {
			if (this._mini) return this._mini;
			const bar = document.createElement('div');
			bar.className = 'cc-bar cc-bar--mini';
			// The token text and its tooltip already carry this value.
			bar.setAttribute('aria-hidden', 'true');
			const fill = document.createElement('div');
			fill.className = 'cc-bar__fill';
			bar.appendChild(fill);
			const wrap = document.createElement('span');
			wrap.className = 'inline-flex items-center';
			wrap.appendChild(bar);
			this._mini = { bar, fill, wrap, gap: document.createTextNode('\u00A0\u00A0') };
			return this._mini;
		}

		setConversationMetrics(metrics = {}) {
			this.lastMetrics = metrics;
			const { cachedUntil } = metrics;
			const locale = this._locale();
			const totalTokens = metrics.planningTokens ?? metrics.totalTokens;
			this.pendingCache = false;

			if (typeof totalTokens !== 'number') {
				this.hasConversation = false;
				this.lengthDisplay.textContent = '';
				this.cachedDisplay.textContent = '';
				this.cacheTimeSpan = null;
				this.lastCachedUntilMs = null;
				this._renderHeader();
				return;
			}

			this.hasConversation = true;
			const pct = Math.max(0, Math.min(100, (totalTokens / (metrics.contextLimit || CC.CONST.CONTEXT_LIMIT_TOKENS)) * 100));
			setText(this.lengthDisplay, CC.shared?.tokensLabel?.(metrics.calibrated, locale)
				|| `~${this._t('tokensExact', { n: totalTokens.toLocaleString(locale) })}`);
			// Full: hide the bar, the context is compacted by then.
			const isFull = pct >= 99.5;
			if (this.lengthTooltip && isFull) {
				setText(this.lengthTooltip, `${this._t('tokensTip')}\n${this._t('tokensTipCompaction')}`);
			} else if (this.lengthTooltip && metrics.composition) {
				const partKeys = { history: 'partHistory', tools: 'partTools', files: 'partFiles', project: 'partProject' };
				const lines = [
					this._t('contextOf', { pct: Math.round(metrics.composition.pct), limit: (metrics.contextLimit || 200000).toLocaleString(locale) }),
					metrics.composition.parts.map((x) => `${partKeys[x.key] ? this._t(partKeys[x.key]) : x.key} ${Math.round(x.pctOfUsed)}%`).join(' · '),
					metrics.turnsToFull ? this._t('turnsToFull', { low: metrics.turnsToFull.turnsP90, high: metrics.turnsToFull.turnsP50 }) : '',
					metrics.compaction?.compacted ? this._t('compactionDetected') : '',
					this._t('estimateTiers')
				];
				setText(this.lengthTooltip, lines.filter(Boolean).join('\n'));
			}

			const mini = this._miniBar();
			if (!isFull) setWidth(mini.fill, pct);
			const bar = isFull ? null : mini.bar;
			if (bar !== this.lengthBar) {
				this.lengthBar = bar;
				this.lengthDisplay.style.opacity = isFull ? '0.5' : '';
				this.lengthGroup.replaceChildren(this.lengthDisplay, ...(isFull ? [] : [mini.gap, mini.wrap]));
				this.refreshProgressChrome();
			}

			// Cache timer
			const now = Date.now();
			this.cachePenaltyText = metrics.cache?.penaltyUsd >= 0.05 ? ` ${this._t('coldCost', { amount: CC.shared.formatMoney(metrics.cache.penaltyUsd, 'USD', locale) })}` : '';
			if (typeof cachedUntil === 'number' && cachedUntil > now) {
				this.lastCachedUntilMs = cachedUntil;
				const secondsLeft = Math.max(0, Math.ceil((cachedUntil - now) / 1000));
				if (!this.cacheTimeSpan) {
					this._cacheLabel ??= document.createTextNode('');
					this._cachePenalty ??= document.createTextNode('');
					this._cacheColor = null;
					this.cacheTimeSpan = Object.assign(document.createElement('span'), { className: 'cc-cacheTime' });
					this.cachedDisplay.replaceChildren(this._cacheLabel, this.cacheTimeSpan, this._cachePenalty);
				}
				setText(this._cacheLabel, `${this._t('cachedFor')}\u00A0`);
				setText(this.cacheTimeSpan, formatSeconds(secondsLeft));
				setText(this._cachePenalty, this.cachePenaltyText);
				this._paintCacheTime();
			} else {
				this._showCacheExpired(typeof cachedUntil === 'number');
			}

			this._renderHeader();
		}

		/**
		 * Countdown over. Say so only where a cold re-read costs
		 * something noticeable; small chats just lose the timer.
		 */
		_showCacheExpired(hadCache = true) {
			this.lastCachedUntilMs = null;
			this.cacheTimeSpan = null;
			this.pendingCache = false;
			setText(this.cachedDisplay, hadCache && this.cachePenaltyText
				? `${this._t('cacheExpired')}${this.cachePenaltyText}` : '');
		}

		_renderHeader() {
			const showTokens = !this.settings || this.settings.showTokens;
			const showCache = !this.settings || this.settings.showCacheTimer;
			const hasTokens = showTokens && !!this.lengthDisplay.textContent;
			const hasCache = showCache && !!this.cachedDisplay.textContent;
			const showExport = this.hasConversation && (!this.settings || this.settings.showExport !== false);
			this.exportButton?.classList.toggle('cc-hidden', !showExport);

			// Children update in place; rebuild only when the layout changes.
			const headerKey = [hasTokens, hasCache, showExport, !!this.lengthBar].join('|');
			if (headerKey === this._headerKey) return;
			this._headerKey = headerKey;
			this.headerContainer.replaceChildren();

			if (!hasTokens && !hasCache && !showExport) return;
			if (!hasTokens && !hasCache) {
				this.headerDisplay.replaceChildren(this.exportButton);
				this.headerContainer.appendChild(this.headerDisplay);
				return;
			}
			if (!hasTokens) {
				this.headerDisplay.replaceChildren(this.cachedDisplay, ...(showExport ? [document.createTextNode('\u00A0\u00A0'), this.exportButton] : []));
				this.headerContainer.appendChild(this.headerDisplay);
				return;
			}

			if (hasCache) {
				const gap = this.lengthBar ? '\u00A0\u00A0' : '\u00A0';
				this.headerDisplay.replaceChildren(
					this.lengthGroup,
					document.createTextNode(gap),
					this.cachedDisplay,
					...(showExport ? [document.createTextNode('\u00A0\u00A0'), this.exportButton] : [])
				);
			} else {
				this.headerDisplay.replaceChildren(this.lengthGroup, ...(showExport ? [document.createTextNode('\u00A0\u00A0'), this.exportButton] : []));
			}

			this.headerContainer.appendChild(this.headerDisplay);
		}

		setUsage(usage, updatedAtMs) {
			this.lastUsage = usage || null;
			if (typeof updatedAtMs === 'number') this.usageUpdatedAtMs = updatedAtMs;
			this.refreshProgressChrome();
			const session = usage?.five_hour || null;
			const weekly = usage?.seven_day || null;
			const hasAnyUsage =
				!!(session && typeof session.utilization === 'number') || !!(weekly && typeof weekly.utilization === 'number') ||
				!!(usage?.buckets?.length);
			this.usageLine?.classList.toggle('cc-hidden', !hasAnyUsage || (this.settings && !this.settings.showUsageBars));

			const binding = CC.shared?.bindingUsage ? CC.shared.bindingUsage(usage) : null;
			// Strictly tighter than both windows, or null.
			const modelBind = CC.shared?.bindingBucket ? CC.shared.bindingBucket(usage) : null;
			const leadLeft = !this.settings || this.settings.usageDisplay !== 'used';
			const locale = this._locale();
			const plainPct = (raw) => this._pct(raw);
			const sessionPct = session && typeof session.utilization === 'number' ? session.utilization : null;
			const weeklyPct = weekly && typeof weekly.utilization === 'number' ? weekly.utilization : null;
			let tightestKey = null;
			if (sessionPct !== null) tightestKey = 'five_hour';
			if (weeklyPct !== null && (sessionPct === null || weeklyPct > sessionPct)) tightestKey = 'seven_day';
			if (modelBind) tightestKey = 'bucket';
			const applyWindow = (span, bar, fill, tip, label, win, isBinding, isTightest) => {
				const rawPct = win.utilization;
				const reset = CC.shared?.resetLabel ? CC.shared.resetLabel(win, Date.now(), locale) : '';
				// One reset on the row: the tightest window's, or any that
				// is nearly out. The other stays one hover/focus away.
				const showReset = reset && (isTightest || 100 - rawPct < 10);
				const changed = setText(span, `${label} ${plainPct(rawPct)}${showReset ? ` · ${reset}` : ''}`);
				span.classList.toggle('cc-binding', !!isBinding);
				setTitle(span, isBinding ? this._t('runsOutFirst') : '');
				// Fill IS the headline number (% left by default), never its opposite.
				const shown = leadLeft ? 100 - rawPct : rawPct;
				setWidth(fill, shown);
				if (changed) { // both derive from the visible text
					bar.setAttribute('aria-valuenow', String(Math.round(Math.max(0, Math.min(100, shown)))));
					bar.setAttribute('aria-valuetext', plainPct(rawPct));
				}
				// Same colour rule as the popup: tightest bar accent,
				// any bar under 10% left red, the rest charcoal.
				const low = 100 - rawPct < 10;
				const fillClass = `cc-bar__fill${isTightest ? ' binding' : ''}${low ? ' low' : ''}`;
				if (fill.className !== fillClass) fill.className = fillClass;
				if (tip) {
					setText(tip, `${label} · ${plainPct(rawPct)}`
						+ `${isBinding ? ` · ${this._t('runsOutFirst')}` : ''}`
						+ `${reset ? `\n${reset}` : ''}`);
				}
			};

			if (session && typeof session.utilization === 'number') {
				applyWindow(this.sessionUsageSpan, this.sessionBar, this.sessionBarFill, this.sessionTooltip,
					CC.shared?.t ? CC.shared.t('inpageSession', locale) : 'Session', session, binding?.key === 'five_hour', tightestKey === 'five_hour');
			} else {
				this.sessionUsageSpan.textContent = '';
				this.sessionBarFill.style.width = '0%';
				this.sessionBarFill.className = 'cc-bar__fill';
			}

			const hasSession = session && typeof session.utilization === 'number';
			const hasWeekly = weekly && typeof weekly.utilization === 'number';
			this.sessionGroup?.classList.toggle('cc-hidden', !hasSession);
			this.weeklyGroup?.classList.toggle('cc-hidden', !hasWeekly);
			this.sessionGroup?.classList.toggle('cc-usageGroup--single', !hasWeekly);
			this.weeklyGroup?.classList.toggle('cc-usageGroup--single', !hasSession);

			if (hasWeekly) {
				this.weeklyUsageSpan.classList.remove('cc-hidden');
				this.weeklyBar.classList.remove('cc-hidden');
				applyWindow(this.weeklyUsageSpan, this.weeklyBar, this.weeklyBarFill, this.weeklyTooltip,
					CC.shared?.t ? CC.shared.t('inpageWeekly', locale) : 'Weekly', weekly, binding?.key === 'seven_day', tightestKey === 'seven_day');
			} else {
				this.weeklyUsageSpan.classList.add('cc-hidden');
				this.weeklyBar.classList.add('cc-hidden');
				this.weeklyBarFill.className = 'cc-bar__fill';
			}

			this.bucketGroup?.classList.toggle('cc-hidden', !modelBind);
			if (modelBind) {
				const name = this._capName(modelBind);
				if (this.bucketBar.getAttribute?.('aria-label') !== name) this.bucketBar.setAttribute('aria-label', name);
				applyWindow(this.bucketUsageSpan, this.bucketBar, this.bucketBarFill, this.bucketTooltip,
					name, { utilization: modelBind.pct, resets_at: modelBind.resets_at }, true, true);
			}

			// Per-model/extra buckets + credits/routines, only when present.
			if (this.bucketSpan) {
				const bits = [];
				// The cap that runs out first has its own bar above; others
				// only near the cap. Full list: the popup's Details.
				for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
					if (!b || typeof b.pct !== 'number' || b.pct < 80) continue;
					if (modelBind && b.key === modelBind.key) continue;
					bits.push(`${b.label || b.key || this._t('limitGeneric')} ${this._pct(b.pct)}`);
				}
				for (const [label, v] of [[this._t('creditsName'), usage?.credits?.pct], [this._t('routinesName'), usage?.routines?.pct], [this._t('enterpriseName'), usage?.enterprise?.pct], ['API', usage?.apiSpend?.pct]]) {
					if (typeof v === 'number' && v >= 80) bits.push(`${label} ${this._pct(v)}`);
				}
				setText(this.bucketSpan, bits.join(' · '));
				this.bucketSpan.classList.toggle('cc-hidden', !bits.length);
			}
			this._renderPace();
			this._renderStale();
			this._renderSponsored();
			this._announceLimit(binding);
			if (this.floating?.isVisible()) this.floating.update(this._floatingText());
		}

		/** Speak once when the tightest limit, model caps included,
		 * drops under 10% / runs out. Silent when the bars are off. */
		_announceLimit(binding) {
			if (!binding) return;
			const { key, pct, label } = binding;
			const level = pct >= 100 ? 2 : 100 - pct < 10 ? 1 : 0;
			const before = this._alertLevel;
			this._alertLevel = level;
			if (before === undefined || level <= before || this.settings?.showUsageBars === false) return;
			const name = key === 'five_hour' ? this._t('inpageSession') : key === 'seven_day' ? this._t('inpageWeekly') : label;
			this.liveSpan.textContent = `${name}: ${level === 2 ? this._t('limitReached') : this._pct(pct)}`;
		}

		tick() {
			// Cache countdown
			const now = Date.now();
			if (this.lastCachedUntilMs && this.lastCachedUntilMs > now) {
				const secondsLeft = Math.max(0, Math.ceil((this.lastCachedUntilMs - now) / 1000));
				if (this.cacheTimeSpan) {
					this.cacheTimeSpan.textContent = formatSeconds(secondsLeft);
				}
			} else if (this.lastCachedUntilMs && this.lastCachedUntilMs <= now) {
				this._showCacheExpired();
				this._renderHeader();
			}

			// Reset countdowns, pace and age all move with the clock;
			// unchanged text is not written again.
			if (this.lastUsage) this.setUsage(this.lastUsage);
			else { this._renderPace(); this._renderStale(); }
			this.ensureDomScope();
		}
	}

	CC.ui = {
		CounterUI
	};
})();
