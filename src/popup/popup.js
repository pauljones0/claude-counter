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
	let text = shared.detailsText(locale); // Details sentences, in the current locale
	let heatmapHistory = null; // history the heatmap grid was built from
	function applyLocale() {
		if (locale === appliedLocale) return; // static strings already in place
		text = shared.detailsText(locale);
		heatmapHistory = null; // its day names are localized
		appliedLocale = locale;
		if (document.documentElement) document.documentElement.lang = locale;
		for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = shared.t(el.dataset.i18n, locale);
		for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', shared.t(el.dataset.i18nAria, locale));
		for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = shared.t(el.dataset.i18nTitle, locale);
		for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = shared.t(el.dataset.i18nPlaceholder, locale);
	}
	const tr = (key, vars) => (shared.tf ? shared.tf(key, locale, vars) : shared.t(key, locale));
	const money = (n, currency) => shared.formatMoney(n, currency, locale);
let settings = shared.normalizeSettings(demo?.settings);
	let snapshot = demo?.snapshot || null;
	let history = shared.normalizeHistory(demo?.history);
	let context = demo?.context || null;
	let profiles = demo?.profiles || null;
	let draft = demo?.draft || null;
	let observations = demo?.observations || [];
	let fetchStatus = demo?.fetchStatus || null; // how the last usage fetch went
	let armedReminder = null; // the reset the reminder is waiting for
	let heatmapHasData = false;

	/** "27% left", or "73% used" when that is the chosen display. */
	const pctText = (usedPct) => (settings.usageDisplay === 'used'
		? tr('pctUsed', { n: Math.round(Math.max(0, usedPct)) })
		: tr('pctLeft', { n: Math.round(Math.max(0, 100 - usedPct)) }));
	/** claude.ai refused a message, and that limit has not reset since. */
	const isRefused = () => snapshot?.state === 'limit-refused'
		&& !(snapshot.resetsAtMs && snapshot.resetsAtMs <= Date.now());
	const windowName = (w) => tr(w === 'session' ? 'windowSession' : 'windowWeekly');
	/** "Opus weekly" */
	const capName = (cap) => tr(cap.window === 'session' ? 'capSession' : 'capWeekly', { label: cap.label });
	const pctValue = (n) => tr('pctValue', { n: Math.round(n) });

	/** Screen-reader announcement; the visible numbers are not live. */
	function announce(text) {
		// The same words twice (a second bad file) are no change to a
		// screen reader; a trailing no-break space makes them one.
		$('live').textContent = text && $('live').textContent === text ? `${text}\u00a0` : text;
	}

	/** All popup writes go through the background single-writer store.
	 * Rejects when the write was refused or could not be stored. */
	async function storeWrite(write, opts = {}) {
		if (demo) return undefined;
		return shared.sendStorageWrite(ext, write, opts);
	}

	/** Forecast log entries for the account on screen. */
	const orgObservations = () => shared.observationsForOrg(observations, snapshot?.orgId);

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
			pctEl.textContent = '';
			pctEl.replaceChildren(...shared.pctParts(shown, leadLeft, locale).map((part) => {
				const span = document.createElement('span');
				if (!part.number) span.className = 'pct-unit';
				span.textContent = part.text;
				return span;
			}));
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
		// The label says which way the number counts; the value text names
		// its window, for readers that speak only the value.
		bar.setAttribute('aria-label', `${name}, ${tr(leadLeft ? 'pctLeftChoice' : 'pctUsedChoice')}`);
		if (pct === null) { bar.removeAttribute('aria-valuenow'); bar.removeAttribute('aria-valuetext'); }
		else {
			bar.setAttribute('aria-valuenow', String(Math.round(shown)));
			bar.setAttribute('aria-valuetext',
				`${name}: ${tr(leadLeft ? 'pctLeft' : 'pctUsed', { n: Math.round(shown) })}${reset ? `, ${reset}` : ''}`);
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
			$('sparkline').setAttribute('aria-label', `${tr('sparklineAria')}. ${text.trend(trend)}`);
		}
		const delta = trend.sessionDelta24h;
		$('history-delta').textContent = delta === null ? ''
			: tr('sessionDelta', { delta: text.signed(delta) });
		$('export-csv').disabled = trend.points === 0;
		$('export-json').disabled = trend.points === 0;
		// Everything Clear removes counts, not only this account's points.
		$('clear-history').disabled = !(trend.points || observations.length || context || draft
			|| Object.values(profiles || {}).some((p) => p?.history?.length || p?.context));

		// The open chat's size counts only while it was read recently.
		const openChat = context && Date.now() - (context.updatedAt || 0) < 2 * 3600000 ? context : null;
		const v2 = settings.showPace && shared.messagesLeftV2
			? shared.messagesLeftV2(history, usage, { model: context?.model, contextTokens: openChat?.planningTokens }) : null;
		// A chat well above your usual size gets its own, lower number.
		const bigChat = !!v2 && v2.thisChat < v2.fresh * 0.8;
		// No looser fallback: when v2 refuses, there is no estimate.
		let range = (bigChat ? v2.chatRange : v2?.range) || null;
		// Hero window: whichever of session and week runs out first.
		const weeklyPct = typeof usage?.seven_day?.utilization === 'number' ? usage.seven_day.utilization : null;
		const heroWeekly = v2 ? v2.window === 'weekly' : !usage?.five_hour || (weeklyPct !== null && weeklyPct >= 100);
		const pace = shared.paceForecast ? shared.paceForecast(usage) : {};
		// A refused message is a fact and outranks every estimate.
		const refused = isRefused();
		if (refused) range = null;
		const verdict = refused ? 'Limit reached' : settings.showPace && shared.paceVerdictShort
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
			const narrow = range.high - range.low <= 2;
			el.textContent = range.high === 0 ? tr(heroWeekly ? 'heroWeekNone' : 'heroSessionNone')
				: shared.tn(heroWeekly ? 'heroWeek' : 'heroSession', locale, narrow ? mid : range.high,
					{ n: narrow ? mid : `${range.low}–${range.high}` });
		}
		// The one verdict, warning only: silence means it lasts
		// until reset (a reassurance next to a low hero number
		// read as a contradiction). Resets under their own bars.
		const vEl = $('verdict');
		vEl.hidden = !verdict || verdict === 'On pace';
		if (!vEl.hidden) {
			$('verdict-text').textContent = verdict === 'Burning too fast'
				? shared.t('mayRunOut', locale)
				: verdict === 'Limit reached' ? [shared.t('limitReached', locale),
					refused && snapshot.resetsAtMs ? resetText(snapshot.resetsAtMs) : ''].filter(Boolean).join(' · ')
					: verdict;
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
			? tr('switchModel', { label: binding.label, window: windowName(binding.window) })
			: !range ? shared.t('usualLength', locale)
			: bindingAll?.pct >= 100 ? tr('waitForReset') // nothing left to stretch
			: bigChat ? tr('chatVsFresh', { n: v2.fresh })
			: low ? shared.t('shorterOrWait', locale)
			: shared.t('usualLength', locale);
		$('hero-sub').hidden = !range && !binding;
		// The estimate is the promised headline: say why it is missing.
		$('estimate-note').hidden = !!range || refused || !settings.showPace || !settings.recordHistory
			|| !!usage?.five_hour?.ended || (weeklyPct === null && !Number.isFinite(usage?.five_hour?.utilization));
		// One contextual action under the hero (and still there when
		// the hero has no estimate to show), only when a model
		// cap binds or things are low: arm the reset reminder
		// (same queueReminder setting as the Settings toggle).
		const alertBtn = $('reset-alert');
		// Offered only when there is a known reset to wait for.
		const target = (settings.queueReminder && armedReminder?.window ? armedReminder : null)
			|| shared.reminderTarget(usage);
		alertBtn.hidden = !(binding || low) || !target;
		const alertNote = $('reset-alert-note');
		alertNote.hidden = alertBtn.hidden || !settings.queueReminder || !target;
		if (!alertNote.hidden) {
			alertNote.textContent = tr('reminderArmed', {
				window: ['session', 'weekly'].includes(target.window) ? windowName(target.window) : target.window
			});
		}
		// One fixed name; aria-pressed (and its tick in CSS) is the state.
		alertBtn.textContent = shared.t('notifyReset', locale);
		alertBtn.setAttribute('aria-pressed', String(!!settings.queueReminder));
		alertBtn.classList.toggle('on', !!settings.queueReminder);
	}

	/** Everything inside Details. Runs a dozen passes over the history,
	 * so only while Details is open (the toggle listener catches up),
	 * and only when something it shows changed or a new minute began. */
	let extrasInputs = [];
	function renderExtras(usage) {
		if ($('details').open === false) return;
		const inputs = [snapshot, settings, history, context, profiles, draft, observations, locale, Math.floor(Date.now() / 60000)];
		if (inputs.every((v, i) => v === extrasInputs[i])) return;
		extrasInputs = inputs;
		// Buckets / credits / routines / plan — hidden when absent, never 0%.
		const bucketsEl = $('buckets');
		const bits = [];
		// The binding bucket already has its own bar in the default
		// view; repeating it here would be duplication.
		const bindingKey = shared.bindingBucket ? shared.bindingBucket(usage)?.key : null;
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number' || b.key === bindingKey) continue;
			const name = b.label || tr('limitGeneric');
			const left = pctText(b.pct);
			bits.push(`${tr(b.window_hours <= 6 ? 'bucketSession' : 'bucketWeekly', { label: name, left })}${b.resets_at ? ` · ${resetText(b)}` : ''}`);
		}
		if (usage?.credits) {
			const c = usage.credits;
			const burn = shared.creditsBurn ? shared.creditsBurn(history, c) : null;
			bits.push(tr('creditsLine', { details: [
				c.balance !== undefined ? tr('creditsBalance', { amount: money(c.balance, c.currency) }) : '',
				c.spent !== undefined ? tr('creditsSpent', { amount: `${money(c.spent, c.currency)}${c.limit ? ` / ${money(c.limit, c.currency)}` : ''}` }) : '',
				burn?.perDay ? tr('creditsBurn', { amount: money(burn.perDay, c.currency) }) : '',
				burn?.perDay && burn.daysLeft ? tr('creditsDaysLeft', { n: Math.floor(burn.daysLeft) }) : '',
				burn?.breachProjected ? tr('creditsBreach') : ''
			].filter(Boolean).join(' · ') }));
		}
		if (usage?.routines) {
			const { used, limit } = usage.routines;
			bits.push(shared.tn('routinesLine', locale, limit || used, { count: `${used ?? '—'}${limit ? ` / ${limit}` : ''}` }));
		}
		if (usage?.plan) bits.push(tr('planLine', { plan: usage.plan }));
		bucketsEl.hidden = !bits.length;
		bucketsEl.replaceChildren(...bits.map((t) => { const d = document.createElement('div'); d.className = 'row'; d.textContent = t; return d; }));

		// Forecast + waste + drain
		const sf = shared.sessionForecast ? shared.sessionForecast(history, usage) : null;
		const wf = shared.weeklyForecast ? shared.weeklyForecast(history, usage) : null;
		const fEl = $('forecast');
		const fBits = [];
		const likely = ({ range }) => (range
			? ` · ${tr('forecastRange', { low: Math.round(range.low), high: Math.round(range.high) })}` : '');
		if (sf?.label) fBits.push(`${tr('forecastSession', { now: Math.round(sf.pct), projected: Math.round(sf.projectedFinishPct) })}${likely(sf)}${sf.willHitLimit ? ` · ${tr(sf.range?.low >= 100 ? 'forecastHitsLimit' : 'forecastMayHitLimit')}` : ''}${sf.confidence === 'low' ? ` · ${tr('forecastRough')}` : ''}`);
		if (wf && wf.projectedFinishPct !== null && wf.projectedFinishPct !== undefined) {
			fBits.push(tr('forecastWeekly', {
				n: Math.round(wf.projectedFinishPct),
				method: tr(wf.method === 'activity-shaped' ? 'methodActivity' : 'methodStraight')
			}) + likely(wf));
			if (wf.resumeAtMs) fBits.push(tr('forecastPause', { when: new Date(wf.resumeAtMs).toLocaleString(locale, { weekday: 'short', hour: 'numeric' }) }));
		}
		fEl.hidden = !fBits.length || !settings.showPace;
		fEl.textContent = fBits.join(' · ');
		const waste = shared.wasteMath ? shared.wasteMath(usage, settings, wf) : null;
		const fit = shared.planFit ? shared.planFit(history, usage) : null;
		const wEl = $('waste');
		wEl.textContent = text.waste(waste?.unusedPct >= 5 ? waste : null, fit);
		wEl.hidden = !wEl.textContent;
		const drain = shared.drainAnomaly ? shared.drainAnomaly(history) : null;
		const dEl = $('drain');
		dEl.hidden = !drain?.alert;
		if (drain?.alert) dEl.textContent = text.drain(drain);

		// Context composition + advisor + API-equivalent
		const ctxEl = $('context');
		const contextFresh = context?.composition && Array.isArray(context.composition.parts)
			&& Date.now() - (context.updatedAt || 0) < 24 * 3600000;
		ctxEl.hidden = !contextFresh;
		if (contextFresh) {
			const partKeys = { history: 'partHistory', tools: 'partTools', files: 'partFiles', project: 'partProject' };
			const partName = (key) => (partKeys[key] ? tr(partKeys[key]) : key);
			const stack = $('composition');
			// The image label and the visible legend both name every part.
			stack.setAttribute('aria-label', `${tr('compositionAria')}: ${context.composition.parts
				.map((part) => `${partName(part.key)} ${pctValue(part.pctOfUsed)}`).join(', ')}`);
			stack.replaceChildren(...context.composition.parts.map((part) => {
				const d = document.createElement('div');
				d.style.width = `${part.pctOfWindow}%`;
				d.className = `part-${partKeys[part.key] ? part.key : 'project'}`;
				d.title = tr('partDetail', { name: partName(part.key), tokens: part.tokens.toLocaleString(locale), pct: Math.round(part.pctOfUsed) });
				return d;
			}));
			$('composition-legend').replaceChildren(...context.composition.parts.map((part) => {
				const item = document.createElement('span');
				const swatch = document.createElement('span');
				swatch.className = `swatch part-${partKeys[part.key] ? part.key : 'project'}`;
				const name = document.createElement('span');
				name.textContent = `${partName(part.key)} ${pctValue(part.pctOfUsed)}`;
				item.appendChild(swatch);
				item.appendChild(name);
				return item;
			}));
			// The token count is a range, so its price is one too.
			const { low = context.planningTokens || 0, high = low } = context.calibrated || {};
			const costAt = (inputTokens) => shared.apiEquivalentCost({ inputTokens, model: context.model });
			const coldAt = (contextTokens) => shared.cacheEconomics({ contextTokens, model: context.model })?.penaltyUsd;
			$('context-detail').textContent = [
				shared.tokensLabel ? shared.tokensLabel(context.calibrated, locale) : '',
				tr('contextOf', { pct: Math.round(context.composition.pct), limit: (context.contextLimit || 200000).toLocaleString(locale) }),
				context.turnsToFull ? tr('turnsToFull', { low: context.turnsToFull.turnsP90, high: context.turnsToFull.turnsP50 }) : '',
				context.compaction?.compacted ? tr('compactionDetected') : '',
				context.cache?.penaltyUsd >= 0.05 ? text.coldReturn(coldAt(low) ?? context.cache.penaltyUsd, coldAt(high) ?? context.cache.penaltyUsd) : '',
				high > 0 ? text.apiCost(costAt(low), costAt(high)) : ''
			].filter(Boolean).join(' · ');
			const msgs = shared.messagesLeftV2 ? shared.messagesLeftV2(history, usage, { model: context.model, contextTokens: context.planningTokens }) : null;
			// Stored when the chat was counted; the cache may be cold by now.
			const { cache } = context;
			const cacheNow = cache && { ...cache,
				expired: !Number.isFinite(cache.msLeft) || Date.now() >= (context.updatedAt || 0) + cache.msLeft };
			const tips = settings.showAdvisor && shared.advisorTips
				? shared.advisorTips({ composition: context.composition, cache: cacheNow, usage, messages: msgs }) : [];
			const aEl = $('advisor');
			aEl.hidden = !tips.length;
			aEl.textContent = tips.map(text.tip).join(' ');
		}

		// Heatmap
		// 168 cells: rebuild only for new history, not on every 30s refresh.
		const wantHeatmap = settings.showHeatmap && !!shared.usageHeatmap;
		const hm = wantHeatmap && history !== heatmapHistory ? shared.usageHeatmap(history) : null;
		if (hm) { heatmapHistory = history; heatmapHasData = hm.hasData; }
		$('heatmap-section').hidden = !(wantHeatmap && heatmapHasData);
		if (hm?.hasData) {
			const grid = $('heatmap');
			// 2023-01-01 was a Sunday, matching the grid's day 0.
			const dayNames = Array.from({ length: 7 }, (_, i) => new Date(2023, 0, 1 + i).toLocaleDateString(locale, { weekday: 'short' }));
			const hours = Array.from({ length: 24 }, (_, hour) => text.clock(hour));
			$('heatmap-busiest').textContent = text.busiest(hm.grid);
			// The cells' titles need a mouse; these rows do not.
			$('heatmap-rows').replaceChildren(...text.hoursByDay(hm.grid).map((line) => {
				const p = document.createElement('p');
				p.textContent = line;
				return p;
			}));
			grid.replaceChildren(...hm.grid.flatMap((row, day) => row.map((v, hour) => {
				const d = document.createElement('div');
				d.style.opacity = v ? String(0.15 + 0.85 * (v / hm.max)) : '1';
				if (v) d.style.background = 'var(--accent)';
				d.title = `${dayNames[day]} ${hours[hour]} — ${text.points(v)}`;
				return d;
			})));
		}

		// Pre-send forecast + burn split + provenance (estimated/modelled)
		const preEl = $('pre-send');
		const pre = settings.showPreSendForecast && draft?.forecast && Date.now() - (draft.updatedAt || 0) < 30 * 60000 ? draft.forecast : null;
		preEl.hidden = !pre;
		if (pre) {
			// Session and weekly errors differ, so each is scored apart.
			const accuracy = ['session', 'weekly'].filter((w) => pre[w])
				.map((w) => text.accuracy(shared.forecastAccuracy(orgObservations(), w), w));
			preEl.textContent = tr('draftLine', { label: [text.draft(pre), ...accuracy].filter(Boolean).join(' · ') });
		}
		const split = shared.burnRateSplit ? shared.burnRateSplit(history, { model: context?.model }) : null;
		const splitEl = $('burn-split');
		splitEl.hidden = !split;
		if (split) splitEl.textContent = text.burnSplit(split);
		const budget = shared.dailyBudget ? shared.dailyBudget(usage) : null;
		const budgetEl = $('daily-budget');
		budgetEl.hidden = !budget;
		if (budget) budgetEl.textContent = text.budget(budget);
		const replyCost = shared.replyCostStats ? shared.replyCostStats(orgObservations(), usage, context?.conversationId || null, context?.model) : null;
		const replyEl = $('reply-cost');
		replyEl.hidden = !replyCost;
		if (replyCost) replyEl.textContent = text.replyCost(replyCost);
		const peak = shared.pacificPeakInfo ? shared.pacificPeakInfo(Date.now(), settings, usage) : null;
		const peakEl = $('peak-info');
		peakEl.hidden = !peak;
		if (peak) peakEl.textContent = text.peak(peak);
		const work = usage?.seven_day && shared.workingPace
			? shared.workingPace(usage.seven_day, Date.now(), settings) : null;
		const workEl = $('working-pace');
		workEl.hidden = !work;
		if (work) workEl.textContent = tr('workingPaceLine', { label: text.workingPace(work) });
		const provEl = $('provenance');
		const provRows = shared.provenanceRows ? shared.provenanceRows(usage, context) : [];
		provEl.hidden = !provRows.length;
		if (provRows.length) provEl.textContent = text.provenance(provRows);
		// Enterprise / API spend when a payload carried it
		if (usage?.enterprise || usage?.apiSpend) {
			const bits2 = [];
			if (usage.enterprise) bits2.push(tr('enterpriseLine', { amount: `${money(usage.enterprise.spent, usage.enterprise.currency)}${usage.enterprise.limit ? ` / ${money(usage.enterprise.limit, usage.enterprise.currency)}` : ''}` }));
			if (usage.apiSpend) bits2.push(`${tr('apiSpendLine', { amount: money(usage.apiSpend.spent, usage.apiSpend.currency) })}${usage.apiSpend.keys?.length ? ` · ${tr('topKeys', { names: usage.apiSpend.keys.slice(0, 3).map((k) => k.name).join(', ') })}` : ''}`);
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
				d.textContent = `${r.label}${r.plan ? ` (${r.plan})` : ''}: ${[
					r.sessionPct === null ? tr('profileNoSession') : `${tr('sessionShort')} ${pctText(r.sessionPct)}`,
					`${tr('weeklyShort')} ${r.weeklyPct === null ? '—' : pctText(r.weeklyPct)}`,
					tr('updated', { age: shared.formatAge(r.updatedAt, Date.now(), locale) })
				].join(' · ')}`;
				return d;
			}));
		}

		// Attribution + period comparison + digest/snapshot export
		const attr = settings.showAttribution && shared.attributionBreakdown
			? shared.attributionBreakdown(history, $('attribution-by').value || 'model') : null;
		$('attribution-section').hidden = !attr?.rows?.length;
		if (attr?.rows?.length) {
			$('attribution').replaceChildren(...attr.rows.slice(0, 6).map((r) => {
				const d = document.createElement('div');
				d.className = 'row';
				d.textContent = text.attributionRow({ ...r, key: sourceName(attr.by, r.key) });
				// Only ids are stored, never titles: the row opens the chat.
				if (attr.by === 'conversation' && /^[\w-]{8,80}$/.test(r.key)) {
					const a = document.createElement('a');
					a.href = `https://claude.ai/chat/${r.key}`;
					a.target = '_blank';
					a.rel = 'noreferrer';
					a.textContent = d.textContent;
					d.replaceChildren(a);
				}
				return d;
			}));
			const summary = shared.attributionSummary(attr.rows.map((r) => ({
				label: sourceName(attr.by, r.key), points: r.points
			})), 5, locale);
			$('attribution-summary').textContent = summary.text;
			const cmp = shared.periodComparison ? shared.periodComparison(history) : null;
			$('period-compare').textContent = cmp ? cmp.windows
				.filter((w) => w.current > 0 || w.hasPrevious).map(text.period).join(' · ') : '';
		}

	}

	/** Live preview at the top of Settings: the claude.ai header counter
	 * and the usage row under the message box, drawn from the current
	 * settings and the latest reading (sample numbers before one exists)
	 * by the same rules as setUsage() in content/ui.js. The pace warning
	 * only shows on the page while usage burns too fast; the preview
	 * always has one, as an example, so its switch visibly does something. */
	function renderSettingsPreview() {
		const stage = $('preview-stage');
		if (!stage) return;
		if (settings.theme === 'light' || settings.theme === 'dark') stage.dataset.theme = settings.theme;
		else delete stage.dataset.theme;
		const nowMs = Date.now();

		$('preview-length').hidden = !settings.showTokens;
		$('preview-cache').hidden = !settings.showCacheTimer;
		$('preview-export').toggleAttribute('hidden', !settings.showExport);
		$('preview-header').hidden = !(settings.showTokens || settings.showCacheTimer || settings.showExport);
		$('preview-tokens').textContent = tr('tokensExact', { n: (120000).toLocaleString(locale) });
		$('preview-mini-fill').style.width = '60%'; // of a 200,000 context
		$('preview-cache').textContent = `${tr('cachedFor')} ${shared.formatDurationMs(4 * 60000, locale)}`;

		let usage = shared.liveUsage(snapshot?.usage || null, nowMs);
		const known = (w) => typeof w?.utilization === 'number';
		const hasWindow = (u) => [u?.five_hour, u?.seven_day].some((w) => known(w) || w?.ended);
		let cap = shared.bindingBucket(usage, { lone: true });
		const sample = !hasWindow(usage) && !cap;
		// Real limits beside made-up chat numbers: say which is which.
		$('preview-caption').textContent = tr(sample ? 'settingsPreview' : 'settingsPreviewLive');
		if (sample) {
			usage = {
				five_hour: { utilization: 35, resets_at: new Date(nowMs + 144 * 60000).toISOString(), window_hours: 5 },
				seven_day: { utilization: 22, resets_at: new Date(nowMs + 3 * 86400000).toISOString(), window_hours: 168 }
			};
		}
		const loneCap = !known(usage.five_hour) && !known(usage.seven_day);
		if (cap && cap.pct < 50 && !loneCap) cap = null; // too early for a bar on the page
		const windows = [
			['session', tr('inpageSession'), usage.five_hour, 'five_hour'],
			['weekly', tr('inpageWeekly'), usage.seven_day, 'seven_day'],
			['cap', cap && capName(cap),
				cap && { ...cap, utilization: cap.pct }, cap?.key]
		];
		const holdsLonger = (b, a) => (b.utilization >= 100 && a.utilization >= 100
			? shared.parseResetMs(b.resets_at) > shared.parseResetMs(a.resets_at) : b.utilization > a.utilization);
		const tightest = windows.filter(([, , w]) => known(w))
			.reduce((a, b) => (!a || holdsLonger(b[2], a[2]) ? b : a), null)
			|| windows.find(([, , w]) => w?.ended);
		const bindingKey = shared.bindingUsage(usage)?.key;
		const compact = !!settings.compactRow;
		for (const row of windows) {
			const [id, name, w, key] = row;
			const tight = row === tightest;
			const has = known(w);
			$(`preview-${id}-group`).hidden = compact ? !tight : !has && !w?.ended;
			$(`preview-${id}-bar`).hidden = compact || !has;
			if (!has && !w?.ended) continue;
			const pct = has ? w.utilization : 0;
			const low = 100 - pct < 10;
			const state = !has ? '·' : pct >= 100 ? `· ${tr('limitReached')} ·` : `${pctText(pct)} ·`;
			const reset = !has || tight || pct >= 100 ? shared.withoutClock(shared.resetLabel(w, nowMs, locale)) : '';
			$(`preview-${id}`).textContent = reset ? `${name} ${state} ${reset}` : `${name} ${state.replace(/ ·$/, '')}`;
			$(`preview-${id}`).className = [has && key === bindingKey && !(id === 'cap' && loneCap) && 'preview-binding',
				low && 'preview-low'].filter(Boolean).join(' ');
			$(`preview-${id}-bar`).className = `preview-bar${low ? ' low' : ''}`;
			const fill = $(`preview-${id}-fill`);
			fill.style.width = `${Math.max(0, Math.min(100, settings.usageDisplay === 'used' ? pct : 100 - pct))}%`;
			fill.className = `preview-fill${tight ? ' binding' : ''}${low ? ' low' : ''}`;
		}

		const row = $('preview-row');
		row.hidden = !settings.showUsageBars;
		row.className = `preview-row${compact ? ' compact' : ''}`;
		// Collapsed, refresh is back once there is nothing but "Reset due".
		$('preview-refresh').toggleAttribute('hidden', compact && known(tightest?.[2]));
		const tightPct = tightest?.[2].utilization || 0;
		const pace = $('preview-pace');
		// A limit already reached is said by its label, as on the page.
		pace.className = shared.severityFor(tightPct, { willHitLimit: true }) === 'risk' ? 'risk' : 'watch';
		pace.hidden = !settings.showPace || (compact && pace.className !== 'risk') || tightPct >= 100;
		pace.textContent = `▲ ${tr('paceBurningEta', { eta: shared.formatDurationMs(80 * 60000, locale) })}`;
		const empty = $('preview-empty');
		empty.hidden = !($('preview-header').hidden && row.hidden);
		empty.textContent = tr('previewNothing');
	}
	/** A breakdown row's name; chats are known by id only. */
	function sourceName(by, key) {
		if (key === 'unknown chat') return tr('unknownChat');
		if (key === 'no project') return tr('noProject');
		if (by !== 'conversation') return key === 'unknown model' ? tr('unknownModel') : key;
		return key === context?.conversationId ? tr('openChatName') : tr('chatName', { id: key.slice(0, 8) });
	}
	$('attribution-by').addEventListener('change', () => { extrasInputs = []; render(); });

	/** Settings inputs (non-checkbox). */
	function renderSettings() {
		$('alerts-label').textContent = tr('alertsAt', { thresholds: settings.alertThresholds.map(pctValue).join(' / ') });
		$('alert-thresholds').disabled = !settings.alerts;
		$('badge-mode').disabled = !settings.showBadge;
		const peakOff = !settings.showPeak || settings.peakMode === 'off';
		$('peak-mode').disabled = peakOff;
		$('peak-multiplier').disabled = peakOff;
		// Pacific hours are fixed; show the ones in force, not the
		// local ones that are not being used.
		for (const id of ['peak-start', 'peak-end']) $(id).disabled = peakOff || settings.peakMode !== 'local';
		$('theme-mode').value = settings.theme;
		$('badge-mode').value = settings.badgeMode;
		$('language').value = settings.language;
		showNumber('plan-price', settings.planPrice ?? '');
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
		showNumber('alert-thresholds', settings.alertThresholds.join(', '));
		$('usage-display').value = settings.usageDisplay;
		$('effort-level').value = settings.effortLevel;
		const peakHours = shared.peakWindow(settings);
		showNumber('peak-start', peakHours.start);
		showNumber('peak-end', peakHours.end);
		showNumber('peak-multiplier', settings.peakMultiplier);
		$('peak-mode').value = settings.peakMode === 'off' ? 'pacific' : settings.peakMode;
		showNumber('work-start', settings.workStartHour);
		showNumber('work-end', settings.workEndHour);
	}
	/** Fields holding a value that was refused: left as typed. */
	const unsaved = new Set();
	function showNumber(id, value) {
		if (document.activeElement !== $(id) && !unsaved.has(id)) $(id).value = value;
	}
	const fieldErrorKeys = {}; // status line -> the reason it shows
	/** Mark fields refused, with the reason in the line that their
	 * aria-describedby names, or accepted again (no reason). */
	function setFieldError(ids, statusId, key = '') {
		const message = key && tr(key);
		fieldErrorKeys[statusId] = key;
		for (const id of ids) {
			if (message) unsaved.add(id); else unsaved.delete(id);
			$(id).setAttribute('aria-invalid', String(!!message));
		}
		setStatus(statusId, message);
		if (message) announce(message);
	}
	const FIELD_ERRORS = {
		'thresholds-status': ['alert-thresholds'], 'peak-hours-status': ['peak-start', 'peak-end'],
		'multiplier-status': ['peak-multiplier'], 'work-hours-status': ['work-start', 'work-end'],
		'price-status': ['plan-price']
	};

	/** After a language change: reasons still in force are said in the new
	 * language; results of finished actions are dropped. */
	function relabelStatuses() {
		for (const [id, key] of Object.entries(fieldErrorKeys)) setStatus(id, key && tr(key));
		if (!$('notify-status').hidden) setStatus('notify-status', tr('notifyDenied'));
		for (const id of ['history-status', 'details-status']) setStatus(id, '');
	}

	/** Why the last fetch brought nothing, or '' when it worked. */
	function fetchProblem() {
		if (fetchStatus?.state === 'signed-out') return tr('signedOut');
		if (fetchStatus?.state !== 'error') return '';
		const waitMs = (fetchStatus.retryAtMs || 0) - Date.now();
		return waitMs > 0 ? tr('fetchFailedRetry', { duration: shared.formatDurationMs(waitMs, locale) }) : tr('fetchFailed');
	}

	// Freshness is a tiny muted line under the bars, always shown
	// when a snapshot exists so the numbers carry their age; the
	// header is title + refresh only. Stale is bold, not a colour.
	let refreshTimer = null;
	let refreshHint = ''; // outcome of a refresh nobody answered
	let refreshAsked = false;
	function renderFreshness() {
		if (refreshTimer) { setFreshness(tr('refreshing')); return; }
		if (refreshHint) { setFreshness(refreshHint, { stale: true, link: true }); return; }
		const staleInfo = shared.snapshotStaleInfo ? shared.snapshotStaleInfo(snapshot) : null;
		let text = '';
		let stale = false;
		let signedOut = false;
		// A refusal without any reading has no numbers to date.
		if (staleInfo && !(isRefused() && !snapshot.usage)) {
			const age = shared.formatAge(snapshot.updatedAt, Date.now(), locale);
			text = staleInfo.stale
				? tr('openToRefresh', { age })
				: tr('updated', { age });
			stale = staleInfo.stale;
			// "Open claude.ai" is wrong advice when it is open but
			// failing. One blip on fresh numbers is not worth a line;
			// being signed out is: they will not update until sign-in.
			signedOut = !!snapshot.usage && fetchStatus?.state === 'signed-out' && fetchStatus.at > snapshot.updatedAt;
			const problem = signedOut || (snapshot.usage && fetchStatus?.at > snapshot.updatedAt && (stale || refreshAsked)) ? fetchProblem() : '';
			if (problem) text = `${tr('updated', { age })} · ${problem}`;
		}
		setFreshness(text, { stale: stale || signedOut, link: stale || signedOut });
	}
	/** "Open claude.ai to refresh" is an instruction, so it is a link. */
	function setFreshness(text, { stale = false, link = false } = {}) {
		const el = $('freshness');
		el.hidden = !text;
		el.classList.toggle('stale', stale);
		// Same line as last time: keep the node (and its focus).
		const shown = el.children[0];
		if (el.textContent === text && !!shown === link) return;
		// Only the age moved on: a focused link must stay the same node.
		if (link && shown) { shown.textContent = text; return; }
		if (shown && document.activeElement === shown) $('refresh').focus?.();
		el.textContent = link ? '' : text;
		if (!link) return;
		const a = document.createElement('a');
		a.href = 'https://claude.ai';
		a.target = '_blank';
		a.rel = 'noreferrer';
		a.textContent = text;
		el.appendChild(a);
	}

	/** A destructive button: the first click only arms its label, a
	 * later one runs it. The second half of a double-click (detail > 1)
	 * never confirms. */
	function twoStep(id, idleKey, confirmKey, { warn = () => {}, run }) {
		const button = $(id);
		let armed = null;
		const label = () => { button.textContent = shared.t(armed ? confirmKey : idleKey, locale); };
		const disarm = () => {
			if (!armed) return;
			clearTimeout(armed);
			armed = null;
			label();
			warn(false);
		};
		button.addEventListener('blur', disarm);
		button.addEventListener('click', async (e) => {
			if (e?.detail > 1) return;
			if (armed) { disarm(); await run(); return; }
			armed = setTimeout(disarm, 8000);
			label();
			warn(true);
		});
		return label;
	}
	const renderClear = twoStep('clear-history', 'clear', 'clearConfirm', {
		warn: (on) => { setStatus('history-status', on ? tr('clearWarn') : ''); if (on) announce(tr('clearWarn')); },
		run: clearHistory
	});
	const renderReset = twoStep('reset-settings', 'resetSettings', 'resetSettingsConfirm', {
		warn: (on) => { if (on) announce(tr('resetSettingsConfirm')); },
		run: () => replaceSettings(shared.normalizeSettings(null), $('reset-settings'))
	});

	/** Accounts that report only model caps: show the tightest one. */
	function loneBucket(usage) {
		if ([usage?.five_hour, usage?.seven_day].some((w) => Number.isFinite(w?.utilization))) return null;
		const best = (Array.isArray(usage?.buckets) ? usage.buckets : [])
			.filter((b) => Number.isFinite(b?.pct))
			.reduce((a, b) => (!a || b.pct > a.pct ? b : a), null);
		return best && { ...best, label: best.label || tr('limitGeneric'), window: best.window_hours <= 6 ? 'session' : 'weekly' };
	}

	let lastAlertLevel = null;
	function render() {
		// A window past its reset has no current percentage to show.
		const usage = shared.liveUsage(snapshot?.usage || null);
		// Locale first: everything below renders text with it.
		locale = shared.resolveLocale ? shared.resolveLocale(globalThis.navigator?.language, settings.language) : locale;
		const relabel = locale !== appliedLocale;
		applyLocale();
		if (relabel) relabelStatuses();
		// The legend dash is typography, not part of the string.
		for (const [line, key] of [['session', 'sessionShort'], ['weekly', 'weeklyShort']]) {
			for (const el of document.querySelectorAll(`.legend-${line}`)) el.textContent = `${line === 'weekly' ? '--' : '—'} ${tr(key)}`;
		}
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
		const readable = shared.hasUsableUsage(snapshot?.usage);
		const lone = binding ? null : loneBucket(usage);
		const bucket = binding || lone;
		// The tightest bar (lowest % left among the bars shown) is
		// the one accent bar: the same winner as the badge and the
		// row on claude.ai. A binding bucket outranks both windows.
		const winner = shared.bindingUsage(usage);
		const tightest = winner && {
			prefix: { five_hour: 'session', seven_day: 'weekly' }[winner.key] || 'binding', pct: winner.pct
		};
		$('binding-block').hidden = !bucket;
		if (bucket) {
			const label = `${capName(bucket)}${binding ? ` · ${shared.t('runsOutFirst', locale)}` : ''}`;
			$('binding-label').textContent = label;
			renderWindow('binding',
				{ utilization: bucket.pct, resets_at: bucket.resets_at }, label,
				tightest?.prefix === 'binding');
		}
		renderClear();
		renderReset();
		const evts = demo?.events || (shared.detectEvents && snapshot?.previousUsage ? shared.detectEvents(snapshot.previousUsage, usage, Date.now(), { locale, currAt: snapshot.updatedAt || null, prevAt: snapshot.previousUsageAt || null }) : []);
		$('events-section').hidden = !evts.length;
		if (evts.length) $('events').replaceChildren(...evts.map((e) => { const d = document.createElement('p'); d.textContent = e.text; if (e.severity === 'warn') d.className = 'warn-text'; return d; }));
		// A window with no reading gets no row: dashes beside an empty
		// track read as broken, not as "nothing here".
		// An ended window keeps its row: "Reset due" says why.
		const absent = (w) => !Number.isFinite(w?.utilization) && !w?.ended;
		$('session-block').hidden = absent(usage?.five_hour);
		$('weekly-block').hidden = absent(usage?.seven_day);
		renderWindow('session', usage?.five_hour, null, tightest?.prefix === 'session');
		renderWindow('weekly', usage?.seven_day, null, tightest?.prefix === 'weekly');
		renderFreshness();
		// Announce only when the tightest limit gets worse (low, then
		// reached) while the popup is open, never on every re-render.
		const alertLevel = !tightest ? 0 : tightest.pct >= 100 ? 2 : 100 - tightest.pct < 10 ? 1 : 0;
		if (lastAlertLevel !== null && alertLevel > lastAlertLevel) {
			const name = tightest.prefix === 'binding' ? capName(bucket)
				: tr(tightest.prefix === 'session' ? 'sessionShort' : 'weeklyShort');
			announce(`${name}: ${alertLevel === 2 ? tr('limitReached') : pctText(tightest.pct)}`);
		}
		lastAlertLevel = alertLevel;
		$('empty').hidden = readable || isRefused() || snapshot?.state === 'no-limits';
		$('empty').textContent = fetchProblem() || `${tr('noUsage')} ${tr('noUsageReload')}`;
		$('open-claude').hidden = $('empty').hidden;
		const noLimits = $('no-limits');
		noLimits.hidden = snapshot?.state !== 'no-limits';
		if (!noLimits.hidden) noLimits.textContent = shared.t('noLimits', locale);

		renderHistory(usage);

		renderExtras(usage);
		renderSettings();
		renderSettingsPreview();

		for (const input of document.querySelectorAll('[data-setting]')) {
			const key = input.dataset.setting;
			// Older versions could also turn busy hours off in the list.
			input.checked = !!settings[key] && !(key === 'showPeak' && settings.peakMode === 'off');
		}
	}

	$('details').addEventListener('toggle', () => renderExtras(shared.liveUsage(snapshot?.usage || null)));

	/** Save, or put the control back and say beside it that it failed.
	 * Resolves to whether it was saved. */
	async function saveSettings(control) {
		$('settings-undo').hidden = true; // undo covers only the last replacement
		setStatus('save-status', '');
		if (demo) return true;
		try {
			await storeWrite({ ccSettings: settings });
			return true;
		} catch (err) {
			// Not saved: show what is really in force, not the choice.
			console.warn('Claude Counter: settings not saved', err);
			const stored = await ext.storage.local.get(['ccSettings']).catch(() => null);
			if (stored) settings = shared.normalizeSettings(stored.ccSettings);
			sayNotSaved(control);
			return false;
		}
	}
	/** The failure, beside the control that was used. */
	function sayNotSaved(control) {
		// After the whole row, never inside a side-by-side pair.
		const row = ['.block-label', '.price-row', 'label'].map((sel) => control?.closest?.(sel)).find(Boolean);
		(row || control)?.after?.($('save-status'));
		setStatus('save-status', tr('saveFailed'));
		announce(tr('saveFailed'));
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
	async function clearHistory() {
		const emptied = Object.fromEntries(Object.entries(profiles || {})
			.map(([id, p]) => [id, p && { ...p, history: [], context: null }]));
		// Clear means clear: history, forecast, profile histories,
		// context and draft go; snapshot/settings stay (live state,
		// not history). Tombstone stops stale tabs resurrecting it.
		try {
			await storeWrite({
				ccHistory: [], ccForecastLog: [], ccProfiles: emptied,
				ccContext: null, ccDraft: null,
				ccHistoryClearedAt: Date.now()
			}, { replace: true });
		} catch {
			setStatus('history-status', tr('clearFailed'));
			announce(tr('clearFailed'));
			return;
		}
		history = [];
		observations = [];
		if (profiles) profiles = emptied;
		context = null;
		draft = null;
		render();
		setStatus('history-status', tr('historyCleared'));
		announce(tr('historyCleared'));
		$('history-title').focus?.();
	}

	/** Replace every setting at once, with a way back beside the control. */
	let settingsBefore = null; // {before, after} of that replacement
	let undoReturn = null; // takes focus when Undo hides itself
	async function replaceSettings(next, control) {
		const before = settings;
		try {
			if (!demo) await storeWrite({ ccSettings: next });
		} catch {
			sayNotSaved(control);
			return;
		}
		setStatus('save-status', '');
		settings = next;
		offerUndo(before, control);
		render();
		announce(tr('settingsReset'));
	}
	function offerUndo(before, control, returnTo = control) {
		settingsBefore = { before, after: settings };
		undoReturn = returnTo;
		for (const [statusId, ids] of Object.entries(FIELD_ERRORS)) setFieldError(ids, statusId);
		control.after?.($('settings-undo'));
		$('settings-undo').hidden = false;
	}
	$('settings-undo').addEventListener('click', async () => {
		if (!settingsBefore) return;
		const undone = settingsBefore;
		// Only what the replacement changed, and only where nothing newer
		// (the row collapsed on claude.ai, say) has been chosen since.
		const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
		settings = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key,
			same(value, undone.after[key]) ? undone.before[key] : value]));
		settingsBefore = null;
		undoReturn?.focus?.(); // before the button that has it is hidden
		const saved = await saveSettings($('settings-undo'));
		render();
		if (saved) { announce(tr('settingsUndone')); return; }
		settingsBefore = undone; // still possible: offer it again
		$('settings-undo').hidden = false;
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
		setStatus('notify-status', granted ? '' : tr('notifyDenied'));
		if (!granted) announce(tr('notifyDenied'));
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
			if (key === 'showPeak' && input.checked && settings.peakMode === 'off') settings.peakMode = 'pacific';
			await saveSettings(input);
			render();
		});
	}

	// Hero reset-alert button: same queueReminder setting as the
	// Settings toggle, including the optional notifications
	// permission. Denied permission leaves it off and unchanged.
	$('reset-alert').addEventListener('click', async () => {
		if (settings.queueReminder) {
			settings = { ...settings, queueReminder: false };
			await saveSettings($('reset-alert'));
			render();
			return;
		}
		if (!(await allowAlerts($('reset-alert')))) return;
		settings = { ...settings, queueReminder: true };
		await saveSettings($('reset-alert'));
		render();
	});

	// Refresh affordance: ask any open claude.ai tab (via a storage flag
	// the content script watches — no new permission) to re-fetch usage.
	// The spinner clears when a newer snapshot lands, or after a timeout
	// with a plain hint if no tab answered.
	function stopRefreshing(hint) {
		clearTimeout(refreshTimer);
		refreshTimer = null;
		const btn = $('refresh');
		btn.classList.remove('spinning');
		btn.setAttribute('aria-disabled', 'false');
		refreshHint = hint || '';
		if (hint) { renderFreshness(); announce(hint); }
	}
	$('refresh').addEventListener('click', async () => {
		const btn = $('refresh');
		// aria-disabled, not disabled: disabling would drop focus.
		if (refreshTimer) return;
		refreshHint = '';
		refreshAsked = true;
		btn.setAttribute('aria-disabled', 'true');
		btn.classList.add('spinning');
		setFreshness(shared.t('refreshing', locale));
		announce(shared.t('refreshing', locale));
		if (demo) { refreshTimer = setTimeout(() => { stopRefreshing(); renderFreshness(); }, 600); return; }
		// Timer first: it is also the re-entry guard across the await.
		refreshTimer = setTimeout(() => stopRefreshing(tr('noTabAnswered')), 5000);
		try { await storeWrite({ ccRefreshRequest: Date.now() }); } catch { stopRefreshing(tr('fetchFailed')); }
	});
	/** A claude.ai tab reported on the fetch. */
	function onFetchStatus() {
		if (!refreshTimer) return;
		if (fetchStatus?.state === 'checking') {
			// A tab is on it: give the request its own full timeout.
			clearTimeout(refreshTimer);
			refreshTimer = setTimeout(() => stopRefreshing(tr('fetchFailed')), 25000);
			return;
		}
		stopRefreshing();
		const age = tr('updated', { age: shared.formatAge(snapshot?.updatedAt, Date.now(), locale) });
		announce(fetchProblem() || age);
	}

	const historyStatus = (message) => { setStatus('history-status', message); announce(message); };
	$('import-history').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		e.target.value = ''; // allow re-importing the same file
		if (!file || !shared.parseHistoryImport) return;
		if (file.size > 5 * 1024 * 1024) {
			historyStatus(tr('importTooLarge'));
			return;
		}
		const imported = shared.parseHistoryImport(await file.text());
		if (!imported?.length) {
			historyStatus(tr('historyImportBad'));
			return;
		}
		await finishImport('history-status', 'historyImported',
			{ ccHistory: shared.mergeHistory(history, imported) }, imported);
		announce($('history-status').textContent);
	});
	/** Save an import, then show what was actually stored: the merge
	 * drops points from before the last clear, and says so. The caller
	 * announces the result, after any focus move of its own. */
	async function finishImport(statusId, doneKey, write, imported, extraKey = '') {
		let merged;
		try {
			merged = (await storeWrite(write, { userImport: true })) || write;
		} catch {
			setStatus(statusId, shared.t('importFailed', locale));
			return false;
		}
		if (merged.ccSettings) settings = shared.normalizeSettings(merged.ccSettings);
		if (merged.ccHistory) history = shared.normalizeHistory(merged.ccHistory);
		if (merged.ccProfiles) profiles = merged.ccProfiles;
		render();
		const skipped = (imported || []).some((pt) => pt.t <= (merged.ccHistoryClearedAt || 0));
		setStatus(statusId, [shared.t(doneKey, locale),
			skipped ? shared.t('importSkipped', locale) : '', extraKey && tr(extraKey)].filter(Boolean).join(' '));
		return true;
	}
	$('language').addEventListener('change', async () => { settings = { ...settings, language: $('language').value }; await saveSettings($('language')); render(); });
	$('badge-mode').addEventListener('change', async () => {
		settings = { ...settings, badgeMode: $('badge-mode').value };
		await saveSettings($('badge-mode')); render();
	});
	const savePrice = async () => {
		const field = $('plan-price');
		const typed = String(field.value).trim();
		// Letters in a number field read as '', which is not "cleared".
		const ok = !field.validity?.badInput && (!typed || Number(typed) > 0);
		setFieldError(['plan-price'], 'price-status', ok ? '' : 'priceInvalid');
		if (!ok) return; // left as typed, to be corrected
		settings = shared.normalizeSettings({ ...settings, planPrice: typed ? Number(typed) : null });
		await saveSettings(field); render();
	};
	$('plan-price').addEventListener('change', savePrice);
	$('plan-currency').addEventListener('change', async () => {
		settings = shared.normalizeSettings({ ...settings, planCurrency: $('plan-currency').value || 'USD' });
		await saveSettings($('plan-currency')); render();
	});
	$('alert-thresholds').addEventListener('change', async () => {
		const typed = $('alert-thresholds').value.split(',').map((x) => x.trim().replace(/%$/, '')).filter(Boolean).map(Number);
		// Anything unusable: the thresholds in force stay, and it says so.
		const ok = typed.length > 0 && typed.every((n) => n > 0 && n <= 100);
		setFieldError(['alert-thresholds'], 'thresholds-status', ok ? '' : 'thresholdsInvalid');
		if (!ok) return; // left as typed, to be corrected
		settings = shared.normalizeSettings({ ...settings, alertThresholds: typed });
		await saveSettings($('alert-thresholds'));
		$('alert-thresholds').value = settings.alertThresholds.join(', ');
		render();
	});

	$('usage-display').addEventListener('change', async () => {
		settings = { ...settings, usageDisplay: $('usage-display').value };
		await saveSettings($('usage-display')); render();
	});
	$('effort-level').addEventListener('change', async () => {
		settings = { ...settings, effortLevel: $('effort-level').value };
		await saveSettings($('effort-level')); render();
	});
	/** Save number fields together, or keep them as typed and say why. */
	function numberGroup(statusId, valid, errorKey, patch) {
		const ids = FIELD_ERRORS[statusId];
		const save = async () => {
			const values = ids.map((id) => parseFloat($(id).value));
			const ok = values.every(Number.isFinite) && valid(...values);
			setFieldError(ids, statusId, ok ? '' : errorKey);
			if (!ok) return;
			settings = shared.normalizeSettings({ ...settings, ...patch(...values) });
			await saveSettings($(ids[0])); render();
		};
		for (const id of ids) $(id).addEventListener('change', save);
	}
	const validHours = (start, end) => start >= 0 && end <= 24 && start < end;
	numberGroup('peak-hours-status', validHours, 'hoursInvalid',
		(start, end) => ({ peakStartHour: start, peakEndHour: end }));
	numberGroup('multiplier-status', (n) => n >= 1 && n <= 3, 'multiplierInvalid', (n) => ({ peakMultiplier: n }));
	$('peak-mode').addEventListener('change', async () => {
		const mode = $('peak-mode').value;
		setFieldError(['peak-start', 'peak-end'], 'peak-hours-status');
		// Choosing "5–11 Pacific" means exactly that: drop custom hours.
		const { peakStartHour, peakEndHour } = mode === 'pacific' ? shared.DEFAULT_SETTINGS : settings;
		settings = shared.normalizeSettings({ ...settings, peakMode: mode, peakStartHour, peakEndHour });
		await saveSettings($('peak-mode')); render();
	});
	numberGroup('work-hours-status', validHours, 'hoursInvalid',
		(start, end) => ({ workStartHour: start, workEndHour: end }));
	$('export-digest').addEventListener('click', () => {
		if (!shared.weeklyDigest) return;
		const digest = shared.weeklyDigest(history);
		download(`claude-counter-digest-${digest.weekKey}.md`, text.digestMarkdown(digest, snapshot?.usage || null), 'text/markdown');
	});
	$('export-snapshot').addEventListener('click', () => {
		if (!shared.snapshotExport) return;
		const snap = shared.snapshotExport({ usage: snapshot?.usage || null, history, context, updatedAt: snapshot?.updatedAt || Date.now() });
		download('claude-counter-snapshot.json', JSON.stringify(snap, null, 2) + '\n', 'application/json');
	});
	$('theme-mode').addEventListener('change', async () => {
		settings = shared.normalizeSettings({ ...settings, theme: $('theme-mode').value });
		await saveSettings($('theme-mode')); render();
	});

	// Copy summary / redacted diagnostics / one-file backup.
	const detailsStatus = (text) => { setStatus('details-status', text); announce(text); };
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
				detailsStatus(ok ? doneLabel : tr('copyFailed'));
			} catch { detailsStatus(tr('copyFailed')); }
		}
	}
	$('copy-summary').addEventListener('click', () => {
		copyText(shared.summaryText({ snapshot, settings, link: $('summary-link').checked }, Date.now(), locale), tr('summaryCopied'));
	});
	$('copy-diagnostics').addEventListener('click', () => {
		if (!shared.diagnosticsText) return;
		const version = demo ? 'demo' : ext.runtime.getManifest().version;
		copyText(shared.diagnosticsText({ version, snapshot, settings, history, profiles }), tr('diagnosticsCopied'));
	});
	$('export-backup').addEventListener('click', () => {
		if (!shared.buildBackup) return;
		const backup = shared.buildBackup({ settings, history, profiles });
		download('claude-counter-backup.json', `${JSON.stringify(backup)}\n`, 'application/json');
		detailsStatus(tr('backupExported'));
	});
	let pendingBackup = null; // read and shown, waiting for Import or Cancel
	function showBackupPreview(parsed) {
		pendingBackup = parsed;
		$('import-preview').hidden = !parsed;
	}
	$('import-cancel').addEventListener('click', () => {
		showBackupPreview(null);
		$('import-backup').focus?.(); // the button that had it is gone
	});
	$('import-backup').addEventListener('change', async (e) => {
		const file = e.target.files?.[0];
		e.target.value = ''; // allow re-importing the same file
		if (!file || !shared.parseBackup) return;
		showBackupPreview(null);
		setStatus('details-status', ''); // not announce(): it has to notice a repeat
		if (file.size > (shared.BACKUP_MAX_BYTES || 2 * 1024 * 1024)) {
			detailsStatus(shared.t('importTooLarge', locale));
			return;
		}
		const parsed = shared.parseBackup(await file.text());
		if (!parsed) {
			detailsStatus(shared.t('backupBad', locale));
			return;
		}
		// Asked now, so that Import can prompt straight from its click.
		parsed.notifyHeld = demo || !ext?.permissions
			|| await ext.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
		// Say what the file holds; nothing changes until Import.
		const date = parsed.exportedAtMs ? new Date(parsed.exportedAtMs).toLocaleDateString(locale) : file.name || 'JSON';
		const points = parsed.history?.length || 0;
		const accounts = Object.keys(parsed.profiles || {}).length;
		$('import-summary').textContent = [shared.tn('importPreview', locale, points, { date, points }),
			accounts ? tr('importAccounts', { n: accounts }) : '',
			tr(parsed.settings ? 'importReplacesSettings' : 'importKeepsSettings'),
			points || accounts ? tr('importMerges') : ''].filter(Boolean).join(' ');
		showBackupPreview(parsed);
		$('import-confirm').focus?.();
	});
	$('import-confirm').addEventListener('click', async () => {
		const parsed = pendingBackup;
		if (!parsed) return; // second half of a double-click
		pendingBackup = null;
		// Merge, never blind-replace: history/profiles union through
		// the same storage contract as every other write.
		const write = {};
		let alertsNote = '';
		if (parsed.settings) {
			write.ccSettings = parsed.settings;
			// Notification toggles arriving via backup still need the
			// optional permission, asked for only when not already held.
			if (!parsed.notifyHeld && NOTIFY_KEYS.some((k) => parsed.settings[k]) && !(await requestNotifications())) {
				write.ccSettings = { ...parsed.settings, ...Object.fromEntries(NOTIFY_KEYS.map((k) => [k, false])) };
				alertsNote = 'notifyDenied';
			}
		}
		if (parsed.history) write.ccHistory = shared.mergeHistory(history, parsed.history);
		if (parsed.profiles) write.ccProfiles = shared.mergeProfiles(profiles || {}, parsed.profiles);
		const before = settings;
		const saved = await finishImport('details-status', 'backupImported', write, parsed.history, alertsNote);
		showBackupPreview(null);
		$('import-backup').focus?.();
		announce($('details-status').textContent);
		if (saved && parsed.settings) { offerUndo(before, $('details-status'), $('import-backup')); render(); }
	});

	if (demo) {
		render();
		return;
	}

	$('version').textContent = `v${ext.runtime.getManifest().version} · `;
	let loaded = false;
	ext.storage.local.get(['ccSnapshot', 'ccSettings', 'ccHistory', 'ccContext', 'ccProfiles', 'ccDraft', 'ccForecastLog', 'ccFetchStatus', 'ccQueueReminder']).then((stored) => {
		snapshot = stored.ccSnapshot || null;
		settings = shared.normalizeSettings(stored.ccSettings);
		history = shared.normalizeHistory(stored.ccHistory);
		context = stored.ccContext || null;
		profiles = stored.ccProfiles || null;
		draft = stored.ccDraft || null;
		observations = stored.ccForecastLog || [];
		fetchStatus = stored.ccFetchStatus || null;
		armedReminder = stored.ccQueueReminder || null;
		loaded = true;
		render();
	}).catch((err) => {
		console.warn('Claude Counter: storage not read', err);
		if (loaded) return; // read fine; drawing it is what failed
		// Defaults must not pass for the saved settings, nor be saved over them.
		for (const id of ['details', 'settings-details', 'refresh']) $(id).hidden = true;
		$('empty').textContent = tr('loadFailed');
		$('empty').hidden = false;
		announce(tr('loadFailed'));
	});
	let renderQueued = false;
	const queueRender = () => {
		if (renderQueued || !loaded) return;
		renderQueued = true;
		globalThis.requestAnimationFrame(() => { renderQueued = false; render(); });
	};
	ext.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (!['ccSnapshot', 'ccSettings', 'ccHistory', 'ccContext', 'ccProfiles', 'ccDraft', 'ccForecastLog', 'ccFetchStatus', 'ccQueueReminder']
			.some((k) => changes[k])) return;
		if (changes.ccSnapshot) { snapshot = changes.ccSnapshot.newValue || null; refreshHint = ''; if (refreshTimer) { stopRefreshing(); announce(tr('updated', { age: shared.formatAge(snapshot?.updatedAt, Date.now(), locale) })); } }
		if (changes.ccSettings) {
			const next = shared.normalizeSettings(changes.ccSettings.newValue);
			// Our own save coming back: its control already rendered it.
			const echo = JSON.stringify(next) === JSON.stringify(settings);
			if (echo && Object.keys(changes).length === 1) return;
			if (!echo) settings = next;
		}
		if (changes.ccHistory) history = shared.normalizeHistory(changes.ccHistory.newValue);
		if (changes.ccContext) context = changes.ccContext.newValue || null;
		if (changes.ccProfiles) profiles = changes.ccProfiles.newValue || null;
		if (changes.ccDraft) draft = changes.ccDraft.newValue || null;
		if (changes.ccForecastLog) observations = changes.ccForecastLog.newValue || [];
		if (changes.ccQueueReminder) armedReminder = changes.ccQueueReminder.newValue || null;
		if (changes.ccFetchStatus) { fetchStatus = changes.ccFetchStatus.newValue || null; onFetchStatus(); }
		queueRender();
	});
	// Countdowns/freshness/peak must not freeze while popup is open.
	setInterval(queueRender, 30000);
})();
