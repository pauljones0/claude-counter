'use strict';
// Welcome/guide page: static content plus a storage-aware checklist.
// A step ticks itself, live, when the extension can tell it is already
// done. The only write is the alerts setting, when its button is used.
(() => {
	const shared = globalThis.ClaudeCounter?.shared;
	const ext = globalThis.browser || globalThis.chrome;
	let shortcut = '';

	const applyExample = (locale) => {
		const all = (sel) => [...document.querySelectorAll(sel)];
		const set = (sel, ...texts) => all(sel).forEach((el, i) => { el.textContent = texts[i] ?? texts[0]; });
		const t = (key) => shared.t(key, locale);
		const clock = (h, m) => shared.formatClock(new Date(2023, 0, 1, h, m), locale);
		const day = new Date(2023, 0, 1).toLocaleDateString(locale, { weekday: 'short' });
		const resets = [
			shared.tf('resetsIn', locale, { duration: shared.formatDurationPrecise(64 * 60000, locale), clock: clock(2, 33) }),
			shared.tf('resetsDay', locale, { day, days: 3, clock: clock(3, 29) })
		];
		const hero = shared.tn('heroSession', locale, 5, { n: 5 });
		set('.mock-messages', hero);
		set('.mock-sub', t('usualLength'));
		set('.mock-label', t('session'), t('weekly'));
		all('.mock-pct').forEach((el, i) => el.replaceChildren(...shared.pctParts([27, 59][i], true, locale).map((part) => {
			const span = document.createElement('span');
			if (!part.number) span.className = 'mock-unit';
			span.textContent = part.text;
			return span;
		})));
		set('.mock-meta', ...resets);
		set('.mock-disclosure strong', t('details'), t('settings'));
		const pct = (n) => shared.tf('pctLeft', locale, { n });
		set('.mock-line-text', `${t('inpageSession')} ${pct(27)} · ${shared.withoutClock(resets[0])}`, `${t('inpageWeekly')} ${pct(59)}`);
		document.querySelector('.preview')?.setAttribute('aria-label',
			`${t('welcomeExample')}: ${hero} ${t('usualLength')} `
			+ `${t('session')}: ${pct(27)}, ${resets[0]}. ${t('weekly')}: ${pct(59)}, ${resets[1]}.`);
		set('.step-done', t('stepDone'));
	};

	function applyLanguage(language) {
		const locale = shared?.resolveLocale
			? shared.resolveLocale(navigator.language, language) : (navigator.language || 'en').slice(0, 2);
		document.documentElement.lang = locale;
		if (!shared?.t) return;
		for (const el of document.querySelectorAll('[data-i18n]')) {
			el.textContent = shared.t(el.dataset.i18n, locale);
		}
		for (const el of document.querySelectorAll('[data-i18n-aria]')) {
			el.setAttribute('aria-label', shared.t(el.dataset.i18nAria, locale));
		}
		document.title = `Claude Counter — ${shared.t('guide', locale)}`;
		applyExample(locale);
		const line = document.getElementById('shortcut');
		line.hidden = !shortcut;
		line.textContent = shortcut ? shared.tf('welcomeShortcut', locale, { keys: shortcut }) : '';
	}

	function setStep(step, done) {
		const li = document.querySelector(`[data-step="${step}"]`);
		const badge = li?.querySelector('.n');
		if (!badge) return;
		li.classList.toggle('done', done);
		badge.dataset.n ||= badge.textContent;
		badge.textContent = done ? '✓' : badge.dataset.n;
		if (done) {
			badge.setAttribute('aria-hidden', 'true');
			if (!li.querySelector('.step-done')) {
				const span = document.createElement('span');
				span.className = 'sr-only step-done';
				span.textContent = shared?.t ? shared.t('stepDone', document.documentElement.lang) : 'Done';
				li.appendChild(span);
			}
		} else {
			badge.removeAttribute('aria-hidden');
			li.querySelector('.step-done')?.remove();
		}
	}

	async function refresh() {
		const stored = await ext.storage.local.get(['ccSnapshot', 'ccSettings']);
		const s = stored?.ccSettings || {};
		applyLanguage(s.language || null);
		// Auto follows the system: no attribute, as in the popup.
		const root = document.documentElement;
		if (s.theme === 'light' || s.theme === 'dark') root.dataset.theme = s.theme;
		else if (root.dataset) delete root.dataset.theme;
		// A plan that reports no limits has still connected.
		setStep('open', !!stored?.ccSnapshot?.usage || stored?.ccSnapshot?.state === 'no-limits');
		setStep('alerts', !!(s.alerts || s.resetAlerts || s.queueReminder || s.weeklyDigest));
		const button = document.getElementById('enable-alerts');
		if (button) button.hidden = !!s.alerts || !ext.permissions?.request;
	}

	async function enableAlerts() {
		const status = document.getElementById('alerts-status');
		const locale = document.documentElement.lang;
		// Never hidden, only empty: a live region that appears together
		// with its text is often not announced.
		const say = (key, extra = '') => {
			status.textContent = key ? shared.t(key, locale) + extra : '';
		};
		say('');
		// First, while the click still counts as a user gesture.
		const granted = await ext.permissions.request({ permissions: ['notifications'] }).catch(() => false);
		if (!granted) { say('notifyDenied'); return; }
		try {
			const { ccSettings } = await ext.storage.local.get(['ccSettings']);
			const res = await ext.runtime.sendMessage({
				type: 'cc:storage-write',
				write: { ccSettings: { ...shared.normalizeSettings(ccSettings), alerts: true } }
			});
			if (!res?.ok) throw new Error(res?.error);
			const thresholds = shared.normalizeSettings(ccSettings).alertThresholds.map((n) => shared.tf('pctValue', locale, { n })).join(' / ');
			say('stepDone', ` · ${shared.tf('alertsAt', locale, { thresholds })}`);
			status.focus?.(); // the button that had it is hidden once alerts are on
		} catch { say('saveFailed'); }
	}
	// Pin state is only observable where action.getUserSettings
	// exists (Chrome); elsewhere the step simply stays unticked.
	async function refreshPin() {
		const state = await ext?.action?.getUserSettings?.();
		if (state) setStep('pin', !!state.isOnToolbar);
	}

	// Show the shortcut the browser really assigned: it can be
	// remapped, or left unset when another extension holds it.
	async function loadShortcut() {
		const commands = await ext?.commands?.getAll?.();
		shortcut = commands?.find((c) => c.name === '_execute_action')?.shortcut || '';
	}

	// Firefox pins from a menu behind the gear, not with a pin icon.
	// Only Firefox has getBrowserInfo.
	const pinText = document.querySelector('[data-i18n="welcomePinBody"]');
	if (pinText && ext?.runtime?.getBrowserInfo) pinText.dataset.i18n = 'welcomePinBodyFirefox';
	applyLanguage(null);
	if (!ext?.storage?.local) return;
	document.getElementById('enable-alerts')?.addEventListener('click', enableAlerts);
	const quiet = () => { /* not observable here */ };
	loadShortcut().catch(quiet).then(refresh).catch(quiet);
	refreshPin().catch(quiet);
	ext.storage.onChanged?.addListener((changes, area) => {
		if (area === 'local' && (changes.ccSnapshot || changes.ccSettings)) refresh().catch(quiet);
	});
	// Pinning fires no event; look again when the user comes back.
	globalThis.addEventListener?.('focus', () => { refreshPin().catch(quiet); });
})();
