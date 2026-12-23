/**
 * @file popup.js — Toolbar popup: usage, pace, local history, settings.
 *
 * Reads/writes storage.local only (ccSnapshot/ccHistory from the content
 * script, ccSettings shared everywhere). Exports are generated locally
 * as file downloads. No network requests.
 */
'use strict';

(() => {
	const shared = globalThis.ClaudeCounter.shared;
	const ext = globalThis.browser || globalThis.chrome;
	const $ = (id) => document.getElementById(id);

	// Demo seed for screenshots/tests: a harness may set
	// window.__CC_DEMO__ = { snapshot, settings, history } first.
	const demo = globalThis.__CC_DEMO__ || null;
	const locale = (globalThis.navigator?.language || 'en').slice(0, 2);

	let settings = shared.normalizeSettings(demo?.settings);
	let snapshot = demo?.snapshot || null;
	let history = shared.normalizeHistory(demo?.history);

	for (const el of document.querySelectorAll('[data-i18n]')) {
		el.textContent = shared.t(el.dataset.i18n, locale);
	}

	function resetText(w) {
		const ms = shared.parseResetMs(w?.resets_at);
		if (!ms) return '';
		const diff = ms - Date.now();
		if (diff <= 0) return 'reset due — refresh on claude.ai';
		return `resets in ${shared.formatDurationMs(diff)}`;
	}

	function renderWindow(prefix, w, pace) {
		const pct = w && typeof w.utilization === 'number' ? w.utilization : null;
		$(`${prefix}-pct`).textContent = pct === null ? '—' : `${Math.round(pct * 10) / 10}%`;
		const fill = $(`${prefix}-fill`);
		fill.style.width = `${pct === null ? 0 : Math.max(0, Math.min(100, pct))}%`;
		fill.classList.toggle('warn', pct !== null && pct >= 90);
		const bar = $(`${prefix}-bar`);
		if (pct === null) bar.removeAttribute('aria-valuenow');
		else bar.setAttribute('aria-valuenow', String(Math.round(pct)));
		$(`${prefix}-reset`).textContent = resetText(w);
		const paceEl = $(`${prefix}-pace`);
		const marker = $(`${prefix}-marker`);
		if (settings.showPace && pace && pace.expectedPct !== null) {
			paceEl.textContent = shared.paceText(pace);
			paceEl.className = pace.status === 'over' ? 'pace-over' : pace.status === 'under' ? 'pace-under' : '';
			marker.hidden = false;
			marker.style.left = `${Math.max(0, Math.min(100, pace.expectedPct))}%`;
			marker.title = 'Even-pace marker';
		} else {
			paceEl.textContent = '';
			paceEl.className = '';
			marker.hidden = true;
		}
	}

	function sparkPoints(series) {
		if (series.length < 2) return '';
		const t0 = series[0].t;
		const span = Math.max(1, series[series.length - 1].t - t0);
		return series
			.map((pt) => `${(((pt.t - t0) / span) * 272).toFixed(1)},${(46 - (Math.max(0, Math.min(100, pt.pct)) / 100) * 44).toFixed(1)}`)
			.join(' ');
	}

	function renderHistory(usage) {
		const trend = shared.trendSummary(history);
		const hasTrend = trend.session.length >= 2 || trend.weekly.length >= 2;
		// SVG elements don't reflect the hidden property; use the attribute.
		$('sparkline').toggleAttribute('hidden', !hasTrend);
		$('history-empty').hidden = trend.points > 0;
		if (hasTrend) {
			$('spark-session').setAttribute('points', sparkPoints(trend.session));
			$('spark-weekly').setAttribute('points', sparkPoints(trend.weekly));
		}
		const delta = trend.sessionDelta24h;
		$('history-delta').textContent = delta === null ? ''
			: `session ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}pt / 24h`;
		$('export-csv').disabled = trend.points === 0;
		$('export-json').disabled = trend.points === 0;
		$('clear-history').disabled = trend.points === 0;

		const left = settings.showPace ? shared.estimateMessagesLeft(history, usage) : null;
		const el = $('messages-left');
		el.hidden = left === null;
		if (left !== null) {
			el.textContent = left === 0
				? 'Session limit reached.'
				: `~${left} typical message${left === 1 ? '' : 's'} left this session (from your local history).`;
		}
	}

	function render() {
		const usage = snapshot?.usage || null;
		const pace = shared.paceForecast(usage);
		renderWindow('session', usage?.five_hour, pace.five_hour);
		renderWindow('weekly', usage?.seven_day, pace.seven_day);
		$('welcome').hidden = settings.welcomeDismissed;
		$('empty').hidden = !!usage || snapshot?.state === 'no-limits';
		const noLimits = $('no-limits');
		noLimits.hidden = snapshot?.state !== 'no-limits';
		if (!noLimits.hidden) noLimits.textContent = shared.t('noLimits', locale);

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

		renderHistory(usage);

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

	function download(filename, text, type) {
		const url = URL.createObjectURL(new Blob([text], { type }));
		const a = document.createElement('a');
		a.href = url;
		a.download = filename;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 5000);
	}

	$('export-csv').addEventListener('click', () => {
		download('claude-counter-history.csv', shared.historyToCsv(history), 'text/csv');
	});
	$('export-json').addEventListener('click', () => {
		download('claude-counter-history.json', shared.historyToJson(history), 'application/json');
	});
	$('clear-history').addEventListener('click', async () => {
		history = [];
		if (!demo) await ext.storage.local.set({ ccHistory: [] });
		render();
	});
	$('welcome-dismiss').addEventListener('click', async () => {
		settings = { ...settings, welcomeDismissed: true };
		await saveSettings();
		render();
	});

	for (const input of document.querySelectorAll('[data-setting]')) {
		input.addEventListener('change', async () => {
			const key = input.dataset.setting;
			if (key === 'alerts' && input.checked && ext?.permissions) {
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
	ext.storage.local.get(['ccSnapshot', 'ccSettings', 'ccHistory']).then((stored) => {
		snapshot = stored.ccSnapshot || null;
		settings = shared.normalizeSettings(stored.ccSettings);
		history = shared.normalizeHistory(stored.ccHistory);
		render();
	});
	ext.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (changes.ccSnapshot) snapshot = changes.ccSnapshot.newValue || null;
		if (changes.ccSettings) settings = shared.normalizeSettings(changes.ccSettings.newValue);
		if (changes.ccHistory) history = shared.normalizeHistory(changes.ccHistory.newValue);
		render();
	});
})();
