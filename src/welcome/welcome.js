'use strict';
// Welcome/guide page: static content plus a storage-aware checklist.
// Reads storage.local only (no writes, no network): a step ticks
// itself when the extension can tell it is already done.
document.documentElement.lang = (navigator.language || 'en').slice(0, 2);

(() => {
	const ext = globalThis.browser || globalThis.chrome;
	const markDone = (step) => {
		const li = document.querySelector(`[data-step="${step}"]`);
		if (!li) return;
		li.classList.add('done');
		const badge = li.querySelector('.n');
		if (badge) badge.textContent = '✓';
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
