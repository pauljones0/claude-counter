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
	let appliedLocale = null;
	function applyLocale() {
		if (locale === appliedLocale) return; // static strings already in place
		appliedLocale = locale;
		if (document.documentElement) document.documentElement.lang = locale;
		for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = shared.t(el.dataset.i18n, locale);
		for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', shared.t(el.dataset.i18nAria, locale));
	}
	const tr = (key, vars) => (shared.tf ? shared.tf(key, locale, vars) : shared.t(key, locale));

	let settings = shared.normalizeSettings(demo?.settings);
	let snapshot = demo?.snapshot || null;
	let history = shared.normalizeHistory(demo?.history);
	let context = demo?.context || null;
	let profiles = demo?.profiles || null;
	let draft = demo?.draft || null;
	let observations = demo?.observations || [];
	let heatmapHistory = null; // history the heatmap grid was built from
	let heatmapHasData = false;

	/** All popup writes go through the background single-writer store
	 * (merge + serialization across origins); direct set is fallback. */
	async function storeWrite(write, opts = {}) {
		if (demo) return;
		if (ext.runtime?.sendMessage) {
			try {
				const res = await ext.runtime.sendMessage({ type: 'cc:storage-write', write, ...opts });
				if (res?.ok) return res.merged;
			} catch { /* fall through to direct */ }
		}
		// Fallback still merges (tombstone/newer-wins/sticky rules);
		// a raw set would bypass the contract exactly when it matters.
		const keys = [...new Set([...Object.keys(write), 'ccHistoryClearedAt'])];
		const stored = await ext.storage.local.get(keys);
		const merged = shared.mergeStorageWrite(stored, write, opts);
		await ext.storage.local.set(merged);
		return merged;
	}

	applyLocale();

	function resetText(w) {
		return shared.resetLabel ? shared.resetLabel(w, Date.now(), locale) : '';
	}

	function renderWindow(prefix, w, label, tightest = false) {
		const pct = w && typeof w.utilization === 'number' ? w.utilization : null;
		// Quiet supporting bar: % left (or % used if flipped) + reset.
		// No tick, no Low pill, no per-window verdict — the hero and
		// the one verdict above say it once.
		const leadLeft = settings.usageDisplay !== 'used';
		const pctEl = $(`${prefix}-pct`);
		const shown = pct === null ? null : Math.max(0, Math.min(100, leadLeft ? 100 - pct : pct));
		if (pct === null) {
			pctEl.textContent = '—';
		} else {
			pctEl.textContent = `${Math.round(shown)}%`;
			const unit = document.createElement('span');
			unit.className = 'pct-unit';
			unit.textContent = leadLeft ? ` ${shared.t('left', locale)}` : ` ${shared.t('used', locale)}`;
			pctEl.appendChild(unit);
		}
		const fill = $(`${prefix}-fill`);
		// Width lands instantly (no CSS transition), so the fill
		// always pixel-matches the label beside it.
		fill.style.width = `${shown === null ? 0 : Math.round(shown)}%`;
		// Severity colour, one rule: tightest bar accent, any bar
		// under 10% left red (red wins), the rest charcoal.
		fill.className = `fill${tightest ? ' binding' : ''}${pct !== null && 100 - pct < 10 ? ' low' : ''}`;
		const reset = resetText(w);
		const bar = $(`${prefix}-bar`);
		const name = label || (prefix === 'session' ? shared.t('sessionShort', locale) : shared.t('weeklyShort', locale));
		bar.setAttribute('aria-label', `${name}, percent ${leadLeft ? shared.t('left', locale) : shared.t('used', locale)}`);
		if (pct === null) { bar.removeAttribute('aria-valuenow'); bar.removeAttribute('aria-valuetext'); }
		else {
			bar.setAttribute('aria-valuenow', String(Math.round(shown)));
			bar.setAttribute('aria-valuetext',
				`${name}: ${Math.round(shown)}% ${leadLeft ? shared.t('left', locale) : shared.t('used', locale)}${reset ? ', ' + reset : ''}`);
		}
		$(`${prefix}-reset`).textContent = reset;
		$(`${prefix}-meta`).hidden = !reset;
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
		$('spark-legend').hidden = !hasTrend;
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
		let range = v2?.range || (settings.showPace && shared.estimateMessagesRange
			? shared.estimateMessagesRange(history, usage) : null);
		// Hero window is the session, or the week on no-session plans.
		// A weekly limit already reached caps messages at zero too.
		const weeklyPct = typeof usage?.seven_day?.utilization === 'number' ? usage.seven_day.utilization : null;
		const heroWeekly = !usage?.five_hour || (weeklyPct !== null && weeklyPct >= 100);
		if (heroWeekly && weeklyPct !== null && weeklyPct >= 100 && range) range = { low: 0, high: 0 };
		const pace = shared.paceForecast ? shared.paceForecast(usage) : {};
		const verdict = settings.showPace && shared.paceVerdictShort
			? shared.paceVerdictShort(heroWeekly ? pace.seven_day : pace.five_hour) : null;
		// No history yet means no estimate, so no basis line either.
		$('hero').hidden = !range && (!verdict || verdict === 'On pace');
		const el = $('messages-left');
		el.hidden = !range;
		if (range) {
			// Sentence hero: "About 5 messages left this session."
			// Narrow ranges collapse to their midpoint (About carries
			// the uncertainty); wide ranges stay a range.
			const mid = Math.round((range.low + range.high) / 2);
			$('messages-count').textContent = range.high === 0 ? '0'
				: range.high - range.low <= 2 ? `${shared.t('about', locale)} ${mid}` : `${shared.t('about', locale)} ${range.low}–${range.high}`;
			$('messages-label').textContent = shared.t(
				range.high === 1
					? (heroWeekly ? 'messageLeftWeek' : 'messageLeftSession')
					: (heroWeekly ? 'messagesLeftWeek' : 'messagesLeftSession'),
				locale);
		}
		// The one verdict, warning only: silence means it lasts
		// until reset (a reassurance next to a low hero number
		// read as a contradiction). Resets under their own bars.
		const vEl = $('verdict');
		vEl.hidden = !verdict || verdict === 'On pace';
		if (!vEl.hidden) {
			$('verdict-text').textContent = verdict === 'Burning too fast'
				? shared.t('mayRunOut', locale)
				: verdict === 'Limit reached' ? shared.t('limitReached', locale) : verdict;
			vEl.className = verdict === 'Burning too fast' ? 'burning'
				: verdict === 'Limit reached' ? 'limit' : '';
		}
		// One quiet basis/action line, only when a model cap binds
		// or things are low; otherwise the usual-length note stands.
		// Replaces hero-sub rather than adding a line. A binding
		// model cap is not a wait-for-reset problem: the other
		// models still have room, so say switch, not wait.
		const binding = shared.bindingBucket ? shared.bindingBucket(usage) : null;
		const bindingAll = shared.bindingUsage ? shared.bindingUsage(usage) : null;
		const low = (bindingAll && 100 - bindingAll.pct <= 20)
			|| verdict === 'Burning too fast' || verdict === 'Limit reached';
		$('hero-sub').textContent = binding
			? tr('switchModel', { label: binding.label, window: binding.window })
			: low ? shared.t('shorterOrWait', locale)
			: shared.t('usualLength', locale);
		$('hero-sub').hidden = !range && !binding;
		// One contextual action under the hero (and still there when
		// the hero has no estimate to show), only when a model
		// cap binds or things are low: arm the reset reminder
		// (same queueReminder setting as the Settings toggle).
		const alertBtn = $('reset-alert');
		alertBtn.hidden = !(binding || low);
		alertBtn.textContent = settings.queueReminder ? shared.t('resetAlertOn', locale) : shared.t('notifyReset', locale);
		alertBtn.setAttribute('aria-pressed', String(!!settings.queueReminder));
		alertBtn.classList.toggle('on', !!settings.queueReminder);
	}

	function renderExtras(usage) {
		// Buckets / credits / routines / plan — hidden when absent, never 0%.
		const bucketsEl = $('buckets');
		const bits = [];
		// The binding bucket already has its own bar in the default
		// view; repeating it here would be duplication.
		const bindingKey = shared.bindingBucket ? shared.bindingBucket(usage)?.key : null;
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number' || b.key === bindingKey) continue;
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
		// 168 cells: rebuild only for new history, not on every 30s refresh.
		const wantHeatmap = settings.showHeatmap && !!shared.usageHeatmap;
		const hm = wantHeatmap && history !== heatmapHistory ? shared.usageHeatmap(history) : null;
		if (hm) { heatmapHistory = history; heatmapHasData = hm.hasData; }
		$('heatmap-section').hidden = !(wantHeatmap && heatmapHasData);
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
		$('alerts-label').textContent = tr('alertsAt', { thresholds: settings.alertThresholds.map((t) => `${t}%`).join(' / ') });
		$('alert-thresholds').disabled = !settings.alerts;
		$('badge-mode').disabled = !settings.showBadge;
		$('peak-mode').disabled = !settings.showPeak;
		for (const id of ['peak-start', 'peak-end', 'peak-multiplier']) {
			$(id).disabled = !settings.showPeak || settings.peakMode === 'off';
		}
		$('theme-mode').value = settings.theme;
		$('badge-mode').value = settings.badgeMode;
		$('language').value = settings.language;
		if (document.activeElement !== $('plan-price')) $('plan-price').value = settings.planPrice ?? '';
		if (document.activeElement !== $('plan-currency')) {
			// Select offers USD/CAD/EUR/GBP; keep a stored currency
			// outside that list selectable instead of dropping it.
			const sel = $('plan-currency');
			if (sel.options && ![...sel.options].some((o) => o.value === settings.planCurrency)) {
				const opt = document.createElement('option');
				opt.value = settings.planCurrency;
				opt.textContent = settings.planCurrency;
				sel.appendChild(opt);
			}
			sel.value = settings.planCurrency;
		}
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

	// Freshness is a tiny muted line under the bars, always shown
	// when a snapshot exists so the numbers carry their age; the
	// header is title + refresh only. Stale is bold, not a colour.
	function renderFreshness() {
		const staleInfo = shared.snapshotStaleInfo ? shared.snapshotStaleInfo(snapshot) : null;
		let text = '';
		let stale = false;
		if (snapshot?.state === 'limit-refused') {
			text = `${shared.t('limitReached', locale)}${snapshot.resetsAtMs ? ` · ${shared.resetLabel(snapshot.resetsAtMs, Date.now(), locale)}` : ''}${staleInfo ? ` · ${tr('updated', { age: shared.formatAge(snapshot.updatedAt, Date.now(), locale) })}` : ''}`;
			stale = true;
		} else if (staleInfo) {
			const age = shared.formatAge(snapshot.updatedAt, Date.now(), locale);
			text = staleInfo.stale
				? tr('openToRefresh', { age })
				: tr('updated', { age });
			stale = staleInfo.stale;
		}
		setFreshness(text, { stale, link: !!staleInfo?.stale });
	}
	/** "Open claude.ai to refresh" is an instruction, so it is a link. */
	function setFreshness(text, { stale = false, link = false } = {}) {
		const el = $('freshness');
		el.hidden = !text;
		el.classList.toggle('stale', stale);
		// Same line as last time: keep the node (and its focus).
		if (el.textContent === text && !!el.children.length === link) return;
		el.textContent = link ? '' : text;
		if (!link) return;
		const a = document.createElement('a');
		a.href = 'https://claude.ai';
		a.target = '_blank';
		a.rel = 'noreferrer';
		a.textContent = text;
		el.appendChild(a);
	}

	/** Clear is two-step: the first click only arms this label. */
	let clearArmed = null;
	function renderClear() {
		$('clear-history').textContent = shared.t(clearArmed ? 'clearConfirm' : 'clear', locale);
	}
	function disarmClear() {
		clearTimeout(clearArmed);
		clearArmed = null;
		renderClear();
	}

	function render() {
		const usage = snapshot?.usage || null;
		// Locale first: every label below uses it.
		if (shared.resolveLocale) locale = shared.resolveLocale(globalThis.navigator?.language, settings.language);
		applyLocale();
		// Theme: auto follows the system (no attribute), light/dark pin it.
		if (document.documentElement) {
			if (settings.theme === 'light' || settings.theme === 'dark') {
				document.documentElement.dataset.theme = settings.theme;
			} else {
				delete document.documentElement.dataset.theme;
			}
		}
		// A per-model bucket that runs out first gets its own quiet
		// bar + reset, same shape as the main windows. No separate
		// callout line, and Details skips it (see renderExtras).
		const binding = shared.bindingBucket ? shared.bindingBucket(usage) : null;
		// The tightest bar (lowest % left among the bars shown) is
		// the one accent bar; ties keep the earlier window, the
		// same winner bindingUsage/badge pick. A binding bucket
		// outranks both mains by construction, so it wins here.
		let tightest = null;
		for (const [prefix, pct] of [
			['session', usage?.five_hour?.utilization],
			['weekly', usage?.seven_day?.utilization],
			['binding', binding?.pct]
		]) {
			if (typeof pct !== 'number' || !Number.isFinite(pct)) continue;
			if (!tightest || pct > tightest.pct) tightest = { prefix, pct };
		}
		$('binding-block').hidden = !binding;
		if (binding) {
			const label = `${binding.label} ${binding.window} · ${shared.t('runsOutFirst', locale)}`;
			$('binding-label').textContent = label;
			renderWindow('binding',
				{ utilization: binding.pct, resets_at: binding.resets_at }, label,
				tightest?.prefix === 'binding');
		}
		locale = shared.resolveLocale ? shared.resolveLocale(globalThis.navigator?.language, settings.language) : locale; applyLocale();
		renderClear();
		const evts = demo?.events || (shared.detectEvents && snapshot?.previousUsage ? shared.detectEvents(snapshot.previousUsage, usage, Date.now(), { currAt: snapshot.updatedAt || null, prevAt: snapshot.previousUsageAt || null }) : []);
		$('events-section').hidden = !evts.length;
		if (evts.length) $('events').replaceChildren(...evts.map((e) => { const d = document.createElement('p'); d.textContent = e.text; if (e.severity === 'warn') d.className = 'warn-text'; return d; }));
		// A window with no reading gets no row: dashes beside an empty
		// track read as broken, not as "nothing here".
		const absent = (w) => !usage || (!!tightest && !Number.isFinite(w?.utilization));
		$('session-block').hidden = absent(usage?.five_hour);
		$('weekly-block').hidden = absent(usage?.seven_day);
		renderWindow('session', usage?.five_hour, null, tightest?.prefix === 'session');
		renderWindow('weekly', usage?.seven_day, null, tightest?.prefix === 'weekly');
		renderFreshness();
		$('empty').hidden = !!usage || snapshot?.state === 'no-limits';
		$('open-claude').hidden = $('empty').hidden;
		const noLimits = $('no-limits');
		noLimits.hidden = snapshot?.state !== 'no-limits';
		if (!noLimits.hidden) noLimits.textContent = shared.t('noLimits', locale);

		renderHistory(usage);

		renderExtras(usage);
		const showSponsored = shared.shouldShowSponsored(usage, settings);
		$('sponsored').hidden = !showSponsored;
		$('sponsored-body').textContent = showSponsored ? shared.sponsoredText() : '';
		$('sponsored-reset').hidden = !settings.sponsoredDismissed || !shared.SPONSORED?.enabled;
		const sponsoredSetting = $('sponsored-setting');
		if (sponsoredSetting) sponsoredSetting.hidden = !shared.SPONSORED?.enabled;

		for (const input of document.querySelectorAll('[data-setting]')) {
			input.checked = !!settings[input.dataset.setting];
		}
	}

	async function saveSettings() {
		if (demo) return;
		await storeWrite({ ccSettings: settings });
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
	function setStatus(id, text) {
		const el = $(id);
		el.textContent = text;
		el.hidden = !text;
	}
	$('clear-history').addEventListener('blur', disarmClear);
	$('clear-history').addEventListener('click', async () => {
		if (!clearArmed) {
			setStatus('history-status', '');
			clearArmed = setTimeout(disarmClear, 4000);
			renderClear();
			return;
		}
		disarmClear();
		history = [];
		observations = [];
		if (profiles) for (const p of Object.values(profiles)) if (p) { p.history = []; p.context = null; }
		// Clear means clear: history, forecast, profile histories,
		// context and draft go; snapshot/settings stay (live state,
		// not history). Tombstone stops stale tabs resurrecting it.
		context = null;
		draft = null;
		await storeWrite({
			ccHistory: [], ccForecastLog: [], ccProfiles: profiles || {},
			ccContext: null, ccDraft: null,
			ccHistoryClearedAt: Date.now()
		}, { replace: true });
		render();
		setStatus('history-status', shared.t('historyCleared', locale));
	});
	const NOTIFY_KEYS = ['alerts', 'queueReminder', 'resetAlerts', 'weeklyDigest'];
	/** Ask for the optional notifications permission. Never throws:
	 * Firefox rejects outside a direct click, Chrome resolves false. */
	async function requestNotifications() {
		if (demo || !ext?.permissions) return true;
		try { return !!(await ext.permissions.request({ permissions: ['notifications'] })); }
		catch { return false; }
	}
	/** Same, for a control: a refusal is explained right beside it. */
	async function allowAlerts(control) {
		const granted = await requestNotifications();
		if (!granted) (control.closest?.('label') || control).after?.($('notify-status'));
		setStatus('notify-status', granted ? '' : shared.t('notifyDenied', locale));
		return granted;
	}
	for (const input of document.querySelectorAll('[data-setting]')) {
		input.addEventListener('change', async () => {
			const key = input.dataset.setting;
			if (NOTIFY_KEYS.includes(key) && input.checked && !(await allowAlerts(input))) {
				input.checked = false;
				return;
			}
			settings = { ...settings, [key]: input.checked };
			await saveSettings();
			render();
		});
	}

	// Hero reset-alert button: same queueReminder setting as the
	// Settings toggle, including the optional notifications
	// permission. Denied permission leaves it off and unchanged.
	$('reset-alert').addEventListener('click', async () => {
		if (settings.queueReminder) {
			settings = { ...settings, queueReminder: false };
			await saveSettings();
			render();
			return;
		}
		if (!(await allowAlerts($('reset-alert')))) return;
		settings = { ...settings, queueReminder: true };
		await saveSettings();
		render();
	});

	$('sponsored-dismiss').addEventListener('click', async () => {
		settings = { ...settings, sponsoredDismissed: true };
		await saveSettings();
		render();
	});
	$('sponsored-reset').addEventListener('click', async () => {
		settings = { ...settings, sponsoredDismissed: false };
		await storeWrite({ ccSettings: settings }, { allowSponsoredReset: true });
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
		if (hint) setFreshness(hint, { stale: true, link: true });
	}
	$('refresh').addEventListener('click', async () => {
		const btn = $('refresh');
		if (btn.disabled) return;
		btn.disabled = true;
		btn.classList.add('spinning');
		setFreshness(shared.t('refreshing', locale));
		if (demo) { refreshTimer = setTimeout(() => { stopRefreshing(); renderFreshness(); }, 600); return; }
		await ext.storage.local.set({ ccRefreshRequest: Date.now() });
		refreshTimer = setTimeout(() => stopRefreshing(shared.t('openClaudeRefresh', locale)), 5000);
	});

	$('import-history').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		e.target.value = ''; // allow re-importing the same file
		if (!file || !shared.parseHistoryImport) return;
		if (file.size > 5 * 1024 * 1024) {
			setStatus('history-status', shared.t('importTooLarge', locale));
			return;
		}
		const imported = shared.parseHistoryImport(await file.text());
		if (!imported?.length) {
			setStatus('history-status', shared.t('historyImportBad', locale));
			return;
		}
		await finishImport('history-status', 'historyImported',
			{ ccHistory: shared.mergeHistory(history, imported) }, imported);
	});
	/** Save an import, then show what was actually stored: the merge
	 * drops points from before the last clear, and says so. */
	async function finishImport(statusId, doneKey, write, imported, extra = '') {
		let merged;
		try {
			merged = (await storeWrite(write)) || write;
		} catch {
			setStatus(statusId, shared.t('importFailed', locale));
			return;
		}
		if (merged.ccSettings) settings = shared.normalizeSettings(merged.ccSettings);
		if (merged.ccHistory) history = shared.normalizeHistory(merged.ccHistory);
		if (merged.ccProfiles) profiles = merged.ccProfiles;
		render();
		const skipped = (imported || []).some((pt) => pt.t <= (merged.ccHistoryClearedAt || 0));
		setStatus(statusId, [shared.t(doneKey, locale),
			skipped ? shared.t('importSkipped', locale) : '', extra].filter(Boolean).join(' '));
	}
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
		// Nothing usable typed: keep the thresholds already in force.
		if (th.length) {
			settings = shared.normalizeSettings({ ...settings, alertThresholds: th });
			await saveSettings();
		}
		$('alert-thresholds').value = settings.alertThresholds.join(', ');
		render();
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
	$('theme-mode').addEventListener('change', async () => {
		settings = shared.normalizeSettings({ ...settings, theme: $('theme-mode').value });
		await saveSettings(); render();
	});

	// Copy summary / redacted diagnostics / one-file backup.
	const detailsStatus = (text) => setStatus('details-status', text);
	async function copyText(text, doneLabel) {
		try {
			await globalThis.navigator.clipboard.writeText(text);
			detailsStatus(doneLabel);
		} catch {
			// Clipboard API can be unavailable (permissions/focus);
			// fall back to a temporary textarea selection copy.
			try {
				const ta = document.createElement('textarea');
				ta.value = text;
				document.body.appendChild(ta);
				ta.select();
				const ok = document.execCommand('copy');
				ta.remove();
				detailsStatus(ok ? doneLabel : 'Copy failed — select and copy manually.');
			} catch { detailsStatus('Copy failed — select and copy manually.'); }
		}
	}
	$('copy-summary').addEventListener('click', () => {
		if (shared.summaryText) copyText(shared.summaryText({ snapshot, settings }), 'Summary copied.');
	});
	$('copy-diagnostics').addEventListener('click', () => {
		if (!shared.diagnosticsText) return;
		const version = demo ? 'demo' : ext.runtime.getManifest().version;
		copyText(shared.diagnosticsText({ version, snapshot, settings, history, profiles }), 'Diagnostics copied (redacted).');
	});
	$('export-backup').addEventListener('click', () => {
		if (!shared.buildBackup) return;
		const backup = shared.buildBackup({ settings, history, profiles });
		download('claude-counter-backup.json', JSON.stringify(backup, null, 2) + '\n', 'application/json');
		detailsStatus('Backup exported (settings, history, accounts).');
	});
	$('import-backup').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		e.target.value = ''; // allow re-importing the same file
		if (!file || !shared.parseBackup) return;
		if (file.size > (shared.BACKUP_MAX_BYTES || 2 * 1024 * 1024)) {
			detailsStatus(shared.t('importTooLarge', locale));
			return;
		}
		const parsed = shared.parseBackup(await file.text());
		if (!parsed) {
			detailsStatus(shared.t('backupBad', locale));
			return;
		}
		// Merge, never blind-replace: history/profiles union through
		// the same storage contract as every other write.
		const write = {};
		let alertsNote = '';
		if (parsed.settings) {
			write.ccSettings = parsed.settings;
			// Notification toggles arriving via backup still need the
			// optional permission. Check before asking: reading the
			// file may have used up the click a prompt requires.
			if (!demo && ext?.permissions && NOTIFY_KEYS.some((k) => parsed.settings[k])) {
				const held = await ext.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
				if (!held && !(await requestNotifications())) {
					write.ccSettings = { ...parsed.settings, ...Object.fromEntries(NOTIFY_KEYS.map((k) => [k, false])) };
					alertsNote = shared.t('notifyDenied', locale);
				}
			}
		}
		if (parsed.history) write.ccHistory = shared.mergeHistory(history, parsed.history);
		if (parsed.profiles) write.ccProfiles = shared.mergeProfiles(profiles || {}, parsed.profiles);
		await finishImport('details-status', 'backupImported', write, parsed.history, alertsNote);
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
