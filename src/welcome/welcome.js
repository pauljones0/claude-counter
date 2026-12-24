'use strict';
// Welcome/guide page: static content plus a storage-aware checklist.
// Reads storage.local only (no writes, no network): a step ticks
// itself, live, when the extension can tell it is already done.
(() => {
	const shared = globalThis.ClaudeCounter?.shared;
	const ext = globalThis.browser || globalThis.chrome;
	let shortcut = '';

	function applyLanguage(language) {
		const locale = shared?.resolveLocale
			? shared.resolveLocale(navigator.language, language) : (navigator.language || 'en').slice(0, 2);
		document.documentElement.lang = locale;
		if (!shared?.t) return;
		for (const el of document.querySelectorAll('[data-i18n]')) {
			el.textContent = shared.t(el.dataset.i18n, locale);
		}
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
	}

	async function refresh() {
		const stored = await ext.storage.local.get(['ccSnapshot', 'ccSettings']);
		const s = stored?.ccSettings || {};
		applyLanguage(s.language || null);
		// A plan that reports no limits has still connected.
		setStep('open', !!stored?.ccSnapshot?.usage || stored?.ccSnapshot?.state === 'no-limits');
		setStep('alerts', !!(s.alerts || s.resetAlerts || s.queueReminder || s.weeklyDigest));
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

	applyLanguage(null);
	if (!ext?.storage?.local) return;
	const quiet = () => { /* not observable here */ };
	loadShortcut().catch(quiet).then(refresh).catch(quiet);
	refreshPin().catch(quiet);
	ext.storage.onChanged?.addListener((changes, area) => {
		if (area === 'local' && (changes.ccSnapshot || changes.ccSettings)) refresh().catch(quiet);
	});
	// Pinning fires no event; look again when the user comes back.
	globalThis.addEventListener?.('focus', () => { refreshPin().catch(quiet); });
})();
