/**
 * @file popup.js — Toolbar popup: last usage snapshot + settings.
 *
 * Reads/writes storage.local only (ccSnapshot from the content script,
 * ccSettings shared with content/background). No network requests.
 */
'use strict';

(() => {
	const shared = globalThis.ClaudeCounter.shared;
	const ext = globalThis.browser || globalThis.chrome;
	const $ = (id) => document.getElementById(id);

	// Demo seed for screenshots/tests: a harness may set
	// window.__CC_DEMO__ = { snapshot, settings } before this script runs.
	const demo = globalThis.__CC_DEMO__ || null;

	let settings = shared.normalizeSettings(demo?.settings);
	let snapshot = demo?.snapshot || null;

	function resetText(w) {
		if (!w?.resets_at) return '';
		const ms = Date.parse(w.resets_at);
		if (!Number.isFinite(ms)) return '';
		const diff = ms - Date.now();
		if (diff <= 0) return 'reset due — refresh on claude.ai';
		const minutes = Math.round(diff / 60000);
		if (minutes < 60) return `resets in ${minutes}m`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `resets in ${hours}h ${minutes % 60}m`;
		return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
	}

	function renderWindow(prefix, w) {
		const pct = w && typeof w.utilization === 'number' ? w.utilization : null;
		$(`${prefix}-pct`).textContent = pct === null ? '—' : `${Math.round(pct * 10) / 10}%`;
		const fill = $(`${prefix}-fill`);
		fill.style.width = `${pct === null ? 0 : Math.max(0, Math.min(100, pct))}%`;
		fill.classList.toggle('warn', pct !== null && pct >= 90);
		$(`${prefix}-reset`).textContent = resetText(w);
	}

	function render() {
		const usage = snapshot?.usage || null;
		renderWindow('session', usage?.five_hour);
		renderWindow('weekly', usage?.seven_day);
		$('empty').hidden = !!usage;

		const freshness = $('freshness');
		if (snapshot?.updatedAt) {
			const stale = shared.isStale(snapshot.updatedAt);
			freshness.textContent = stale
				? `Stale — last updated ${shared.formatAge(snapshot.updatedAt)}. Open claude.ai to refresh.`
				: `Updated ${shared.formatAge(snapshot.updatedAt)}`;
			freshness.classList.toggle('stale', stale);
		} else {
			freshness.textContent = '';
		}

		const showSponsored = shared.shouldShowSponsored(usage, settings);
		$('sponsored').hidden = !showSponsored;
		if (showSponsored) {
			const body = $('sponsored-body');
			body.replaceChildren();
			if (shared.SPONSORED.url) {
				const link = document.createElement('a');
				link.href = shared.SPONSORED.url;
				link.target = '_blank';
				link.rel = 'noreferrer sponsored';
				link.textContent = shared.SPONSORED.text;
				body.appendChild(link);
			} else {
				body.textContent = shared.SPONSORED.text;
			}
		}
		$('sponsored-reset').hidden = !settings.sponsoredDismissed;

		for (const input of document.querySelectorAll('[data-setting]')) {
			input.checked = !!settings[input.dataset.setting];
		}
	}

	async function saveSettings() {
		if (demo) return;
		await ext.storage.local.set({ ccSettings: settings });
	}

	for (const input of document.querySelectorAll('[data-setting]')) {
		input.addEventListener('change', async () => {
			const key = input.dataset.setting;
			if (key === 'alerts' && input.checked && ext?.permissions) {
				// Optional permission: only asked when the user opts in.
				const granted = await ext.permissions.request({ permissions: ['notifications'] });
				if (!granted) {
					input.checked = false;
					return;
				}
			}
			settings = { ...settings, [key]: input.checked };
			await saveSettings();
			render();
		});
	}

	$('sponsored-dismiss').addEventListener('click', async () => {
		settings = { ...settings, sponsoredDismissed: true };
		await saveSettings();
		render();
	});
	$('sponsored-reset').addEventListener('click', async () => {
		settings = { ...settings, sponsoredDismissed: false };
		await saveSettings();
		render();
	});

	if (demo) {
		$('version').textContent = 'demo';
		render();
		return;
	}

	$('version').textContent = `v${ext.runtime.getManifest().version}`;
	ext.storage.local.get(['ccSnapshot', 'ccSettings']).then((stored) => {
		snapshot = stored.ccSnapshot || null;
		settings = shared.normalizeSettings(stored.ccSettings);
		render();
	});
	ext.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (changes.ccSnapshot) snapshot = changes.ccSnapshot.newValue || null;
		if (changes.ccSettings) settings = shared.normalizeSettings(changes.ccSettings.newValue);
		render();
	});
})();
