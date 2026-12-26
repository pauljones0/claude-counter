/**
 * @file ui.js — All DOM creation and rendering for Claude Counter.
 *
 * Creates and manages two UI regions injected into claude.ai:
 *
 *   1. Header row (next to chat menu): shows "~N tokens" with a mini
 *      context-length bar, plus "cached for Nm" in whole minutes.
 *
 *   2. Usage row (below the composer toolbar): plain "% left" for the
 *      session (5h) and weekly (7d) windows with short, equal bars,
 *      at most one note, then refresh and collapse buttons. Collapsed,
 *      only the tightest limit stays. Resets for the other windows
 *      live in the tooltips.
 *
 * The class is theme-aware: it watches <html data-mode="dark|light">
 * and mirrors it as data-cc-theme on our own elements; every colour
 * lives in styles.css. Only the row's base text colour is borrowed
 * from claude.ai's utility classes.
 *
 * Tooltips appear on hover, focus, or long-press (touch) to explain
 * what each metric means. The pointer can move onto them, and Escape
 * closes them wherever the focus is.
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	/** Drafts below this size get no in-page preview (noise). */
	const DRAFT_PREVIEW_MIN_TOKENS = 1000;

	/** A model cap earns a third bar only once half of it is gone. */
	const CAP_BAR_MIN_PCT = 50;
	/** Hovering past the row must not pop anything open. */
	const TOOLTIP_DELAY_MS = 350;
	/** How long a "could not ..." message stays before the row is quiet again. */
	const FAILURE_NOTE_MS = 8000;
	/** A missing message box is normal while a page loads. */
	const PILL_GRACE_MS = 10000;
	/** Pages with a message box; elsewhere there is nothing to stand in for. */
	const COMPOSER_PATH = /^\/(?:$|new\b|chat\/|project\/)/;

	const ICONS = {
		reload: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.7 1.8v3h-3',
		download: 'M8 2.5v8M4.8 7.3 8 10.5l3.2-3.2M3 13.5h10',
		chevron: 'M4 6l4 4 4-4'
	};
	/** Same line icons as the popup, inheriting the text colour. */
	function icon(name) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('class', 'cc-icon');
		svg.setAttribute('aria-hidden', 'true');
		const path = document.createElementNS(ns, 'path');
		path.setAttribute('d', ICONS[name]);
		svg.appendChild(path);
		return svg;
	}
	function iconButton(name, className) {
		const button = document.createElement('button');
		button.type = 'button';
		button.className = `cc-iconButton ${className}`;
		button.appendChild(icon(name));
		return button;
	}

	/** Page regions the usage row must never be placed beside. */
	const PAGE_REGIONS = 'body, main, nav, header, aside, [role="main"], [role="navigation"]';
	/**
	 * The element the usage row goes after: the composer's toolbar row,
	 * else a wrapper close to the anchor, else the composer itself.
	 * Never climbs out of the composer or into a page region; null means
	 * there is no safe spot and the floating pill is used instead.
	 */
	function findComposerRow(anchor) {
		const composer = anchor.closest('[data-testid="chat-input-grid-container"]')
			|| anchor.closest('form, fieldset');
		if (anchor === composer) return composer;
		let nearby = null;
		let cur = anchor.parentElement;
		for (let depth = 1; cur && cur !== composer && depth <= 8; depth++, cur = cur.parentElement) {
			if (cur.matches(PAGE_REGIONS) || cur.querySelector(PAGE_REGIONS)) break;
			const style = window.getComputedStyle(cur);
			if (style.display === 'flex' && style.flexDirection === 'row'
				&& cur.querySelectorAll('button').length > 1) return cur;
			if (depth <= 3) nearby = cur;
		}
		return nearby || composer;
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
	function setClass(el, className) {
		if (el.className !== className) el.className = className;
	}
	function setAttr(el, name, value) {
		if (el.getAttribute(name) !== value) el.setAttribute(name, value);
	}
	function setTitle(el, title) {
		if (el.title !== title) el.title = title;
	}

	let tooltipSeq = 0;
	let openTooltip = null; // {element, hide} of the one last shown
	/** A trigger removed under the pointer gets no leave event: without
	 * this its tooltip stays on the page and its key listener attached. */
	function closeOrphanTooltip() {
		if (openTooltip?.element.isConnected === false) openTooltip.hide();
	}
	function setupTooltip(element, tooltip) {
		if (!element || !tooltip) return;
		if (element.hasAttribute('data-tooltip-setup')) return;
		element.setAttribute('data-tooltip-setup', 'true');
		element.classList.add('cc-tooltipTrigger');

		let pressTimer;
		let hideTimer;
		let showTimer;

		// Keyboard and screen-reader users get the same text on focus.
		tooltip.id = tooltip.id || `cc-tooltip-${++tooltipSeq}`;
		element.setAttribute('aria-describedby', tooltip.id);

		let onKey;
		const hide = () => {
			tooltip.style.opacity = '0';
			tooltip.style.visibility = 'hidden';
			clearTimeout(hideTimer);
			clearTimeout(showTimer);
			document.removeEventListener?.('keydown', onKey, true);
			if (openTooltip?.element === element) openTooltip = null;
		};
		const show = () => {
			clearTimeout(hideTimer);
			if (element.isConnected === false) return; // removed during the delay
			openTooltip = { element, hide };
			document.addEventListener?.('keydown', onKey, true);
			// Read both before writing, so showing it forces one layout at most.
			const rect = element.getBoundingClientRect();
			const tipRect = tooltip.getBoundingClientRect();
			tooltip.style.visibility = 'visible';
			tooltip.style.opacity = '1';

			let left = rect.left + rect.width / 2;
			if (left + tipRect.width / 2 > window.innerWidth) left = window.innerWidth - tipRect.width / 2 - 10;
			if (left - tipRect.width / 2 < 0) left = tipRect.width / 2 + 10;

			// Below first: above the usage row are Send and the draft.
			let top = rect.bottom + 8;
			if (top + tipRect.height > window.innerHeight - 8) top = Math.max(8, rect.top - tipRect.height - 8);

			tooltip.style.left = `${left}px`;
			tooltip.style.top = `${top}px`;
			tooltip.style.transform = 'translateX(-50%)';
		};
		// Typing elsewhere closes it too: it can cover the draft.
		onKey = (e) => {
			const typing = e.key?.length === 1 && !e.ctrlKey && !e.metaKey && e.target !== element;
			if (e.key === 'Escape' || typing) hide();
		};
		// Time to cross the gap between the trigger and its tooltip.
		const hideSoon = (e) => {
			if (e.pointerType !== 'mouse') return;
			clearTimeout(showTimer);
			clearTimeout(hideTimer);
			hideTimer = setTimeout(hide, 200);
		};

		let clicked = false; // the last press was a mouse button
		element.addEventListener('pointerdown', (e) => {
			clicked = e.pointerType === 'mouse';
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
			// A held button is a text selection passing by.
			if (e.pointerType !== 'mouse' || e.buttons) return;
			clearTimeout(showTimer);
			showTimer = setTimeout(show, TOOLTIP_DELAY_MS);
		});

		element.addEventListener('pointerleave', hideSoon);
		tooltip.addEventListener('pointerenter', () => clearTimeout(hideTimer));
		tooltip.addEventListener('pointerleave', hideSoon);

		// Focus left by a click comes back with every return to the tab;
		// only keyboard focus (or a tap) asks for the tooltip.
		element.addEventListener('focus', () => {
			if (!clicked || element.matches?.(':focus-visible')) show();
		});
		element.addEventListener('blur', hide);
		element.addEventListener('keydown', onKey);
		if (!element.hasAttribute('tabindex') && element.tabIndex < 0) {
			element.tabIndex = 0;
		}
	}

	function makeTooltip(text) {
		const tip = document.createElement('div');
		tip.className = 'cc-tooltip';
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
			this.refused = null; // {at, resetsAtMs} of the last refused message
			this.onSponsoredDismiss = null;
			this.onExportConversation = null;
			this.onCompactChange = null;
			this.paceSpan = null;
			this.preSendSpan = null;
			this.lastPreSend = null;
			this.exportButton = null;
			this.hasConversation = false;

			this._theme = null; // last written to data-cc-theme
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

		_applyCompact() {
			const compact = !!this.settings?.compactRow;
			this.usageLine.classList.toggle('cc-usageRow--compact', compact);
			const label = this._t(compact ? 'rowExpand' : 'rowCollapse');
			setTitle(this.compactButton, label);
			this.compactButton.setAttribute('aria-label', label);
			this.compactButton.setAttribute('aria-expanded', String(!compact));
		}

		/** The model cap worth a place on the page, or null. */
		_rowCap(usage = this.lastUsage) {
			const cap = CC.shared?.bindingBucket?.(usage, { lone: true });
			return cap && (cap.pct >= CAP_BAR_MIN_PCT || this._isLoneCap(usage)) ? cap : null;
		}

		/** The main window that holds the user back: the fuller one, or
		 * with both used up the one that resets last. */
		_tightestWindow(usage) {
			return CC.shared?.bindingUsage({ five_hour: usage?.five_hour, seven_day: usage?.seven_day })?.key || null;
		}

		/** Some accounts report model caps and no session/weekly window. */
		_isLoneCap(usage) {
			return ![usage?.five_hour, usage?.seven_day].some((w) => typeof w?.utilization === 'number');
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
			this._cacheTip();
			this.lengthTooltip.textContent = `${this._t('tokensTip')}\n${this._t('tokensTipCompaction')}`;
		}

		_isDark() {
			const root = document.documentElement;
			const mode = root.dataset?.mode;
			if (mode === 'dark' || mode === 'light') return mode === 'dark';
			return !!root.classList?.contains('dark')
				|| !!globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
		}

		applyTheme() {
			const theme = this._isDark() ? 'dark' : 'light';
			if (theme === this._theme) return;
			this._theme = theme;
			for (const el of [this.headerContainer, this.usageLine, this.lengthTooltip, this.cacheTooltip,
				this.sessionTooltip, this.weeklyTooltip, this.bucketTooltip]) {
				el?.setAttribute('data-cc-theme', theme);
			}
			this.floating?.setDark(theme === 'dark');
		}

		initialize() {
			// Header container (tokens + cache timer)
			this.headerContainer = document.createElement('div');
			this.headerContainer.className = 'text-text-500 cc-header';
			this.headerContainer.setAttribute('data-cc', 'header');

			this.headerDisplay = document.createElement('span');
			this.headerDisplay.className = 'cc-headerItem';

			this.lengthGroup = document.createElement('span');
			this.lengthGroup.className = 'cc-lengthGroup';
			this.lengthDisplay = document.createElement('span');
			this.cachedDisplay = document.createElement('span');

			this.lengthGroup.appendChild(this.lengthDisplay);
			this.headerDisplay.appendChild(this.lengthGroup);

			this.exportButton = iconButton('download', 'cc-exportButton cc-hidden');
			this.exportButton.addEventListener('click', (e) => {
				e.stopPropagation();
				if (this.onExportConversation) this.onExportConversation();
			});
			this.exportNote = document.createElement('span');
			this.exportNote.className = 'cc-stale';

			// Usage line (session + weekly)
			this._initUsageLine();

			this._setupTooltips();
			this._applyLabels();
			this._applyCompact();
			this.applyTheme();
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
				{ attributes: true, attributeFilter: ['data-mode', 'class'], childList: true },
				() => { this.applyTheme(); this.ensureDomScope(); });
			this.ensureDomScope();
		}

		/** An observer on a replaced body never fires again (and pins the
		 * old tree in memory), so move it along with what we keep there. */
		ensureDomScope() {
			if (!CC.domWatch || !document.body || this._domScope === document.body) return;
			this._unobserveDom?.();
			this._domScope = document.body;
			for (const el of [this.liveSpan, this.lengthTooltip, this.cacheTooltip,
				this.sessionTooltip, this.weeklyTooltip, this.bucketTooltip]) {
				if (el && !document.contains(el)) document.body.appendChild(el);
			}
			this._unobserveDom = CC.domWatch.observe(document.body,
				{ childList: true, subtree: true },
				() => this._checkAttached(),
				{ anchorSearch: true });
		}

		_checkAttached() {
			closeOrphanTooltip();
			const usageMissing = this.usageLine && (this.lastUsage || this._refusedText())
				&& !document.contains(this.usageLine);
			const headerMissing = this.hasConversation && !document.contains(this.headerContainer);
			if (!usageMissing) this._missingSinceMs = null;
			if (!usageMissing && !headerMissing) {
				this.floating?.hide();
				return;
			}
			// Only what is missing: re-anchoring the usage row reads
			// computed styles, too costly to repeat for a lost header.
			if (headerMissing) this.attachHeader();
			if (!usageMissing || this.attachUsageLine()) {
				this._missingSinceMs = null;
				this.floating?.hide();
				return;
			}
			this._missingSinceMs ??= Date.now();
			if (Date.now() - this._missingSinceMs >= PILL_GRACE_MS || !this._expectsComposer()) this._showFloating();
		}

		_expectsComposer() {
			const path = globalThis.location?.pathname;
			return typeof path !== 'string' || COMPOSER_PATH.test(path);
		}

		_showFloating() {
			if (!CC.floating) return;
			// Bars turned off, nothing to say, or a page without a message
			// box (settings, chat list): no pill either.
			const text = this._floatingText();
			if (!text || this.settings?.showUsageBars === false || !this._expectsComposer()) {
				this.floating?.hide();
				return;
			}
			if (!this.floating) {
				this.floating = CC.floating.createFloatingPill({
					onRetry: () => { if (this.attach()) this.floating.hide(); },
					hideLabel: () => this._t('pillHide')
				});
			}
			this.floating.show(text, CC.shared?.t ? `Claude Counter: ${CC.shared.t('pillRetry', this._locale())}` : this._t('floatingTip'), this._locale());
			if (globalThis.document) this.floating.setDark(this._isDark());
		}

		/** The tightest limit only: the pill floats over the page. */
		_floatingText() {
			const refused = this._refusedText();
			if (refused) return refused;
			const cap = this._rowCap(); // tighter than both windows, or null
			const key = this._tightestWindow(this.lastUsage);
			if (!cap && !key) return '';
			const name = cap ? cap.label : this._t(key === 'five_hour' ? 'inpageSession' : 'inpageWeekly');
			const pct = cap ? cap.pct : this.lastUsage[key].utilization;
			return pct >= 100 ? `${name} · ${this._t('limitReached')}` : `${name} ${this._pct(pct)}`;
		}

		_initUsageLine() {
			this.usageLine = document.createElement('div');
			this.usageLine.className =
				'text-text-400 cc-usageRow cc-hidden';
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

			this.refreshButton = iconButton('reload', 'cc-refresh');
			this.refreshButton.addEventListener('click', () => this._refresh());
			this.compactButton = iconButton('chevron', 'cc-compact');
			this.compactButton.addEventListener('click', () => {
				const compactRow = !this.settings?.compactRow;
				this.settings = { ...this.settings, compactRow };
				this._applyCompact();
				this.onCompactChange?.(compactRow);
			});
			this.rowActions = document.createElement('span');
			this.rowActions.className = 'cc-rowActions';
			this.rowActions.appendChild(this.refreshButton);
			this.rowActions.appendChild(this.compactButton);

			this.usageLine.appendChild(this.sessionGroup);
			this.usageLine.appendChild(this.weeklyGroup);
			this.usageLine.appendChild(this.bucketGroup);
			// The note and the buttons wrap as one, so neither is stranded.
			this.rowEnd = document.createElement('div');
			this.rowEnd.className = 'cc-rowEnd';
			for (const el of [this.bucketSpan, this.paceSpan, this.preSendSpan, this.staleSpan, this.rowActions]) {
				this.rowEnd.appendChild(el);
			}
			this.usageLine.appendChild(this.rowEnd);
		}

		/** The same words twice are no change to a screen reader; a
		 * trailing no-break space makes them one. */
		_announce(text) {
			this.liveSpan.textContent = text && this.liveSpan.textContent === text ? `${text}\u00a0` : text;
		}

		async _refresh() {
			if (!this.onUsageRefresh || this.refreshingUsage) return;
			this.refreshingUsage = true;
			this.refreshButton.classList.add('cc-refreshing');
			// Not disabled: that would drop keyboard focus.
			this.refreshButton.setAttribute('aria-disabled', 'true');
			const before = this.usageUpdatedAtMs;
			this._announce(this._t('refreshing'));
			let ok = true;
			try {
				ok = (await this.onUsageRefresh()) !== false;
			} catch {
				ok = false;
			} finally {
				this.refreshButton.classList.remove('cc-refreshing');
				this.refreshButton.setAttribute('aria-disabled', 'false');
				this.refreshingUsage = false;
				this._setRefreshFailed(!ok && this.usageUpdatedAtMs === before && !!this.lastUsage);
				this._announce([this.refreshFailed ? this._refreshFailedText() : '',
					this._usageSummary()].filter(Boolean).join('. '));
			}
		}

		/** Asked for and not delivered: say so on the row, then clear it. */
		_setRefreshFailed(failed) {
			clearTimeout(this._refreshFailedTimer);
			this.refreshFailed = failed;
			if (failed) this._refreshFailedTimer = setTimeout(() => this._setRefreshFailed(false), FAILURE_NOTE_MS);
			this._renderStale();
			this._arrangeNotes();
		}

		_refreshFailedText() {
			return this._t('refreshFailed', { age: CC.shared.formatAge(this.usageUpdatedAtMs, Date.now(), this._locale()) });
		}

		/** The conversation export produced no file. */
		showExportFailed() {
			clearTimeout(this._exportFailedTimer);
			this.exportFailed = true;
			setText(this.exportNote, this._t('exportFailed'));
			this._announce(this._t('exportFailed'));
			this._exportFailedTimer = setTimeout(() => { this.exportFailed = false; this._renderHeader(); }, FAILURE_NOTE_MS);
			this._renderHeader();
		}

		/** claude.ai refused a message: {at, resetsAtMs}, or null to forget
		 * it. The bars still hold the reading from before the refusal. */
		setRefused(refusal) {
			if (refusal && refusal.at === this.refused?.at) return; // echo of our own write
			this.refused = refusal || null;
			this.setUsage(this.lastUsage);
			const text = this._refusedText();
			if (text && this.settings?.showUsageBars !== false) this._announce(text);
		}

		/** "Limit reached · Resets in ...", or '' once a newer reading or
		 * the reset has overtaken it, or a window already says it. */
		_refusedText() {
			const r = this.refused;
			if (!r || !CC.shared || r.at < (this.usageUpdatedAtMs || 0)
				|| (r.resetsAtMs && r.resetsAtMs <= Date.now())
				|| CC.shared.bindingUsage(this.lastUsage)?.pct >= 100) return '';
			return [this._t('limitReached'), r.resetsAtMs
				? CC.shared.resetLabel(r.resetsAtMs, Date.now(), this._locale()) : ''].filter(Boolean).join(' · ');
		}

		_usageSummary() {
			const bits = [];
			for (const [key, name] of [['five_hour', 'inpageSession'], ['seven_day', 'inpageWeekly']]) {
				const pct = this.lastUsage?.[key]?.utilization;
				if (typeof pct === 'number') bits.push(`${this._t(name)} ${this._pct(pct)}`);
			}
			const cap = this._rowCap();
			if (cap) bits.push(`${this._capName(cap)} ${this._pct(cap.pct)}`);
			return bits.join(', ');
		}

		/** "Opus weekly" */
		_capName(cap) {
			return this._t(cap.window === 'session' ? 'capSession' : 'capWeekly', { label: cap.label });
		}

		_setupTooltips() {
			// Text comes from _applyLabels() / setUsage().
			this.lengthTooltip = makeTooltip('');
			this.lengthGroup.setAttribute('role', 'group');
			this.cachedDisplay.setAttribute('role', 'group');
			// A focusable group is not named by its content on its own.
			this.lengthDisplay.id = 'cc-length-text';
			this.lengthGroup.setAttribute('aria-labelledby', this.lengthDisplay.id);
			this.cachedDisplay.id = 'cc-cache-text';
			this.cachedDisplay.setAttribute('aria-labelledby', this.cachedDisplay.id);
			setupTooltip(
				this.lengthGroup,
				this.lengthTooltip
			);

			setupTooltip(
				this.cachedDisplay,
				(this.cacheTooltip = makeTooltip(''))
			);

			this.sessionTooltip = makeTooltip('');
			setupTooltip(this.sessionGroup, this.sessionTooltip);
			this.weeklyTooltip = makeTooltip('');
			setupTooltip(this.weeklyGroup, this.weeklyTooltip);
			this.bucketTooltip = makeTooltip('');
			setupTooltip(this.bucketGroup, this.bucketTooltip);
		}

		applySettings(settings) {
			const before = this._locale();
			if (CC.shared) this.settings = CC.shared.normalizeSettings(settings);
			if (this._locale() !== before) {
				this._applyLabels();
				if (this.lastMetrics) this.setConversationMetrics(this.lastMetrics);
			}
			this._applyCompact();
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
			if (CC.shared?.SPONSORED?.enabled !== true) return;
			const show = CC.shared.shouldShowSponsored(this.lastUsage, this.settings);
			if (!this.sponsoredLine) {
				if (!show || !this.usageLine) return;
				this.sponsoredLine = document.createElement('span');
				this.sponsoredLine.className = 'cc-usageText cc-sponsored cc-hidden';
				this.rowEnd.insertBefore(this.sponsoredLine, this.rowActions);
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
			const bucket = this._rowCap();
			const bucketPace = bucket ? CC.shared.paceForWindow({
				utilization: bucket.pct, resets_at: bucket.resets_at,
				window_hours: bucket.window_hours || (bucket.window === 'session' ? 5 : 168)
			}) : null;
			const chosen = bucketPace || (binding ? (pace[binding.key] || pace.seven_day || pace.five_hour) : null);
			// Plain verdict + shape.
			const verdict = chosen && CC.shared.paceVerdict ? CC.shared.paceVerdict(chosen) : null;
			// Warnings only, like the popup: while people work, silence
			// means it lasts until the reset.
			// A limit already reached is said by the label itself.
			const warn = verdict?.key === 'burning';
			const bits = warn ? [`${verdict.shape} ${this._paceLabel(chosen)}`] : [];
			// Working-hours / peak heuristics live in popup Details.
			setText(this.paceSpan, bits.join(' · '));
			this.paceSpan.classList.toggle('cc-hidden', !bits.length);
			const severity = chosen && CC.shared.severityFor ? CC.shared.severityFor(chosen.pct, chosen) : null;
			for (const state of ['watch', 'risk']) {
				this.paceSpan.classList.toggle(`cc-pace--${state}`, severity === state);
			}
		}

		/** One note at a time, most urgent first; the popup has the rest. */
		_arrangeNotes() {
			const { staleSpan, preSendSpan, paceSpan, bucketSpan } = this;
			if (!staleSpan) return;
			const visible = (el) => !el.classList.contains('cc-hidden');
			const top = [staleSpan, preSendSpan.classList.contains('cc-pace--risk') ? preSendSpan : paceSpan,
				paceSpan, bucketSpan, preSendSpan].find(visible);
			for (const el of [staleSpan, preSendSpan, paceSpan, bucketSpan]) {
				el.classList.toggle('cc-outranked', el !== top);
			}
		}

		/** Localized twin of paceVerdict().label, warnings only. */
		_paceLabel(pace) {
			const fmt = CC.shared.formatDurationMs;
			return pace.etaToLimitMs
				? this._t('paceBurningEta', { eta: fmt(Math.max(0, pace.etaToLimitMs - Date.now()), this._locale()) })
				: this._t('paceBurning');
		}

		/** Tooltip line for a window burning too fast. The row warns about
		 * the tightest limit only; the other may still run out early. */
		_paceTip(win) {
			if (this.settings?.showPace === false) return '';
			const pace = CC.shared?.paceForWindow(win);
			return pace?.status === 'over' && pace.pct < 100 ? `\n▲ ${this._paceLabel(pace)}` : '';
		}

		/** The extension was updated under this page: saving and settings
		 * are cut off until the tab reloads. */
		setReloadNeeded() {
			this.reloadNeeded = true;
			this._renderStale();
			this._arrangeNotes();
		}

		_renderStale() {
			if (!this.staleSpan || !CC.shared) return;
			// Red only for a refused message; old numbers are a caution.
			this.staleSpan.classList.toggle('cc-pace--risk', !this.reloadNeeded && !!this._refusedText());
			// toggle(), not remove(): remove() rewrites the attribute even
			// when the class is not there, and this runs on every tick.
			if (this.reloadNeeded) {
				this.staleSpan.classList.toggle('cc-hidden', false);
				setText(this.staleSpan, this._t('reloadTab'));
				return;
			}
			const urgent = this._refusedText() || (this.refreshFailed ? this._refreshFailedText() : '');
			if (urgent) {
				this.staleSpan.classList.toggle('cc-hidden', false);
				setText(this.staleSpan, urgent);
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
			// Quote the limit this message brings closest to its cap.
			const after = (w) => w.afterPct ?? w.pct;
			const cost = [forecast?.session, forecast?.weekly, forecast?.bucket].filter(Boolean)
				.reduce((a, b) => (a && after(a) >= after(b) ? a : b), null);
			const warnText = over ? this._t('preSendWarn', {
				window: over === forecast.bucket ? this._capName(over)
					: this._t(over === forecast.session ? 'windowSession' : 'windowWeekly'),
				pct: Math.round(over.pct)
			}) : '';
			const locale = this._locale();
			const n = size.toLocaleString(locale);
			const preview = cost ? this._t('draftPreviewCost', {
				n, pct: cost.pct.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
				window: cost === forecast.bucket ? this._capName(cost)
					: this._t(cost.window === 'session' ? 'windowSession' : 'windowWeekly')
			}) : this._t('draftPreview', { n });
			setText(this.preSendSpan, !show ? '' : warn ? warnText : preview);
			setTitle(this.preSendSpan, !show || warn || locale !== 'en' ? '' : forecast.label);
			// Spoken when the warning appears, not on every keystroke.
			const spoken = show && warn;
			if (spoken && !this._warnedDraft) this._announce(warnText);
			this._warnedDraft = spoken;
			this.preSendSpan.classList.toggle('cc-hidden', !show);
			this.preSendSpan.classList.toggle('cc-pace--risk', !!warn);
			this._arrangeNotes();
		}

		attach() {
			const header = this.attachHeader();
			const usage = this.attachUsageLine();
			this.applyTheme();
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
			this.applyTheme();
			return true;
		}

		attachUsageLine() {
			if (!this.usageLine) return false;
			const anchor = CC.queryFirst(CC.DOM.USAGE_ANCHORS);
			const toolbarRow = anchor && findComposerRow(anchor);
			if (!toolbarRow) return false;
			if (toolbarRow.nextElementSibling !== this.usageLine) {
				toolbarRow.after(this.usageLine);
			}
			this.applyTheme();
			return true;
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
			wrap.className = 'cc-miniWrap';
			wrap.appendChild(bar);
			this._mini = { bar, fill, wrap };
			return this._mini;
		}

		setConversationMetrics(metrics = {}) {
			this.lastMetrics = metrics;
			const { cachedUntil } = metrics;
			const locale = this._locale();
			const totalTokens = metrics.planningTokens ?? metrics.totalTokens;

			if (typeof totalTokens !== 'number') {
				this.hasConversation = false;
				this.lengthDisplay.textContent = '';
				this._setCacheText('');
				this.lastCachedUntilMs = null;
				this._renderHeader();
				return;
			}

			this.hasConversation = true;
			const pct = Math.max(0, Math.min(100, (totalTokens / (metrics.contextLimit || CC.CONST.CONTEXT_LIMIT_TOKENS)) * 100));
			setText(this.lengthDisplay, CC.shared?.tokensLabel?.(metrics.calibrated, locale)
				|| `~${this._t('tokensExact', { n: totalTokens.toLocaleString(locale) })}`);
			// Full: the count no longer says what is in context, only that
			// compaction is due or done. The bar stays, full.
			if (this.lengthTooltip && pct >= 99.5) {
				setText(this.lengthTooltip, `${this._t('tokensTip')}\n${this._t('tokensTipCompaction')}`);
			} else if (this.lengthTooltip && metrics.composition) {
				const partKeys = { history: 'partHistory', tools: 'partTools', files: 'partFiles', project: 'partProject' };
				const lines = [
					this._t('contextOf', { pct: Math.round(metrics.composition.pct), limit: (metrics.contextLimit || 200000).toLocaleString(locale) }),
					metrics.composition.parts.map((x) => `${partKeys[x.key] ? this._t(partKeys[x.key]) : x.key} ${this._t('pctValue', { n: Math.round(x.pctOfUsed) })}`).join(' · '),
					metrics.turnsToFull ? this._t('turnsToFull', { low: metrics.turnsToFull.turnsP90, high: metrics.turnsToFull.turnsP50 }) : '',
					metrics.compaction?.compacted ? this._t('compactionDetected') : '',
					this._t('estimateTiers')
				];
				setText(this.lengthTooltip, lines.filter(Boolean).join('\n'));
			}

			const mini = this._miniBar();
			setWidth(mini.fill, pct);
			if (this.lengthBar !== mini.bar) {
				this.lengthBar = mini.bar;
				this.lengthGroup.replaceChildren(this.lengthDisplay, mini.wrap);
			}

			// Cache timer
			const now = Date.now();
			this.cachePenaltyText = metrics.cache?.penaltyUsd >= 0.05 ? this._t('coldCost', { amount: CC.shared.formatMoney(metrics.cache.penaltyUsd, 'USD', locale) }) : '';
			if (typeof cachedUntil === 'number' && cachedUntil > now) {
				this.lastCachedUntilMs = cachedUntil;
				this._paintCache(now);
			} else {
				this._showCacheExpired(typeof cachedUntil === 'number');
			}

			this._renderHeader();
		}

		/** Whole minutes: a ticking clock pulls the eye while typing. */
		_paintCache(now) {
			const minutes = Math.ceil((this.lastCachedUntilMs - now) / 60000);
			const text = `${this._t('cachedFor')} ${CC.shared.formatDurationMs(minutes * 60000, this._locale())}`;
			this._setCacheText(text);
			this._cacheTip(`${text} (${CC.shared.formatClock(new Date(this.lastCachedUntilMs), this._locale())})`);
		}

		/** The tooltip adds when the cache ends, written like a reset time. */
		_cacheTip(until = '') {
			setText(this.cacheTooltip, [until, this._t('cacheTip')].filter(Boolean).join('\n'));
		}

		/** The cost is its own element so narrow windows can drop it. */
		_setCacheText(text) {
			if (!this._cacheText) {
				this._cacheText = document.createElement('span');
				this._cachePenalty = document.createElement('span');
				this._cachePenalty.className = 'cc-cachePenalty';
				this.cachedDisplay.replaceChildren(this._cacheText, this._cachePenalty);
			}
			setText(this._cacheText, text);
			setText(this._cachePenalty, text && this.cachePenaltyText ? ` ${this.cachePenaltyText}` : '');
		}

		/**
		 * Countdown over. Say so only where a cold re-read costs
		 * something noticeable; small chats just lose the timer.
		 */
		_showCacheExpired(hadCache = true) {
			this.lastCachedUntilMs = null;
			this._cacheTip();
			this._setCacheText(hadCache && this.cachePenaltyText ? this._t('cacheExpired') : '');
		}

		_renderHeader() {
			const showTokens = !this.settings || this.settings.showTokens;
			const showCache = !this.settings || this.settings.showCacheTimer;
			const hasTokens = showTokens && !!this.lengthDisplay.textContent;
			const hasCache = showCache && !!this.cachedDisplay.textContent;
			const showExport = this.hasConversation && (!this.settings || this.settings.showExport !== false);
			this.exportButton?.classList.toggle('cc-hidden', !showExport);

			// Children update in place; rebuild only when the layout changes.
			const showNote = showExport && !!this.exportFailed;
			const headerKey = [hasTokens, hasCache, showExport, showNote].join('|');
			if (headerKey === this._headerKey) return;
			this._headerKey = headerKey;
			const items = [hasTokens && this.lengthGroup, hasCache && this.cachedDisplay,
				showExport && this.exportButton, showNote && this.exportNote].filter(Boolean);
			this.headerDisplay.replaceChildren(...items);
			this.headerContainer.replaceChildren(...(items.length ? [this.headerDisplay] : []));
			closeOrphanTooltip();
		}

		setUsage(usage, updatedAtMs) {
			// A window past its reset has no current percentage to show.
			usage = CC.shared?.liveUsage ? CC.shared.liveUsage(usage) : usage;
			this.lastUsage = usage || null;
			if (typeof updatedAtMs === 'number') this.usageUpdatedAtMs = updatedAtMs;
			this.applyTheme();
			const session = usage?.five_hour || null;
			const weekly = usage?.seven_day || null;
			// Strictly tighter than both windows, or null.
			const modelBind = this._rowCap(usage);
			const refused = this._refusedText();
			const hasAnyUsage = typeof session?.utilization === 'number' || typeof weekly?.utilization === 'number'
				|| !!modelBind || !!refused || !!session?.ended || !!weekly?.ended;
			this.usageLine?.classList.toggle('cc-hidden', !hasAnyUsage || (this.settings && !this.settings.showUsageBars));

			const binding = CC.shared?.bindingUsage ? CC.shared.bindingUsage(usage) : null;
			const leadLeft = !this.settings || this.settings.usageDisplay !== 'used';
			const locale = this._locale();
			const plainPct = (raw) => this._pct(raw);
			const tightestKey = modelBind ? 'bucket' : this._tightestWindow(usage);
			const applyWindow = (group, span, bar, fill, tip, label, win, isBinding, isTightest) => {
				const rawPct = win.utilization;
				const reset = CC.shared?.resetLabel ? CC.shared.resetLabel(win, Date.now(), locale) : '';
				const low = 100 - rawPct < 10;
				const atLimit = rawPct >= 100;
				// One reset on the row: the tightest window's, or any that
				// is used up. The other stays one hover/focus away.
				// A refusal names its own reset, so the row still has just one.
				// The clock time is in the tooltip: the row stays one line.
				const showReset = reset && (atLimit || (isTightest && !refused));
				const state = atLimit ? `· ${this._t('limitReached')}` : plainPct(rawPct);
				setText(span, `${label} ${state}${showReset ? ` · ${CC.shared.withoutClock(reset)}` : ''}`);
				span.classList.toggle('cc-binding', !!isBinding);
				// Under 10% left the label and the bar's outline turn red
				// too, so an empty bar still reads as "used up".
				span.classList.toggle('cc-lowText', low);
				bar.classList.toggle('cc-bar--low', low);
				group.classList.toggle('cc-tightest', isTightest);
				// Fill IS the headline number (% left by default), never its opposite.
				const shown = leadLeft ? 100 - rawPct : rawPct;
				setWidth(fill, shown);
				// Checked apart from the text: "Limit reached" reads the same
				// whichever way the percentages count.
				setAttr(bar, 'aria-valuenow', String(Math.round(Math.max(0, Math.min(100, shown)))));
				setAttr(bar, 'aria-valuetext', plainPct(rawPct));
				// Same colour rule as the popup: tightest bar accent,
				// any bar under 10% left red, the rest charcoal.
				const fillClass = `cc-bar__fill${isTightest ? ' binding' : ''}${low ? ' low' : ''}`;
				setClass(fill, fillClass);
				if (tip) {
					setText(tip, `${label} · ${plainPct(rawPct)}`
						+ `${isBinding ? ` · ${this._t('runsOutFirst')}` : ''}`
						+ `${reset ? `\n${reset}` : ''}${this._paceTip(win)}`);
				}
			};

			if (session && typeof session.utilization === 'number') {
				applyWindow(this.sessionGroup, this.sessionUsageSpan, this.sessionBar, this.sessionBarFill, this.sessionTooltip,
					CC.shared?.t ? CC.shared.t('inpageSession', locale) : 'Session', session, binding?.key === 'five_hour', tightestKey === 'five_hour');
			} else {
					if (!session?.ended) setText(this.sessionUsageSpan, '');
					setWidth(this.sessionBarFill, 0);
					setClass(this.sessionBarFill, 'cc-bar__fill');
			}

			const hasSession = session && typeof session.utilization === 'number';
			const hasWeekly = weekly && typeof weekly.utilization === 'number';
			this.sessionGroup?.classList.toggle('cc-hidden', !hasSession && !session?.ended);
			this.weeklyGroup?.classList.toggle('cc-hidden', !hasWeekly && !weekly?.ended);
			this.sessionBar.classList.toggle('cc-hidden', !hasSession);
			/** "Session · Reset due", without a bar, until a new reading. */
			const showEnded = (group, span, tip, label, win, lead) => {
				const text = `${label} · ${CC.shared.resetLabel(win, Date.now(), locale)}`;
				setText(span, text);
				setText(tip, text);
				// toggle(), not remove(): see _renderStale().
				for (const c of ['cc-binding', 'cc-lowText']) span.classList.toggle(c, false);
				// With no live limit, a collapsed row shows this instead.
				group.classList.toggle('cc-tightest', lead);
			};

			this.weeklyUsageSpan.classList.toggle('cc-hidden', !hasWeekly && !weekly?.ended);
			this.weeklyBar.classList.toggle('cc-hidden', !hasWeekly);
			if (hasWeekly) {
				applyWindow(this.weeklyGroup, this.weeklyUsageSpan, this.weeklyBar, this.weeklyBarFill, this.weeklyTooltip,
					CC.shared?.t ? CC.shared.t('inpageWeekly', locale) : 'Weekly', weekly, binding?.key === 'seven_day', tightestKey === 'seven_day');
			} else {
				setClass(this.weeklyBarFill, 'cc-bar__fill');
			}
			if (session?.ended) showEnded(this.sessionGroup, this.sessionUsageSpan, this.sessionTooltip, this._t('inpageSession'), session, !tightestKey);
			if (weekly?.ended) showEnded(this.weeklyGroup, this.weeklyUsageSpan, this.weeklyTooltip, this._t('inpageWeekly'), weekly, !tightestKey && !session?.ended);

			this.bucketGroup?.classList.toggle('cc-hidden', !modelBind);
			if (modelBind) {
				const name = this._capName(modelBind);
				for (const el of [this.bucketGroup, this.bucketBar]) setAttr(el, 'aria-label', name);
				applyWindow(this.bucketGroup, this.bucketUsageSpan, this.bucketBar, this.bucketBarFill, this.bucketTooltip,
					name, { utilization: modelBind.pct, resets_at: modelBind.resets_at,
						window_hours: modelBind.window_hours || (modelBind.window === 'session' ? 5 : 168) }, !this._isLoneCap(usage), true);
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
			this._arrangeNotes();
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
			this._announce(`${name}: ${level === 2 ? this._t('limitReached') : this._pct(pct)}`);
		}

		tick() {
			// Cache countdown
			const now = Date.now();
			if (this.lastCachedUntilMs && this.lastCachedUntilMs > now) {
				this._paintCache(now);
			} else if (this.lastCachedUntilMs && this.lastCachedUntilMs <= now) {
				this._showCacheExpired();
				this._renderHeader();
			}

			// Reset countdowns, pace and age all move with the clock;
			// unchanged text is not written again.
			if (this.lastUsage) this.setUsage(this.lastUsage);
			else { this._renderPace(); this._renderStale(); this._arrangeNotes(); }
			this.ensureDomScope();
		}
	}

	CC.ui = { CounterUI, findComposerRow };
})();
