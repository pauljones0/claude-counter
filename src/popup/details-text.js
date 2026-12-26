/**
 * @file details-text.js — localized sentences for the popup's Details,
 * the copied summary, and the weekly summary file.
 *
 * Turns the numbers returned by analytics/advanced/reliability into
 * text in the user's language. Popup only, so claude.ai tabs never
 * load it. Pure: no DOM, no storage, no network.
 */
(() => {
	'use strict';
	const { shared } = globalThis.ClaudeCounter || {};
	if (!shared?.tf || !shared.addStrings) throw new Error('ClaudeCounter details-text.js loaded before: i18n.js');

	const PROVENANCE_KEYS = Object.freeze({
		official: 'provOfficial', measured: 'provMeasured', estimated: 'provEstimated', modelled: 'provModelled'
	});
	const PROVENANCE_LABELS = Object.freeze({
		'Session %': 'sessionShort', 'Weekly %': 'weeklyShort', Credits: 'creditsName', 'Context tokens': 'provTokens',
		'Forecasts / pace / messages-left': 'provForecasts', 'Cache penalty / API-equivalent $': 'provCosts'
	});

	function detailsText(locale = 'en') {
		const t = (key, vars) => shared.tf(key, locale, vars);
		/** Number with a fixed number of decimals, in the locale's format. */
		const n = (value, digits = 1) => value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
		const signed = (value, digits = 1) => `${value >= 0 ? '+' : ''}${n(value, digits)}`;
		const whole = (value) => n(value, 0);
		const usd = (value) => shared.formatMoney(value, 'USD', locale);
		/** "a–b", or just "a" when both ends read the same. */
		const span = (low, high) => (low === high ? low : `${low}–${high}`);
		const duration = (ms) => shared.formatDurationMs(ms, locale);
		const join = (...parts) => parts.filter(Boolean).join(' · ');
		const points = (value) => t('pointsValue', { n: n(value) });
		const windowName = (w) => t(w === 'session' ? 'windowSession' : 'windowWeekly');
		const clock = (hour) => shared.formatClock(new Date(2023, 0, 1, 0, Math.round(hour * 60)), locale);
		const dayHour = ({ day, hour }) => // 2023-01-01 was a Sunday, day 0
			`${new Date(2023, 0, 1 + day).toLocaleDateString(locale, { weekday: 'short' })} ${clock(hour)}`;

		const tip = ({ id, vars }) => ({
			'fresh-chat': () => t('tipFreshChat', { pct: whole(vars.pct) }),
			compact: () => t('tipCompact', { pct: whole(vars.pct) }),
			cache: () => t('tipCache', { amount: usd(vars.usd) }),
			'smaller-model': () => t('tipSmallerModel', { here: vars.here, fresh: vars.fresh }),
			pace: () => t('tipPace', {
				label: vars.key === 'five_hour' ? t('sessionShort') : vars.key === 'seven_day' ? t('weeklyShort') : vars.label,
				pct: whole(vars.pct)
			})
		}[id]());

		return {
			n, signed, points, clock, tip,

			/** Projected unused quota and plan advice; either may be absent. */
			waste(waste, fit) {
				const { low, high } = waste?.unusedRange || { low: waste?.unusedPct, high: waste?.unusedPct };
				const pct = waste && span(whole(low), whole(high));
				const worth = (unused) => shared.formatMoney(waste.weekPrice * unused / 100, waste.currency, locale);
				return join(
					!waste ? '' : waste.weekPrice
						? t('wasteMoney', { pct, amount: span(worth(low), worth(high)) })
						: t('wasteNoPrice', { pct }),
					{
						'downgrade-candidate': () => t('fitDowngrade', { pct: whole(fit.maxWeekly) }),
						'upgrade-or-credits': () => t('fitUpgrade'),
						'session-capped': () => t('fitSession', { n: whole(fit.sessionHits) })
					}[fit?.advice]?.()
				);
			},
			drain: (drain) => t('drainAlert', { ratio: n(drain.ratio) }),
			apiCost: (low, high) => join(t('apiCost', { amount: span(usd(low.usd), usd(high.usd)) }), high.modelKnown ? '' : t('modelUnknown')),
			coldReturn: (low, high) => t('coldReturn', { amount: span(usd(low), usd(high)) }),
			/** One window's past error, and its direction once it is clear. */
			accuracy(acc, window) {
				if (!acc.samples) return '';
				const biased = acc.samples >= 5 && Math.abs(Math.log(acc.biasFactor)) > Math.log(1.25);
				return `${windowName(window)}: ${join(
					shared.tn('accuracyLine', locale, acc.samples, { n: n(acc.medianErrorFactor, 2), count: whole(acc.samples) }),
					biased ? t('accuracyBias', { n: n(acc.biasFactor, 2) }) : '')}`;
			},
			draft(forecast) {
				const windows = [forecast.session, forecast.weekly, forecast.bucket].filter(Boolean);
				const nameOf = (w) => (w.label ? t(w.window === 'session' ? 'capSession' : 'capWeekly', { label: w.label }) : windowName(w.window));
				// firstToRunOut is the English name: "weekly", "Opus session".
				const first = windows.find((w) => (w.label ? `${w.label} ${w.window}` : w.window) === forecast.firstToRunOut);
				if (!windows.length) return t('draftWeighted', { n: whole(forecast.weightedTokens) });
				const costs = windows.map((w) => t('draftWindow', {
					window: nameOf(w), pct: n(w.pct), low: n(w.low), high: n(w.high)
				}));
				if (windows.length > 1 && first) costs.push(t('draftFirst', { window: nameOf(first) }));
				return t('draftCost', { costs: join(...costs) });
			},
			burnSplit: (split) => join(
				t('burnSplit', { total: n(split.totalPerHour), fresh: n(split.newWorkPerHour), reread: n(split.cachedRereadPerHour) }),
				split.routineAdvisor ? t('burnRoutine') : ''),
			budget: (budget) => t('budgetLine', { pct: n(budget.perDayPct), days: n(budget.daysLeft) }),
			replyCost({ lastPct, medianPct, samples, repliesLeft, expensiveChat }) {
				return join(
					shared.tn('replyCost', locale, samples, { last: n(lastPct), median: n(medianPct), n: whole(samples) }),
					repliesLeft ? t('repliesLeft', { low: whole(repliesLeft.low), high: whole(repliesLeft.high) }) : '',
					expensiveChat ? t('replyExpensive', {
						here: n(expensiveChat.hereMedianPct), elsewhere: n(expensiveChat.elsewhereMedianPct)
					}) : ''
				);
			},
			peak(peak) {
				const vars = {
					start: clock(peak.startHour), end: clock(peak.endHour), n: peak.peakMultiplier.toLocaleString(locale),
					zone: t(peak.zone === 'local' ? 'zoneLocal' : 'zonePacific')
				};
				if (!peak.isPeak && !peak.warnBeforePeak) return t('peakOffNow', vars);
				return join(t(peak.isPeak ? 'peakNow' : 'peakSoon', vars),
					t(peak.isPeak ? 'peakDeferNow' : 'peakDeferSoon', { duration: duration(peak.changesInMs) }));
			},
			workingPace(work) {
				if (work.status === 'on') return t('workOn');
				return join(
					t(work.status === 'over' ? 'workAhead' : 'workBehind', { duration: duration(Math.abs(work.timeAheadMs)) }),
					work.catchUpMultiplier === null ? '' : t('workBurn', { n: n(work.catchUpMultiplier, 2) })
				);
			},
			/** Grouped by source: "Official: Session, Weekly · Estimated: …". */
			provenance(rows) {
				const groups = new Map();
				for (const { label, provenance } of rows) {
					const name = PROVENANCE_LABELS[label] ? t(PROVENANCE_LABELS[label]) : label.replace(/ %$/, '');
					groups.set(provenance, [...(groups.get(provenance) || []), name]);
				}
				return join(...[...groups].map(([source, items]) => t(PROVENANCE_KEYS[source], { items: items.join(', ') })));
			},
			attributionRow: ({ key, points: burned, share }) => t('attrRow', {
				name: key === 'unknown model' ? t('unknownModel') : key, points: points(burned), pct: whole(share * 100)
			}),
			period: (w) => `${duration(w.days * 86400000)}: ${points(w.current)}${w.hasPrevious
				? ` ${t('periodChange', { pct: signed(w.changePct, 0) })}` : ''}`,
			/** The heatmap's strongest hours in words; colour alone says nothing. */
			busiest(grid, count = 3) {
				const cells = grid.flatMap((row, day) => row.map((value, hour) => ({ day, hour, value })))
					.filter((c) => c.value > 0).sort((a, b) => b.value - a.value).slice(0, count);
				return cells.length ? t('busiest', { times: cells.map((c) => `${dayHour(c)} (${points(c.value)})`).join(', ') }) : '';
			},
			/** Every heatmap value in words, one line per day with any use. */
			hoursByDay: (grid) => grid.flatMap((row, day) => {
				const used = row.flatMap((value, hour) => (value > 0 ? [`${clock(hour)} ${points(value)}`] : []));
				const name = new Date(2023, 0, 1 + day).toLocaleDateString(locale, { weekday: 'long' });
				return used.length ? [`${name}: ${used.join(', ')}`] : [];
			}),
			/** Spoken twin of the sparkline. */
			trend: (trend) => ['session', 'weekly'].filter((key) => trend[key].length >= 2).map((key) => {
				const values = trend[key].map((p) => p.pct);
				return t('sparkSeries', {
					window: t(key === 'session' ? 'sessionShort' : 'weeklyShort'), now: whole(values.at(-1)),
					low: whole(Math.min(...values)), high: whole(Math.max(...values))
				});
			}).join('. '),

			/** Weekly summary file, from weeklyDigest() numbers. */
			digestMarkdown(digest, usage) {
				const { byModel, comparison, busiest } = digest;
				return [
					`# ${t('digestTitle')}`,
					t('digestWeekOf', { date: digest.weekKey }),
					'',
					`- ${t('digestBurned', { points: points(byModel.total) })}`,
					`- ${comparison.hasPrevious ? t('digestVsPrev', { pct: signed(comparison.changePct, 0) }) : t('digestNoPrev')}`,
					...byModel.rows.slice(0, 5).map((r) => `- ${this.attributionRow(r)}`),
					`- ${busiest ? t('busiest', { times: dayHour(busiest) }) : t('digestNoBusiest')}`,
					...shared.advisorTips({ usage }).map((x) => `- ${t('digestTip', { tip: tip(x) })}`),
					'',
					t('digestFooter')
				].join('\n') + '\n';
			}
		};
	}

	const PROJECT_URL = 'https://github.com/pauljones0/claude-counter';

	/** Plain-text usage summary for pasting anywhere. Percentages
	 * lead the way the popup leads (settings.usageDisplay).
	 * link: end with the project page, only when the user ticked it. */
	function summaryText({ snapshot = null, settings = null, link = false } = {}, nowMs = Date.now(), locale = 'en') {
		const t = (key, vars) => shared.tf(key, locale, vars);
		const usage = shared.liveUsage(snapshot?.usage || null, nowMs);
		if (!usage) return t('summaryNone');
		const leadLeft = shared.normalizeSettings(settings).usageDisplay !== 'used';
		const share = (pct) => t(leadLeft ? 'pctLeft' : 'pctUsed', { n: Math.round(leadLeft ? 100 - pct : pct) });
		const isPct = (pct) => typeof pct === 'number' && Number.isFinite(pct);
		const withReset = (text, resetsAt) => {
			const reset = resetsAt ? shared.resetLabel({ resets_at: resetsAt }, nowMs, locale) : '';
			return reset ? `${text} · ${reset}` : text;
		};
		const lines = [t('summaryTitle')];
		for (const [key, name] of [['five_hour', 'session'], ['seven_day', 'weekly']]) {
			const w = usage[key];
			if (isPct(w?.utilization)) lines.push(withReset(`${t(name)}: ${share(w.utilization)}`, w.resets_at));
			else if (w?.ended) lines.push(`${t(name)}: ${shared.resetLabel(w, nowMs, locale)}`);
		}
		for (const b of Array.isArray(usage.buckets) ? usage.buckets : []) {
			if (!isPct(b?.pct)) continue;
			const sessionish = /five|5h|session/i.test(String(b.key || ''))
				|| (typeof b.window_hours === 'number' && b.window_hours > 0 && b.window_hours <= 6);
			const label = String(b.label || '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 40) || t('limitGeneric');
			lines.push(withReset(t(sessionish ? 'bucketSession' : 'bucketWeekly', { label, left: share(b.pct) }), b.resets_at));
		}
		const first = shared.bindingBucket(usage);
		if (first) {
			lines.push(t('summaryFirst', {
				label: first.label, window: t(first.window === 'session' ? 'windowSession' : 'windowWeekly'), left: share(first.pct)
			}));
		}
		if (typeof snapshot.updatedAt === 'number') {
			lines.push(t('updated', { age: shared.formatAge(snapshot.updatedAt, nowMs, locale) }));
		}
		if (link === true) lines.push(PROJECT_URL);
		return lines.join('\n');
	}

	Object.assign(shared, { detailsText, summaryText });
	if (typeof module !== 'undefined' && module.exports) module.exports = shared;
})();
