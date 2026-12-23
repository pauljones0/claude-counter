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
	let context = demo?.context || null;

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

		const v2 = settings.showPace && shared.messagesLeftV2
			? shared.messagesLeftV2(history, usage, { model: context?.model, contextTokens: context?.planningTokens }) : null;
		const left = v2 ? v2.fresh : (settings.showPace ? shared.estimateMessagesLeft(history, usage) : null);
		const el = $('messages-left');
		el.hidden = left === null;
		if (left !== null) {
			el.textContent = left === 0
				? 'Session limit reached.'
				: `~${left} typical messages left this session${v2 && v2.thisChat !== v2.fresh ? ` (~${v2.thisChat} in this chat)` : ''} (from your local history).`;
		}
	}

	function renderExtras(usage) {
		// Buckets / credits / routines / plan — hidden when absent, never 0%.
		const bucketsEl = $('buckets');
		const bits = [];
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			bits.push(`${b.label} weekly: ${Math.round(b.pct * 10) / 10}%${b.resets_at ? ` · resets in ${shared.formatDurationMs(Date.parse(b.resets_at) - Date.now())}` : ''}`);
		}
		if (usage?.credits) {
			const c = usage.credits;
			const burn = shared.creditsBurn ? shared.creditsBurn(history, c) : null;
			bits.push(`Credits: ${c.balance !== undefined ? `balance ${shared.formatMoney(c.balance, c.currency)}` : ''}${c.spent !== undefined ? ` spent ${shared.formatMoney(c.spent, c.currency)}${c.limit ? ` / ${shared.formatMoney(c.limit, c.currency)}` : ''}` : ''}${burn?.perDay ? ` · ~${shared.formatMoney(burn.perDay, c.currency)}/day${burn.daysLeft ? `, ~${Math.floor(burn.daysLeft)}d left` : ''}` : ''}${burn?.breachProjected ? ' · projected to breach limit this month' : ''}`);
		}
		if (usage?.routines) bits.push(`Routines: ${usage.routines.used ?? '—'}${usage.routines.limit ? ` / ${usage.routines.limit}` : ''} runs`);
		if (usage?.plan) bits.push(`Plan: ${usage.plan}`);
		if (usage?.org?.name) bits.push(`Org: ${usage.org.name}`);
		bucketsEl.hidden = !bits.length;
		bucketsEl.replaceChildren(...bits.map((t) => { const d = document.createElement('div'); d.className = 'row'; d.textContent = t; return d; }));

		// Forecast + waste + drain
		const sf = shared.sessionForecast ? shared.sessionForecast(history, usage) : null;
		const wf = shared.weeklyForecast ? shared.weeklyForecast(history, usage) : null;
		const fEl = $('forecast');
		const fBits = [];
		if (sf?.label) fBits.push(`Session ${sf.label}${sf.willHitLimit ? ' · will hit limit' : ''}`);
		if (wf && wf.projectedFinishPct !== null && wf.projectedFinishPct !== undefined) {
			fBits.push(`Weekly → ~${Math.round(wf.projectedFinishPct)}% (${wf.method})${wf.requiredPerDay ? ` · ${wf.requiredPerDay.toFixed(1)}pt/day to use it all` : ''}${wf.resumeAtMs ? ` · pause until ${new Date(wf.resumeAtMs).toLocaleString([], { weekday: 'short', hour: 'numeric' })} to finish under cap` : ''}`);
		}
		fEl.hidden = !fBits.length || !settings.showPace;
		fEl.textContent = fBits.join(' · ');
		const waste = shared.wasteMath ? shared.wasteMath(usage, settings, wf) : null;
		const fit = shared.planFit ? shared.planFit(history) : null;
		const wEl = $('waste');
		wEl.hidden = !waste || waste.unusedPct < 5;
		if (!wEl.hidden) wEl.textContent = waste.label + (fit && fit.advice !== 'fits' ? ` · ${fit.label}` : '');
		const drain = shared.drainAnomaly ? shared.drainAnomaly(history) : null;
		const dEl = $('drain');
		dEl.hidden = !drain?.alert;
		if (drain?.alert) dEl.textContent = drain.label;

		// Context composition + advisor + API-equivalent
		const ctxEl = $('context');
		ctxEl.hidden = !context?.composition;
		if (context?.composition) {
			const colors = { history: 'var(--fill)', tools: 'var(--fill-weekly)', files: 'var(--ok)', project: 'var(--warn)' };
			const stack = $('composition');
			stack.replaceChildren(...context.composition.parts.map((part) => {
				const d = document.createElement('div');
				d.style.width = `${part.pctOfWindow}%`;
				d.style.background = colors[part.key] || 'var(--muted)';
				d.title = `${part.key}: ${part.tokens.toLocaleString()} (${Math.round(part.pctOfUsed)}% of used)`;
				return d;
			}));
			const cost = shared.apiEquivalentCost ? shared.apiEquivalentCost({ inputTokens: context.planningTokens || 0, model: context.model }) : null;
			$('context-detail').textContent = [
				context.calibrated?.label || '',
				`${Math.round(context.composition.pct)}% of ${(context.contextLimit || 200000).toLocaleString()} context`,
				context.turnsToFull ? `~${context.turnsToFull.turnsP90}–${context.turnsToFull.turnsP50} turns to full` : '',
				context.compaction?.compacted ? 'compaction summary detected' : '',
				context.cache?.penaltyUsd >= 0.05 ? context.cache.label : '',
				cost ? cost.label : ''
			].filter(Boolean).join(' · ');
			const msgs = shared.messagesLeftV2 ? shared.messagesLeftV2(history, usage, { model: context.model, contextTokens: context.planningTokens }) : null;
			const tips = settings.showAdvisor && shared.advisorTips
				? shared.advisorTips({ composition: context.composition, cache: context.cache, usage, messages: msgs }) : [];
			const aEl = $('advisor');
			aEl.hidden = !tips.length;
			aEl.textContent = tips.map((t) => `${t.text} (~${t.savingPct}% saving)`).join(' ');
		}

		// Heatmap
		const hm = settings.showHeatmap && shared.usageHeatmap ? shared.usageHeatmap(history) : null;
		$('heatmap-section').hidden = !hm?.hasData;
		if (hm?.hasData) {
			const grid = $('heatmap');
			grid.replaceChildren(...hm.grid.flatMap((row, day) => row.map((v, hour) => {
				const d = document.createElement('div');
				d.style.opacity = v ? String(0.15 + 0.85 * (v / hm.max)) : '1';
				if (v) d.style.background = 'var(--fill)';
				d.title = `${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][day]} ${hour}:00 — ${v.toFixed(1)}pt`;
				return d;
			})));
		}

		// Settings inputs (non-checkbox)
		$('badge-mode').value = settings.badgeMode;
		if (document.activeElement !== $('plan-price')) $('plan-price').value = settings.planPrice ?? '';
		if (document.activeElement !== $('plan-currency')) $('plan-currency').value = settings.planCurrency;
		if (document.activeElement !== $('alert-thresholds')) $('alert-thresholds').value = settings.alertThresholds.join(', ');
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

		renderExtras(usage);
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

	$('import-history').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		if (!file || !shared.parseHistoryImport) return;
		const imported = shared.parseHistoryImport(await file.text());
		if (!imported) return;
		history = shared.mergeHistory(history, imported);
		if (!demo) await ext.storage.local.set({ ccHistory: history });
		render();
	});
	$('badge-mode').addEventListener('change', async () => {
		settings = { ...settings, badgeMode: $('badge-mode').value };
		await saveSettings(); render();
	});
	const savePrice = async () => {
		const price = parseFloat($('plan-price').value);
		settings = shared.normalizeSettings({ ...settings, planPrice: price > 0 ? price : null, planCurrency: $('plan-currency').value || 'USD' });
		await saveSettings(); render();
	};
	$('plan-price').addEventListener('change', savePrice);
	$('plan-currency').addEventListener('change', savePrice);
	$('alert-thresholds').addEventListener('change', async () => {
		const th = $('alert-thresholds').value.split(',').map((x) => parseFloat(x)).filter((n) => n > 0 && n <= 100);
		settings = shared.normalizeSettings({ ...settings, alertThresholds: th.length ? th : [80, 95] });
		await saveSettings(); render();
	});

	if (demo) {
		$('version').textContent = 'demo';
		render();
		return;
	}

	$('version').textContent = `v${ext.runtime.getManifest().version}`;
	ext.storage.local.get(['ccSnapshot', 'ccSettings', 'ccHistory', 'ccContext']).then((stored) => {
		snapshot = stored.ccSnapshot || null;
		settings = shared.normalizeSettings(stored.ccSettings);
		history = shared.normalizeHistory(stored.ccHistory);
		context = stored.ccContext || null;
		render();
	});
	ext.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (changes.ccSnapshot) snapshot = changes.ccSnapshot.newValue || null;
		if (changes.ccSettings) settings = shared.normalizeSettings(changes.ccSettings.newValue);
		if (changes.ccHistory) history = shared.normalizeHistory(changes.ccHistory.newValue);
		if (changes.ccContext) context = changes.ccContext.newValue || null;
		render();
	});
})();
