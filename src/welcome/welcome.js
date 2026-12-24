'use strict';
// Welcome/guide page: static content plus a storage-aware checklist.
// Reads storage.local only (no writes, no network): a step ticks
// itself when the extension can tell it is already done.
(() => {
	const shared = globalThis.ClaudeCounter?.shared;
	// The example popup uses the popup's own strings, so it reads the
	// same as the real thing in every language. Fixed sample numbers.
	const applyExample = (locale) => {
		const all = (sel) => [...document.querySelectorAll(sel)];
		const set = (sel, ...texts) => all(sel).forEach((el, i) => { el.textContent = texts[i] ?? texts[0]; });
		const t = (key) => shared.t(key, locale);
		const clock = (h, m) => new Date(2023, 0, 1, h, m) // a Sunday
			.toLocaleTimeString(locale === 'en' ? 'en-US' : locale, { hour: 'numeric', minute: '2-digit' })
			.replace(/\u202f/g, ' ');
		const day = new Date(2023, 0, 1).toLocaleDateString(locale, { weekday: 'short' });
		const resets = [
			shared.tf('resetsIn', locale, { duration: '1h 04m', clock: clock(2, 33) }),
			shared.tf('resetsDay', locale, { day, days: 3, clock: clock(3, 29) })
		];
		set('.mock-count', `${t('about')} 5`);
		set('.mock-messages-label', t('messagesLeftSession'));
		set('.mock-sub', t('usualLength'));
		set('.mock-label', t('session'), t('weekly'));
		set('.mock-unit', t('left'));
		set('.mock-meta', ...resets);
		set('.mock-disclosure strong', t('details'), t('settings'));
		const pct = (n) => shared.tf('pctLeft', locale, { n });
		document.querySelector('.preview')?.setAttribute('aria-label',
			`${t('welcomeExample')}: ${t('about')} 5 ${t('messagesLeftSession')} ${t('usualLength')} `
			+ `${t('session')}: ${pct(27)}, ${resets[0]}. ${t('weekly')}: ${pct(59)}, ${resets[1]}.`);
		set('.step-done', t('stepDone'));
	};
	const apply = (language) => {
		const locale = shared?.resolveLocale
			? shared.resolveLocale(navigator.language, language) : (navigator.language || 'en').slice(0, 2);
		document.documentElement.lang = locale;
		if (shared?.t) {
			for (const el of document.querySelectorAll('[data-i18n]')) {
				el.textContent = shared.t(el.dataset.i18n, locale);
			}
			for (const el of document.querySelectorAll('[data-i18n-aria]')) {
				el.setAttribute('aria-label', shared.t(el.dataset.i18nAria, locale));
			}
			document.title = `Claude Counter — ${shared.t('guide', locale)}`;
			applyExample(locale);
		}
	};
	apply(null);
	globalThis.browser?.storage?.local?.get?.(['ccSettings'])
		?.then?.((stored) => apply(stored?.ccSettings?.language || null))
		?.catch?.(() => {});
	globalThis.chrome?.storage?.local?.get?.(['ccSettings'])
		?.then?.((stored) => apply(stored?.ccSettings?.language || null))
		?.catch?.(() => {});
})();

(() => {
	const ext = globalThis.browser || globalThis.chrome;
	const markDone = (step) => {
		const li = document.querySelector(`[data-step="${step}"]`);
		if (!li) return;
		li.classList.add('done');
		const badge = li.querySelector('.n');
		if (badge) { badge.textContent = '✓'; badge.setAttribute('aria-hidden', 'true'); }
		if (li.querySelector('.step-done')) return;
		// The tick is visual; say it in words too.
		const done = document.createElement('span');
		done.className = 'sr-only step-done';
		const shared = globalThis.ClaudeCounter?.shared;
		done.textContent = shared?.t ? shared.t('stepDone', document.documentElement.lang) : 'Done';
		li.appendChild(done);
	};
	// Pin state is only observable where action.getUserSettings
	// exists (Chrome); elsewhere the step simply stays unticked.
	try {
		ext?.action?.getUserSettings?.()
			?.then((s) => { if (s?.isOnToolbar) markDone('pin'); })
			?.catch?.(() => {});
	} catch { /* not observable here */ }
	ext?.storage?.local?.get(['ccSnapshot', 'ccSettings'])
		?.then((stored) => {
			if (stored?.ccSnapshot?.usage) markDone('open');
			const s = stored?.ccSettings || {};
			if (s.alerts || s.resetAlerts || s.queueReminder || s.weeklyDigest) markDone('alerts');
		})
		?.catch?.(() => {});
})();
