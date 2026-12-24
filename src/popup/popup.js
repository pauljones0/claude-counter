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
	let locale = shared.resolveLocale ? shared.resolveLocale(globalThis.navigator?.language, demo?.settings?.language) : 'en';
	function applyLocale() { if (document.documentElement) document.documentElement.lang = locale; for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = shared.t(el.dataset.i18n, locale); }

	let settings = shared.normalizeSettings(demo?.settings);
	let snapshot = demo?.snapshot || null;
	let history = shared.normalizeHistory(demo?.history);
	let context = demo?.context || null;
	let profiles = demo?.profiles || null;
	let draft = demo?.draft || null;
	let observations = demo?.observations || [];

	applyLocale();

	function resetText(w) {
		return shared.resetLabel ? shared.resetLabel(w) : '';
	}

	function renderWindow(prefix, w, pace, isBinding) {
		const pct = w && typeof w.utilization === 'number' ? w.utilization : null;
		// One number, whole percent: % left (or % used if the user flipped
		// the setting). The bar fill IS that number and the tick is even
		// pace in the same direction — fill past the tick means on track.
		// (Round 3 filled the bar with % used under a % left headline:
		// the bar said the opposite of the number. Never again.)
		const leadLeft = settings.usageDisplay !== 'used';
		const pctEl = $(`${prefix}-pct`);
		const shown = pct === null ? null : Math.max(0, Math.min(100, leadLeft ? 100 - pct : pct));
		if (pct === null) {
			pctEl.textContent = '—';
		} else {
			pctEl.textContent = `${Math.round(shown)}%`;
			const unit = document.createElement('span');
			unit.className = 'pct-unit';
			unit.textContent = leadLeft ? ' left' : ' used';
			pctEl.appendChild(unit);
		}
		$(`${prefix}-binding`).hidden = !isBinding || pct === null;
		const fill = $(`${prefix}-fill`);
		fill.style.width = `${shown === null ? 0 : Math.round(shown * 10) / 10}%`;
		// One status colour per window: fill and verdict share it.
		const severity = shared.severityFor ? shared.severityFor(pct, pace) : null;
		fill.className = `fill${severity ? ` sev-${severity}` : ''}`;
		const bar = $(`${prefix}-bar`);
		bar.setAttribute('aria-label', `${prefix === 'session' ? 'Session' : 'Weekly'}, percent ${leadLeft ? 'left' : 'used'}`);
		if (pct === null) { bar.removeAttribute('aria-valuenow'); bar.removeAttribute('aria-valuetext'); }
		else {
			bar.setAttribute('aria-valuenow', String(Math.round(shown)));
			bar.setAttribute('aria-valuetext',
				`${prefix}: ${Math.round(shown)}% ${leadLeft ? 'left' : 'used'}${isBinding ? ', runs out first' : ''}${resetText(w) ? ', ' + resetText(w) : ''}`);
		}
		$(`${prefix}-reset`).textContent = resetText(w);
		const paceEl = $(`${prefix}-pace`);
		const marker = $(`${prefix}-marker`);
		const tickLabel = $(`${prefix}-tick-label`);
		const verdict = settings.showPace && shared.paceVerdict ? shared.paceVerdict(pace) : null;
		if (verdict) {
			paceEl.textContent = `${verdict.shape} ${verdict.label}`;
			paceEl.className = `verdict${severity ? ` sev-${severity}` : ''}`;
			paceEl.title = shared.paceText(pace);
			paceEl.hidden = false;
			const tick = Math.max(0, Math.min(100, leadLeft ? 100 - pace.expectedPct : pace.expectedPct));
			marker.hidden = false;
			marker.style.left = `${Math.round(tick * 10) / 10}%`;
			marker.title = 'Even pace: fill past this tick means on track';
			// Label rides with the tick itself; no legend row. Clamped so
			// it never spills out of the popup at the edges.
			tickLabel.hidden = false;
			tickLabel.style.left = `${Math.round(Math.max(11, Math.min(89, tick)) * 10) / 10}%`;
		} else {
			paceEl.textContent = '';
			paceEl.className = 'verdict';
			paceEl.hidden = true;
			marker.hidden = true;
			tickLabel.hidden = true;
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
		const range = v2?.range || (settings.showPace && shared.estimateMessagesRange
			? shared.estimateMessagesRange(history, usage) : null);
		const el = $('messages-left');
		el.hidden = !range;
		if (range) {
			el.textContent = range.high === 0
				? 'Session limit reached'
				: `About ${range.low === range.high ? range.high : `${range.low}–${range.high}`} messages left in this session${v2 && v2.thisChat !== v2.fresh ? ` · about ${v2.thisChat} in this chat` : ''}`;
		}
	}

	function renderExtras(usage) {
		// Buckets / credits / routines / plan — hidden when absent, never 0%.
		const bucketsEl = $('buckets');
		const bits = [];
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number') continue;
			bits.push(`${b.label || b.key || 'Limit'} weekly: ${Math.round(Math.max(0, 100 - b.pct))}% left${b.resets_at ? ` · ${shared.resetLabel(b)}` : ''}`);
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
		const contextFresh = context?.composition && Array.isArray(context.composition.parts)
			&& Date.now() - (context.updatedAt || 0) < 24 * 3600000;
		ctxEl.hidden = !contextFresh;
		if (contextFresh) {
			const colors = { history: 'var(--accent)', tools: 'var(--accent-soft)', files: 'var(--muted)', project: 'var(--fg)' };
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
				if (v) d.style.background = 'var(--accent)';
				d.title = `${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][day]} ${hour}:00 — ${v.toFixed(1)}pt`;
				return d;
			})));
		}

		// Pre-send forecast + burn split + provenance (estimated/modelled)
		const preEl = $('pre-send');
		const pre = settings.showPreSendForecast && draft?.forecast && Date.now() - (draft.updatedAt || 0) < 30 * 60000 ? draft.forecast : null;
		preEl.hidden = !pre;
		if (pre) {
			const acc = shared.forecastAccuracy ? shared.forecastAccuracy(observations) : null;
			preEl.textContent = `Draft: ${pre.label}${acc?.samples ? ` · ${acc.label}` : ''}`;
		}
		const split = shared.burnRateSplit ? shared.burnRateSplit(history, { model: context?.model }) : null;
		const splitEl = $('burn-split');
		splitEl.hidden = !split;
		if (split) splitEl.textContent = split.label + (split.routineAdvisor ? ` · ${split.routineAdvisor}` : '');
		const budget = shared.dailyBudget ? shared.dailyBudget(usage) : null;
		const budgetEl = $('daily-budget');
		budgetEl.hidden = !budget;
		if (budget) budgetEl.textContent = budget.label;
		const replyCost = shared.replyCostStats ? shared.replyCostStats(observations, usage, context?.conversationId || null) : null;
		const replyEl = $('reply-cost');
		replyEl.hidden = !replyCost;
		if (replyCost) replyEl.textContent = replyCost.label + (replyCost.expensiveChat ? ` · ${replyCost.expensiveChat.label}` : '');
		const peak = shared.pacificPeakInfo ? shared.pacificPeakInfo(Date.now(), settings, usage) : null;
		const peakEl = $('peak-info');
		peakEl.hidden = !peak;
		if (peak) peakEl.textContent = peak.deferAdvice ? `${peak.label} · ${peak.deferAdvice}` : peak.label;
		const work = usage?.seven_day && shared.workingPace
			? shared.workingPace(usage.seven_day, Date.now(), settings) : null;
		const workEl = $('working-pace');
		workEl.hidden = !work;
		if (work) workEl.textContent = `Weekly, counting working hours only: ${work.label}`;
		const provEl = $('provenance');
		const provRows = shared.provenanceRows ? shared.provenanceRows(usage, context) : [];
		provEl.hidden = !provRows.length;
		if (provRows.length) provEl.textContent = provRows.map((r) => `${r.label}: ${r.provenance}`).join(' · ');
		// Enterprise / API spend when a payload carried it
		if (usage?.enterprise || usage?.apiSpend) {
			const bits2 = [];
			if (usage.enterprise) bits2.push(`Enterprise: ${shared.formatMoney(usage.enterprise.spent, usage.enterprise.currency)}${usage.enterprise.limit ? ` / ${shared.formatMoney(usage.enterprise.limit, usage.enterprise.currency)}` : ''}`);
			if (usage.apiSpend) bits2.push(`API spend: ${shared.formatMoney(usage.apiSpend.spent, usage.apiSpend.currency)}${usage.apiSpend.keys?.length ? ` · top keys: ${usage.apiSpend.keys.slice(0, 3).map((k) => k.name).join(', ')}` : ''}`);
			const extra = document.createElement('div');
			extra.className = 'row';
			extra.textContent = bits2.join(' · ');
			bucketsEl.hidden = false;
			bucketsEl.appendChild(extra);
		}

		// Multi-account profiles side by side
		const profileRows = shared.listProfiles ? shared.listProfiles(profiles) : [];
		$('profiles-section').hidden = profileRows.length < 2;
		if (profileRows.length >= 2) {
			$('profiles').replaceChildren(...profileRows.map((r) => {
				const d = document.createElement('div');
				d.className = 'row';
				d.textContent = `${r.label}${r.plan ? ` (${r.plan})` : ''}: ${r.sessionPct === null ? 'no 5h limit' : `session ${Math.round(100 - r.sessionPct)}% left`} · weekly ${r.weeklyPct === null ? '—' : `${Math.round(100 - r.weeklyPct)}% left`} · updated ${r.updatedAt ? shared.formatAge(r.updatedAt) : 'never'}`;
				return d;
			}));
		}

		// Attribution + period comparison + digest/snapshot export
		const attr = settings.showAttribution && shared.attributionBreakdown
			? shared.attributionBreakdown(history, 'model') : null;
		$('attribution-section').hidden = !attr?.rows?.length;
		if (attr?.rows?.length) {
			$('attribution').replaceChildren(...attr.rows.slice(0, 6).map((r) => {
				const d = document.createElement('div');
				d.className = 'row';
				d.textContent = `${r.key}: ${r.points.toFixed(1)}pt (${Math.round(r.share * 100)}%)`;
				return d;
			}));
			const summary = shared.attributionSummary ? shared.attributionSummary(attr.rows.map((r) => ({ label: r.key, points: r.points }))) : null;
		$('attribution-summary').textContent = summary ? summary.text : '';
		const cmp = shared.periodComparison ? shared.periodComparison(history) : null;
			$('period-compare').textContent = cmp ? cmp.windows
				.filter((w) => w.current > 0 || w.hasPrevious)
				.map((w) => `${w.days}d: ${w.current.toFixed(1)}pt${w.hasPrevious ? ` (${w.changePct >= 0 ? '+' : ''}${w.changePct.toFixed(0)}% vs prior)` : ''}`)
				.join(' · ') : '';
		}

		// Settings inputs (non-checkbox)
		$('badge-mode').value = settings.badgeMode;
		$('language').value = settings.language;
		if (document.activeElement !== $('plan-price')) $('plan-price').value = settings.planPrice ?? '';
		if (document.activeElement !== $('plan-currency')) $('plan-currency').value = settings.planCurrency;
		if (document.activeElement !== $('alert-thresholds')) $('alert-thresholds').value = settings.alertThresholds.join(', ');
		$('usage-display').value = settings.usageDisplay;
		$('effort-level').value = settings.effortLevel;
		if (document.activeElement !== $('peak-start')) $('peak-start').value = settings.peakStartHour;
		if (document.activeElement !== $('peak-end')) $('peak-end').value = settings.peakEndHour;
		if (document.activeElement !== $('peak-multiplier')) $('peak-multiplier').value = settings.peakMultiplier;
		$('peak-mode').value = settings.peakMode;
		if (document.activeElement !== $('work-start')) $('work-start').value = settings.workStartHour;
		if (document.activeElement !== $('work-end')) $('work-end').value = settings.workEndHour;
	}

	// Freshness is a quiet footer line, not header furniture: the
	// header is title + refresh, the recommendation leads, and how
	// old the numbers are sits under them. Only stale/refused earns
	// the risk colour (same status system as the bars).
	function renderFreshness() {
		const el = $('freshness');
		const staleInfo = shared.snapshotStaleInfo ? shared.snapshotStaleInfo(snapshot) : null;
		let text = '';
		let stale = false;
		if (snapshot?.state === 'limit-refused') {
			text = `Limit reached${snapshot.resetsAtMs ? ` · resets in ${shared.formatDurationMs(snapshot.resetsAtMs - Date.now())}` : ''}`;
			stale = true;
		} else if (snapshot?.state === 'no-limits') {
			text = '';
		} else if (staleInfo) {
			text = staleInfo.stale
				? `Updated ${shared.formatAge(snapshot.updatedAt)} — open claude.ai to refresh`
				: `Updated ${shared.formatAge(snapshot.updatedAt)}`;
			stale = staleInfo.stale;
		}
		el.textContent = text;
		el.hidden = !text;
		el.classList.toggle('stale', stale);
	}

	function render() {
		const usage = snapshot?.usage || null;
		locale = shared.resolveLocale ? shared.resolveLocale(globalThis.navigator?.language, settings.language) : locale; applyLocale();
		const evts = demo?.events || (shared.detectEvents && snapshot?.previousUsage ? shared.detectEvents(snapshot.previousUsage, usage, Date.now(), { currAt: snapshot.updatedAt || null, prevAt: snapshot.previousUsageAt || null }) : []);
		$('events-section').hidden = !evts.length;
		if (evts.length) $('events').replaceChildren(...evts.map((e) => { const d = document.createElement('p'); d.textContent = e.text; if (e.severity === 'warn') d.className = 'warn-text'; return d; }));
		const pace = shared.paceForecast(usage);
		const binding = shared.bindingUsage ? shared.bindingUsage(usage) : null;
		$('session-block').hidden = !!(usage && !usage.five_hour && usage.seven_day);
		renderWindow('session', usage?.five_hour, pace.five_hour, binding?.key === 'five_hour');
		renderWindow('weekly', usage?.seven_day, pace.seven_day, binding?.key === 'seven_day');
		// A per-model bucket can run out before either headline window;
		// name it in plain words rather than leaving it unmarked.
		const bindingNote = $('binding-note');
		const bucketBinds = binding && binding.key !== 'five_hour' && binding.key !== 'seven_day';
		bindingNote.hidden = !bucketBinds;
		if (bucketBinds) {
			bindingNote.textContent = `${binding.label || binding.key} runs out first · ${Math.round(Math.max(0, 100 - binding.pct))}% left`;
		}
		const rec = usage && shared.recommendation ? shared.recommendation(usage, pace) : null;
		$('recommendation').hidden = !rec;
		$('recommendation').textContent = rec || '';
		renderFreshness();
		$('empty').hidden = !!usage || snapshot?.state === 'no-limits';
		const noLimits = $('no-limits');
		noLimits.hidden = snapshot?.state !== 'no-limits';
		if (!noLimits.hidden) noLimits.textContent = shared.t('noLimits', locale);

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
		observations = [];
		if (profiles) for (const p of Object.values(profiles)) if (p) p.history = [];
		if (!demo) await ext.storage.local.set({ ccHistory: [], ccForecastLog: [], ccProfiles: profiles || {} });
		render();
	});
	for (const input of document.querySelectorAll('[data-setting]')) {
		input.addEventListener('change', async () => {
			const key = input.dataset.setting;
			if (['alerts', 'queueReminder', 'resetAlerts', 'weeklyDigest'].includes(key) && input.checked && ext?.permissions) {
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

	// Refresh affordance: ask any open claude.ai tab (via a storage flag
	// the content script watches — no new permission) to re-fetch usage.
	// The spinner clears when a newer snapshot lands, or after a timeout
	// with a plain hint if no tab answered.
	let refreshTimer = null;
	function stopRefreshing(hint) {
		clearTimeout(refreshTimer);
		refreshTimer = null;
		const btn = $('refresh');
		btn.classList.remove('spinning');
		btn.disabled = false;
		if (hint) { const el = $('freshness'); el.textContent = hint; el.hidden = false; }
	}
	$('refresh').addEventListener('click', async () => {
		const btn = $('refresh');
		if (btn.disabled) return;
		btn.disabled = true;
		btn.classList.add('spinning');
		{ const el = $('freshness'); el.textContent = 'Refreshing…'; el.hidden = false; }
		if (demo) { refreshTimer = setTimeout(() => { stopRefreshing(); renderFreshness(); }, 600); return; }
		await ext.storage.local.set({ ccRefreshRequest: Date.now() });
		refreshTimer = setTimeout(() => stopRefreshing('Open claude.ai to refresh'), 5000);
	});

	$('import-history').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		e.target.value = ''; // allow re-importing the same file
		if (!file || file.size > 5 * 1024 * 1024 || !shared.parseHistoryImport) return;
		const imported = shared.parseHistoryImport(await file.text());
		if (!imported) return;
		history = shared.mergeHistory(history, imported);
		if (!demo) await ext.storage.local.set({ ccHistory: history });
		render();
	});
	$('language').addEventListener('change', async () => { settings = { ...settings, language: $('language').value }; await saveSettings(); render(); });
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

	$('usage-display').addEventListener('change', async () => {
		settings = { ...settings, usageDisplay: $('usage-display').value };
		await saveSettings(); render();
	});
	$('effort-level').addEventListener('change', async () => {
		settings = { ...settings, effortLevel: $('effort-level').value };
		await saveSettings(); render();
	});
	const savePeak = async () => {
		settings = shared.normalizeSettings({ ...settings,
			peakStartHour: parseFloat($('peak-start').value),
			peakEndHour: parseFloat($('peak-end').value),
			peakMultiplier: parseFloat($('peak-multiplier').value) });
		await saveSettings(); render();
	};
	for (const id of ['peak-start', 'peak-end', 'peak-multiplier']) $(id).addEventListener('change', savePeak);
	$('peak-mode').addEventListener('change', async () => {
		settings = shared.normalizeSettings({ ...settings, peakMode: $('peak-mode').value });
		await saveSettings(); render();
	});
	const saveWork = async () => {
		settings = shared.normalizeSettings({ ...settings,
			workStartHour: parseFloat($('work-start').value),
			workEndHour: parseFloat($('work-end').value) });
		await saveSettings(); render();
	};
	for (const id of ['work-start', 'work-end']) $(id).addEventListener('change', saveWork);
	$('export-digest').addEventListener('click', () => {
		if (!shared.weeklyDigest) return;
		const digest = shared.weeklyDigest(history, snapshot?.usage || null);
		download(`claude-counter-digest-${digest.weekKey}.md`, digest.markdown, 'text/markdown');
	});
	$('export-snapshot').addEventListener('click', () => {
		if (!shared.snapshotExport) return;
		const snap = shared.snapshotExport({ usage: snapshot?.usage || null, history, context, settings, updatedAt: snapshot?.updatedAt || Date.now() });
		download('claude-counter-snapshot.json', JSON.stringify(snap, null, 2) + '\n', 'application/json');
	});

	if (demo) {
		render();
		return;
	}

	$('version').textContent = `v${ext.runtime.getManifest().version} · `;
	ext.storage.local.get(['ccSnapshot', 'ccSettings', 'ccHistory', 'ccContext', 'ccProfiles', 'ccDraft', 'ccForecastLog']).then((stored) => {
		snapshot = stored.ccSnapshot || null;
		settings = shared.normalizeSettings(stored.ccSettings);
		history = shared.normalizeHistory(stored.ccHistory);
		context = stored.ccContext || null;
		profiles = stored.ccProfiles || null;
		draft = stored.ccDraft || null;
		observations = stored.ccForecastLog || [];
		render();
	});
	let renderQueued = false;
	const queueRender = () => {
		if (renderQueued) return;
		renderQueued = true;
		globalThis.requestAnimationFrame(() => { renderQueued = false; render(); });
	};
	ext.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (!['ccSnapshot', 'ccSettings', 'ccHistory', 'ccContext', 'ccProfiles', 'ccDraft', 'ccForecastLog']
			.some((k) => changes[k])) return;
		if (changes.ccSnapshot) { snapshot = changes.ccSnapshot.newValue || null; if (refreshTimer) stopRefreshing(); }
		if (changes.ccSettings) settings = shared.normalizeSettings(changes.ccSettings.newValue);
		if (changes.ccHistory) history = shared.normalizeHistory(changes.ccHistory.newValue);
		if (changes.ccContext) context = changes.ccContext.newValue || null;
		if (changes.ccProfiles) profiles = changes.ccProfiles.newValue || null;
		if (changes.ccDraft) draft = changes.ccDraft.newValue || null;
		if (changes.ccForecastLog) observations = changes.ccForecastLog.newValue || [];
		queueRender();
	});
	// Countdowns/freshness/peak must not freeze while popup is open.
	setInterval(queueRender, 30000);
})();
