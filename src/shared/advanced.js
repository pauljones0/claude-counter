/**
 * @file advanced.js — limits[] parsing, pre-send forecast, attachment
 * weighing, learned limit calibration, burn split, provenance,
 * peak/effort weighting, multi-account profiles, attribution,
 * weekly digest, streaming double-count guard.
 *
 * Original implementation (feature ideas only from other tools; no code
 * copied, AGPL/GPL projects treated as inspiration). No DOM/network.
 * Loaded after shared/usage.js + shared/analytics.js; merges into
 * globalThis.ClaudeCounter.shared.
 *
 * Honesty rules: authoritative percentages are labelled "official";
 * everything modelled is labelled "estimated". Absent payload fields
 * stay absent. Peak-hour weighting is a user-adjustable heuristic, not
 * an Anthropic-published rule.
 */
(() => {
	'use strict';
	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	const base = CC.shared || {};
	base.core.assertDeps('advanced.js', ['normalizeSettings', 'medianOf', 'parseUsageBuckets']);
	const { num, clamp100, quantile } = base.core;
	const median = base.medianOf;

	// ---------- 6. Provenance tags ----------
	const PROVENANCE = Object.freeze({
		official: 'official', measured: 'measured', estimated: 'estimated',
		modelled: 'modelled', userEntered: 'you entered', local: 'local history'
	});
	function provenanceTag(kind) { return PROVENANCE[kind] || 'estimated'; }
	/** Rows describing where each headline number comes from. */
	function provenanceRows(usage, context = null) {
		const rows = [];
		if (usage?.five_hour) rows.push({ label: 'Session %', provenance: 'official' });
		if (usage?.seven_day) rows.push({ label: 'Weekly %', provenance: 'official' });
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number') continue;
			rows.push({ label: `${b.label || b.key || 'Limit'} %`, provenance: 'official' });
		}
		if (usage?.credits) rows.push({ label: 'Credits', provenance: 'official' });
		if (context?.calibrated) {
			rows.push({ label: 'Context tokens', provenance: context.calibrated.tier === 'measured' ? 'measured' : 'estimated' });
		}
		rows.push({ label: 'Forecasts / pace / messages-left', provenance: 'modelled' });
		rows.push({ label: 'Cache penalty / API-equivalent $', provenance: 'estimated' });
		return rows;
	}

	// ---------- 1. Modern limits[] array + no-5h plans ----------
	function limitKind(entry) {
		const raw = String(entry?.type ?? entry?.kind ?? entry?.name ?? entry?.id ?? entry?.key ?? '').slice(0, 128).toLowerCase();
		const model = String(entry?.model ?? entry?.model_family ?? '').slice(0, 64).toLowerCase();
		// Model check first: five_hour_opus is a model bucket, not the
		// session window.
		const earlyModel = model || (raw.match(/(opus|sonnet|haiku|fable|design)/) || [])[1] || '';
		if (earlyModel && !/^(five_hour|seven_day|weekly|session|5h|7d)$/.test(raw)) {
			const label = earlyModel.charAt(0).toUpperCase() + earlyModel.slice(1);
			return { slot: 'bucket', key: `seven_day_${earlyModel}`, label };
		}
		if (/five|5h|session/.test(raw)) return { slot: 'five_hour', key: 'five_hour', label: 'session' };
		if (/seven|7d|weekly/.test(raw) && !model && !/(opus|sonnet|haiku|fable|design)/.test(raw)) {
			return { slot: 'seven_day', key: 'seven_day', label: 'weekly' };
		}
		const modelName = model || (raw.match(/(opus|sonnet|haiku|fable|design)/) || [])[1] || '';
		if (modelName) {
			const label = modelName.charAt(0).toUpperCase() + modelName.slice(1);
			return { slot: 'bucket', key: `seven_day_${modelName}`, label };
		}
		if (/routine/.test(raw)) return { slot: 'routines', key: 'routines', label: 'Routines' };
		if (/credit|overage|extra/.test(raw)) return { slot: 'credits', key: 'credits', label: 'Credits' };
		const label = raw.replace(/[_-]+/g, ' ').trim().slice(0, 60);
		return { slot: 'bucket', key: (raw || 'limit').slice(0, 80), label: label || 'Limit' };
	}
	function limitWindowHours(entry, slot) {
		const direct = num(entry?.window_hours) ?? num(entry?.windowHours);
		if (direct > 0) return Math.min(direct, 24 * 31);
		const seconds = num(entry?.window_seconds) ?? num(entry?.duration_seconds);
		if (seconds > 0) return Math.min(seconds / 3600, 24 * 31);
		const text = String(entry?.window ?? entry?.duration ?? entry?.period ?? '').toLowerCase();
		const m = text.match(/(\d+(?:\.\d+)?)\s*(h|hour|d|day)/);
		if (m) return Math.min(parseFloat(m[1]) * (m[2].startsWith('d') ? 24 : 1), 24 * 31);
		return slot === 'five_hour' ? 5 : 168;
	}
	/**
	 * Parse a limits[] array (endpoint % scale=1, SSE fraction scale=100;
	 * auto-detected per entry when scale is null: utilization <=1.5 with a
	 * fraction-looking sibling is treated as fraction only if caller says).
	 * Returns {five_hour, seven_day, buckets, limits, hasFiveHour} or null.
	 * Every limit the payload lists is preserved in `limits`.
	 */
	function parseLimitsArray(raw, scale = 1) {
		const list = Array.isArray(raw) ? raw
			: Array.isArray(raw?.limits) ? raw.limits
			: Array.isArray(raw?.message_limit?.limits) ? raw.message_limit.limits
			: Array.isArray(raw?.windows?.limits) ? raw.windows.limits : null;
		if (!list || !list.length) return null;
		const out = { five_hour: null, seven_day: null, buckets: [], limits: [] };
		for (const entry of list.slice(0, 64)) {
			if (!entry || typeof entry !== 'object') continue;
			let pct = num(entry.utilization) ?? num(entry.pct) ?? num(entry.percent) ?? num(entry.percentage);
			if (pct !== null) pct *= scale;
			else if (num(entry.used) !== null && num(entry.limit) > 0) pct = (entry.used / entry.limit) * 100;
			else if (num(entry.remaining) !== null && num(entry.limit) > 0) pct = 100 - (entry.remaining / entry.limit) * 100;
			if (pct === null || !Number.isFinite(pct)) continue;
			const { slot, key, label } = limitKind(entry);
			const resetMs = base.parseResetMs ? base.parseResetMs(entry.resets_at ?? entry.reset_at ?? entry.resetsAt ?? entry.reset) : null;
			const normalized = {
				key, label, pct: Math.round(clamp100(pct) * 10000) / 10000,
				utilization: Math.round(clamp100(pct) * 10000) / 10000,
				resets_at: resetMs ? new Date(resetMs).toISOString() : null,
				window_hours: limitWindowHours(entry, slot),
				provenance: 'official'
			};
			out.limits.push(normalized);
			if (slot === 'five_hour' && !out.five_hour) {
				out.five_hour = { utilization: normalized.pct, resets_at: normalized.resets_at, window_hours: normalized.window_hours };
			} else if (slot === 'seven_day' && !out.seven_day) {
				out.seven_day = { utilization: normalized.pct, resets_at: normalized.resets_at, window_hours: normalized.window_hours };
			} else if (slot === 'bucket') {
				if (!out.buckets.some((b) => b.key === key)) {
					out.buckets.push({ key, label, pct: normalized.pct, resets_at: normalized.resets_at, window_hours: normalized.window_hours });
				}
			}
		}
		if (!out.limits.length) return null;
		if (!out.buckets.length) delete out.buckets;
		out.hasFiveHour = !!out.five_hour;
		out.hasSevenDay = !!out.seven_day;
		return out;
	}
	/** Headline window: weekly when there is no 5h limit (e.g. Ultra). */
	function headlineUsage(usage) {
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		if (binding) return binding;
		return null;
	}
	function isNoFiveHourPlan(usage) {
		return !!(usage && !usage.five_hour && (usage.seven_day || (usage.buckets || []).length));
	}

	// ---------- 7. Peak-hour / effort weighting (heuristic, adjustable) ----------
	const EFFORT_WEIGHTS = Object.freeze({ low: 0.6, medium: 1, high: 1.6, max: 2.5, auto: 1 });
	const EFFORT_OUTPUT_TOKENS = Object.freeze({ low: 400, medium: 1000, high: 2500, max: 5000, auto: 1000 });
	function effortWeight(effort) {
		return EFFORT_WEIGHTS[String(effort || 'auto').toLowerCase()] ?? 1;
	}
	/**
	 * Peak heuristic: weekday local hours [peakStartHour, peakEndHour).
	 * Not an Anthropic-published rule; multiplier/start/end are settings.
	 */
	function peakHourInfo(nowMs = Date.now(), settings = {}, usage = null) {
		// Pacific model (reliability.js) is the default; local mode and
		// older load orders fall through to the local-hours heuristic.
		if (base.pacificPeakInfo && settings?.peakMode !== 'local') {
			const info = base.pacificPeakInfo(nowMs, settings, usage);
			if (info) return info;
			return { isPeak: false, multiplier: 1, peakMultiplier: num(settings?.peakMultiplier) ?? 1.25, label: 'peak model hidden for this plan', hidden: true };
		}
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings;
		const start = num(s.peakStartHour) ?? 9;
		const end = num(s.peakEndHour) ?? 17;
		const multiplier = num(s.peakMultiplier) ?? 1.25;
		const d = new Date(nowMs);
		const weekday = d.getDay() >= 1 && d.getDay() <= 5;
		const hour = d.getHours() + d.getMinutes() / 60;
		const isPeak = weekday && hour >= start && hour < end;
		let changesAtMs = null;
		if (weekday) {
			const boundary = new Date(d);
			if (isPeak) { boundary.setHours(Math.floor(end), (end % 1) * 60, 0, 0); changesAtMs = boundary.getTime(); }
			else if (hour < start) { boundary.setHours(Math.floor(start), (start % 1) * 60, 0, 0); changesAtMs = boundary.getTime(); }
		}
		return {
			isPeak, multiplier: isPeak ? multiplier : 1, peakMultiplier: multiplier,
			startHour: start, endHour: end, changesAtMs,
			label: isPeak
				? `peak hours (heuristic ×${multiplier})${changesAtMs ? `, ends in ${base.formatDurationMs ? base.formatDurationMs(changesAtMs - nowMs) : ''}` : ''}`
				: 'off-peak (heuristic)'
		};
	}

	// ---------- 3. Attachment weighing ----------
	/**
	 * Image tokens via 28x28 patches after model downscale. Higher-res
	 * families keep more pixels. Estimate with a range, never exact.
	 */
	function weighImage({ width, height, model = null } = {}) {
		if (!(num(width) > 0) || !(num(height) > 0)) return null;
		const family = base.modelFamily ? base.modelFamily(model) : 'default';
		const highRes = family === 'opus' || family === 'fable';
		const maxPixels = highRes ? 3600000 : 1200000;
		const maxEdge = highRes ? 2576 : 1568;
		let w = width, h = height;
		const edgeScale = Math.min(1, maxEdge / Math.max(w, h));
		w *= edgeScale; h *= edgeScale;
		const pixelScale = Math.min(1, Math.sqrt(maxPixels / (w * h)));
		w *= pixelScale; h *= pixelScale;
		const tokens = Math.ceil(w / 28) * Math.ceil(h / 28);
		return {
			kind: 'image', tokens, low: Math.round(tokens * 0.85), high: Math.round(tokens * 1.15),
			effectiveWidth: Math.round(w), effectiveHeight: Math.round(h),
			label: `image ≈${tokens.toLocaleString()} tokens (estimated)`
		};
	}
	function weighAttachment(att = {}) {
		const name = String(att.name || att.file_name || '').toLowerCase();
		const mime = String(att.mime || att.type || att.content_type || '').toLowerCase();
		const bytes = num(att.bytes) ?? num(att.size) ?? num(att.file_size);
		if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(name) || att.kind === 'image') {
			const img = weighImage({ width: att.width, height: att.height, model: att.model });
			if (img) return { ...img, name: att.name || att.file_name || null };
			// Unknown dimensions: rough placeholder range, labelled.
			return { kind: 'image', tokens: 1500, low: 500, high: 2700, name: att.name || null, label: 'image ≈500–2,700 tokens (size unknown, estimated)' };
		}
		if (mime === 'application/pdf' || name.endsWith('.pdf') || att.kind === 'pdf') {
			const pages = num(att.pages) ?? num(att.page_count);
			const textTokens = num(att.textLength) > 0 ? att.textLength / 3.5 : null;
			if (pages > 0) {
				const low = Math.round(Math.max(pages * 1500, textTokens || 0));
				const high = Math.round(pages * 3000 + (textTokens || 0));
				return { kind: 'pdf', tokens: Math.round((low + high) / 2), low, high, pages, name: att.name || null, label: `PDF ${pages}p ≈${low.toLocaleString()}–${high.toLocaleString()} tokens (estimated)` };
			}
			if (textTokens) return { kind: 'pdf', tokens: Math.round(textTokens), low: Math.round(textTokens * 0.8), high: Math.round(textTokens * 1.6), name: att.name || null, label: 'PDF text ≈ tokens (estimated)' };
			return { kind: 'pdf', tokens: 3000, low: 1500, high: 9000, name: att.name || null, label: 'PDF ≈1,500–9,000 tokens (pages unknown, estimated)' };
		}
		// Text-like: UTF-8 bytes / 3.5, range /4.5../2.5.
		const charCount = num(att.textLength) ?? num(att.chars);
		const byteCount = bytes ?? charCount;
		if (byteCount > 0) {
			return {
				kind: 'text', tokens: Math.round(byteCount / 3.5),
				low: Math.round(byteCount / 4.5), high: Math.round(byteCount / 2.5),
				name: att.name || att.file_name || null,
				label: `text file ≈${Math.round(byteCount / 3.5).toLocaleString()} tokens (estimated)`
			};
		}
		return { kind: 'unknown', tokens: 0, low: 0, high: 0, name: att.name || null, label: 'attachment size unknown' };
	}
	function weighAttachments(list = [], model = null) {
		const items = (Array.isArray(list) ? list : []).map((a) => weighAttachment({ ...a, model: a.model || model }));
		const sum = (k) => items.reduce((acc, i) => acc + (i[k] || 0), 0);
		return { items, tokens: sum('tokens'), low: sum('low'), high: sum('high'), count: items.length };
	}
	/** Read a PDF page count locally from raw bytes text (best effort). */
	function pdfPageCountFromText(text) {
		if (typeof text !== 'string') return null;
		const counts = [...text.matchAll(/\/Type\s*\/Page[^s]/g)].length;
		if (counts > 0) return counts;
		const declared = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => parseInt(m[1], 10)).filter((n) => n > 0);
		return declared.length ? Math.max(...declared) : null;
	}

	// ---------- 4. Learned limit size + forecast error ----------
	/**
	 * Observations: {t, window:'session'|'weekly', weightedTokens,
	 * predictedPct, actualPct}. Implied limit = weightedTokens /
	 * (actualPct/100). Median across observations; confidence grows
	 * with sample count. Also accepts history jumps that carry
	 * weightedTokens.
	 */
	function normalizeObservations(raw) {
		if (!Array.isArray(raw)) return [];
		return raw.filter((o) => o && num(o.t) > 0 && num(o.weightedTokens) > 0 && num(o.actualPct) > 0.01)
			.map((o) => ({
				t: o.t, window: o.window === 'weekly' ? 'weekly' : 'session',
				weightedTokens: o.weightedTokens,
				predictedPct: num(o.predictedPct), actualPct: o.actualPct,
				model: typeof o.model === 'string' ? o.model.slice(0, 80) : null,
				conversationId: typeof o.conversationId === 'string' ? o.conversationId.slice(0, 80) : null,
				...(typeof o.accountId === 'string' ? { accountId: o.accountId.slice(0, 128) } : {})
			})).slice(-200);
	}
	/** One account's share of the forecast log. Entries from before
	 * tagging have no accountId and still count for everyone. */
	function observationsForOrg(raw, orgId) {
		return (Array.isArray(raw) ? raw : [])
			.filter((o) => !o?.accountId || !orgId || o.accountId === orgId);
	}
	function observationsFromHistory(history) {
		const pts = base.normalizeHistory ? base.normalizeHistory(history) : [];
		const out = [];
		for (let i = 1; i < pts.length; i++) {
			const weighted = num(pts[i].weightedTokens);
			// Over a long gap the jump is not this one message's cost.
			if (!(weighted > 0) || pts[i].t - pts[i - 1].t >= 6 * 3600000) continue;
			const dSession = num(pts[i].session) !== null && num(pts[i - 1].session) !== null ? pts[i].session - pts[i - 1].session : null;
			const dWeekly = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null ? pts[i].weekly - pts[i - 1].weekly : null;
			if (dSession > 0.05 && dSession < 50) out.push({ t: pts[i].t, window: 'session', weightedTokens: weighted, actualPct: dSession, model: pts[i].model || null });
			if (dWeekly > 0.01 && dWeekly < 50) out.push({ t: pts[i].t, window: 'weekly', weightedTokens: weighted, actualPct: dWeekly, model: pts[i].model || null });
		}
		return out;
	}
	function learnedLimitSizes(observations, history = []) {
		// Same send is recorded in both the forecast log and history
		// (weightedTokens stamp); dedupe by window+actual+tokens so
		// samples/confidence aren't double-counted.
		const seen = new Set();
		const all = [...normalizeObservations(observations), ...observationsFromHistory(history)]
			.filter((o) => { const k = `${o.t}|${o.window}|${o.actualPct.toFixed(3)}|${Math.round(o.weightedTokens)}`;
				if (seen.has(k)) return false; seen.add(k); return true; });
		const forWindow = (window) => {
			const implied = all.filter((o) => o.window === window)
				.map((o) => o.weightedTokens / (o.actualPct / 100))
				.filter((v) => v > 1000 && v < 1e9);
			if (!implied.length) return null;
			const med = median(implied);
			const spread = implied.length >= 3 ? (quantile(implied, 0.75) - quantile(implied, 0.25)) / med : null;
			return {
				limitTokens: Math.round(med), samples: implied.length,
				// Many samples that disagree are not a confident estimate.
				confidence: implied.length < 8 || spread > 1 ? 'low' : implied.length < 30 || spread > 0.5 ? 'medium' : 'high',
				spread
			};
		};
		return { session: forWindow('session'), weekly: forWindow('weekly') };
	}
	const MIN_LEARNED_SAMPLES = 3;
	const PRIOR_UNCERTAINTY = 1.68; // assumed 80% error factor before any history
	const PRIOR_WEIGHT = 5; // ...worth this many observations
	/**
	 * Past forecast error as a multiplicative factor (2 = off by 2x
	 * either way). uncertaintyFactor is the 80th percentile of those
	 * errors, at the split-conformal rank ceil(0.8(n+1)), blended in log
	 * space with a wide prior that fades as history grows. It is never
	 * below the median error and is not capped at the prior: bad
	 * forecasts must widen the band. biasFactor > 1 means actual cost
	 * runs above forecast. Pass a window to score only its forecasts.
	 */
	function forecastAccuracy(observations, window = null) {
		const obs = normalizeObservations(observations)
			.filter((o) => num(o.predictedPct) > 0.01 && (!window || o.window === window));
		const n = obs.length;
		if (!n) return { samples: 0, medianErrorFactor: null, biasFactor: null, uncertaintyFactor: PRIOR_UNCERTAINTY, label: 'no forecast history yet (estimated)' };
		const logs = obs.map((o) => Math.log(o.actualPct / o.predictedPct));
		const errors = logs.map(Math.abs).sort((a, b) => a - b);
		const medLog = median(errors);
		const q80 = errors[Math.min(n, Math.ceil(0.8 * (n + 1))) - 1];
		const blended = (n * q80 + PRIOR_WEIGHT * Math.log(PRIOR_UNCERTAINTY)) / (n + PRIOR_WEIGHT);
		const med = Math.exp(medLog);
		return {
			samples: n, medianErrorFactor: med, biasFactor: Math.exp(median(logs)),
			uncertaintyFactor: Math.max(1.08, Math.exp(Math.max(medLog, blended))),
			label: `forecasts off by ~${med.toFixed(2)}× median over ${n} readings (local history)`
		};
	}
	function recordForecastObservation(raw, observation) {
		const list = normalizeObservations(raw);
		if (!observation || !(num(observation.weightedTokens) > 0) || !(num(observation.actualPct) > 0.01)) return list;
		return [...list, {
			t: num(observation.t) || Date.now(),
			window: observation.window === 'weekly' ? 'weekly' : 'session',
			weightedTokens: observation.weightedTokens,
			predictedPct: num(observation.predictedPct),
			actualPct: observation.actualPct,
			model: typeof observation.model === 'string' ? observation.model.slice(0, 80) : null,
			conversationId: typeof observation.conversationId === 'string' ? observation.conversationId.slice(0, 80) : null,
			...(typeof observation.accountId === 'string' ? { accountId: observation.accountId.slice(0, 128) } : {})
		}].slice(-200);
	}


	/** Today's weekly budget: remaining weekly % spread over the
	 * fractional days left until reset. Null without a weekly window. */
	function dailyBudget(usage, nowMs = Date.now()) {
		const pct = num(usage?.seven_day?.utilization);
		const resetMs = base.parseResetMs ? base.parseResetMs(usage?.seven_day?.resets_at) : null;
		if (pct === null || !resetMs || resetMs <= nowMs) return null;
		const daysLeft = (resetMs - nowMs) / 86400000;
		const remaining = Math.max(0, 100 - pct);
		const perDay = remaining / Math.max(1, daysLeft); // last day: what is left, not a daily rate
		return {
			remainingPct: remaining, daysLeft, perDayPct: perDay,
			label: `weekly budget ≈${perDay.toFixed(1)}%/day for ${daysLeft.toFixed(1)} days to finish at cap (modelled)`
		};
	}
	/**
	 * Measured per-reply cost from forecast observations (actual %
	 * jump after a send). Replies-left as a p25-p75 range, and an
	 * expensive-chat flag when this chat's median reply costs >1.8x
	 * the median elsewhere (>=3 samples each). Labelled measured
	 * local history; overlapping sends/other devices can inflate a
	 * delta, so this is attribution, not billing.
	 */
	function replyCostStats(observations, usage = null, conversationId = null) {
		const obs = normalizeObservations(observations).filter((o) => o.window === 'session');
		if (obs.length < 3) return null;
		const deltas = obs.map((o) => o.actualPct);
		const med = median(deltas);
		const pct = num(usage?.five_hour?.utilization);
		const remaining = pct === null ? null : Math.max(0, 100 - pct);
		const repliesLeft = remaining === null ? null : {
			low: Math.floor(remaining / Math.max(quantile(deltas, 0.75), 0.01)),
			high: Math.floor(remaining / Math.max(quantile(deltas, 0.25), 0.01)),
			median: Math.floor(remaining / Math.max(med, 0.01))
		};
		let expensiveChat = null;
		if (conversationId) {
			const here = obs.filter((o) => o.conversationId === conversationId).map((o) => o.actualPct);
			const elsewhere = obs.filter((o) => o.conversationId && o.conversationId !== conversationId).map((o) => o.actualPct);
			if (here.length >= 3 && elsewhere.length >= 3) {
				const hereMed = median(here), elseMed = median(elsewhere);
				if (elseMed > 0 && hereMed > 1.8 * elseMed) {
					expensiveChat = { hereMedianPct: hereMed, elsewhereMedianPct: elseMed, ratio: hereMed / elseMed,
						label: `this chat's replies cost ~${hereMed.toFixed(1)}% vs ~${elseMed.toFixed(1)}% elsewhere (${(hereMed / elseMed).toFixed(1)}x, measured) — a fresh chat may stretch quota` };
				}
			}
		}
		return {
			samples: obs.length, medianPct: med, lastPct: deltas[deltas.length - 1],
			repliesLeft, expensiveChat, provenance: 'measured',
			label: `last reply +${deltas[deltas.length - 1].toFixed(1)}% session · median +${med.toFixed(1)}% over ${obs.length} replies${repliesLeft ? ` · ~${repliesLeft.low}-${repliesLeft.high} replies left` : ''} (measured, local)`
		};
	}

	// ---------- 2. Pre-send forecast: will this message fit? ----------
	/**
	 * Weighted-token model (estimated): draft + attachments at input
	 * weight, context re-read discounted when cache is warm, expected
	 * reply at ~5x input weight scaled by effort, peak multiplier on
	 * top. Converted to % via learned limit sizes when available;
	 * otherwise via median observed jump scaling. Nominal 80% range
	 * from that window's own past forecast errors.
	 */
	function preSendForecast({
		draftTokens = 0, draftChars = null, attachmentTokens = 0, attachments = null,
		contextTokens = 0, cacheWarm = false, model = null, effort = 'auto',
		usage = null, history = [], observations = [], settings = {},
		nowMs = Date.now(), expectedOutputTokens = null
	} = {}) {
		const draft = num(draftTokens) > 0 ? draftTokens
			: num(draftChars) > 0 ? Math.round(draftChars / 3.5) : 0;
		const attach = attachments ? weighAttachments(attachments, model).tokens : (num(attachmentTokens) || 0);
		if (draft <= 0 && attach <= 0) return null;
		const effortKey = String(effort || 'auto').toLowerCase();
		const output = num(expectedOutputTokens) > 0 ? expectedOutputTokens
			: (EFFORT_OUTPUT_TOKENS[effortKey] ?? 1000);
		const contextWeight = cacheWarm ? 0.05 : 0.5;
		const peak = peakHourInfo(nowMs, settings, usage);
		const weightedTokens = Math.round(
			(draft + attach + (num(contextTokens) || 0) * contextWeight + output * 5 * effortWeight(effortKey))
			* peak.multiplier
		);
		const learned = learnedLimitSizes(observations, history);
		const accuracy = forecastAccuracy(observations);
		const pctFor = (window, usageWindow) => {
			const current = num(usageWindow?.utilization);
			let pct = null, basis = null;
			if (learned[window]?.samples >= MIN_LEARNED_SAMPLES) {
				pct = (weightedTokens / learned[window].limitTokens) * 100;
				basis = `learned limit ~${learned[window].limitTokens.toLocaleString()} weighted tokens (${learned[window].samples} samples)`;
			} else if (base.messagesLeftV2 && window === 'session') {
				const msgs = base.messagesLeftV2(history, usage, { model, contextTokens });
				if (msgs?.medianJump) {
					// Scale a typical jump by this draft vs a typical context.
					const scale = Math.max(0.2, Math.min(5, (draft + attach + 1000) / 3000));
					pct = msgs.medianJump * scale;
					basis = 'scaled from your typical message jump (local history)';
				}
			}
			if (pct === null) return null;
			// Session and weekly errors differ; never pool their bands.
			const uncertainty = forecastAccuracy(observations, window).uncertaintyFactor;
			const low = pct / uncertainty, high = pct * uncertainty;
			return {
				window, pct, low, high, basis,
				currentPct: current,
				afterPct: current === null ? null : current + pct,
				afterHighPct: current === null ? null : current + high,
				fits: current === null ? null : current + pct < 100,
				fitsHigh: current === null ? null : current + high < 100
			};
		};
		const session = usage?.five_hour ? pctFor('session', usage.five_hour) : null;
		const weekly = usage?.seven_day ? pctFor('weekly', usage.seven_day) : null;
		const windows = [session, weekly].filter(Boolean);
		const firstToRunOut = windows.length
			? [...windows].sort((a, b) => (b.afterPct ?? b.pct) - (a.afterPct ?? a.pct))[0].window : null;
		const fmt = (w) => w ? `${w.window} +${w.pct.toFixed(1)}% (${w.low.toFixed(1)}–${w.high.toFixed(1)}%)` : null;
		return {
			draftTokens: draft, attachmentTokens: attach, contextTokens: num(contextTokens) || 0,
			cacheWarm: !!cacheWarm, effort: effortKey, expectedOutputTokens: output,
			peak, weightedTokens, session, weekly, firstToRunOut,
			learned, accuracy, provenance: 'estimated',
			label: windows.length
				? `this message ≈ ${windows.map(fmt).join(' · ')}${firstToRunOut && windows.length > 1 ? ` · ${firstToRunOut} runs out first` : ''} (estimated)`
				: `this message ≈ ${weightedTokens.toLocaleString()} weighted tokens (estimated; send a few messages to learn your limit size)`
		};
	}

	// ---------- 5. Burn split: new work vs cached re-reads ----------
	function burnRateSplit(history, { model = null } = {}) {
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => num(p.session) !== null);
		if (pts.length < 4) return null;
		let newWork = 0, reread = 0, hours = 0, jumps = 0;
		for (let i = 1; i < pts.length; i++) {
			const dtH = (pts[i].t - pts[i - 1].t) / 3600000;
			const d = pts[i].session - pts[i - 1].session;
			if (dtH <= 0.01 || dtH >= 6 || d <= 0 || d >= 50) continue;
			const ctx = num(pts[i].contextTokens) || 0;
			// Share of a jump attributable to re-reading existing context:
			// grows with context size, discounted when cache was warm.
			let rereadShare = ctx > 0 ? ctx / (ctx + 20000) : 0.2;
			if (pts[i].cacheWarm) rereadShare *= 0.3;
			rereadShare = Math.min(0.9, rereadShare);
			reread += d * rereadShare;
			newWork += d * (1 - rereadShare);
			hours += dtH; jumps++;
		}
		if (!jumps || hours <= 0) return null;
		const family = base.modelFamily ? base.modelFamily(model) : 'default';
		const routineAdvisor = (family === 'opus' || family === 'fable') && newWork / Math.max(1, jumps) < 2
			? 'routine turns on an expensive model — a smaller model may stretch quota (estimated)' : null;
		return {
			newWorkPerHour: newWork / hours, cachedRereadPerHour: reread / hours,
			totalPerHour: (newWork + reread) / hours,
			rereadShare: (newWork + reread) > 0 ? reread / (newWork + reread) : 0,
			jumps, routineAdvisor, provenance: 'modelled',
			label: `burn ≈${((newWork + reread) / hours).toFixed(1)}pt/h (${(newWork / hours).toFixed(1)} new work + ${(reread / hours).toFixed(1)} cached re-reads, modelled)`
		};
	}

	// ---------- 8. Multi-account profiles + Enterprise/API defensive ----------
	function profileLabel(profile) {
		return profile?.label || profile?.usage?.org?.name || profile?.usage?.plan ||
			(profile?.accountId ? `account ${String(profile.accountId).slice(0, 8)}` : 'account');
	}
	function upsertProfile(rawProfiles, accountId, patch = {}, nowMs = Date.now()) {
		const profiles = (rawProfiles && typeof rawProfiles === 'object' && !Array.isArray(rawProfiles)) ? { ...rawProfiles } : {};
		if (!accountId || accountId === '__proto__' || accountId === 'constructor') return profiles;
		const prev = profiles[accountId] || {};
		profiles[accountId] = {
			...prev, ...patch, accountId,
			...(Array.isArray(patch.history) ? { history: patch.history.slice(-600) } : {}),
			label: patch.label || prev.label || patch.usage?.org?.name || prev.usage?.org?.name || null,
			updatedAt: nowMs
		};
		// Cap stored profiles so storage stays bounded.
		const entries = Object.entries(profiles).filter(([, v]) => v && typeof v === 'object')
			.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
		return Object.fromEntries(entries.slice(0, 10));
	}
	/** Merge two profile maps (multi-tab): per account, newer updatedAt
	 * wins for usage/context, histories union-merge so neither tab's
	 * points are lost. Dangerous keys dropped. */
	function mergeProfiles(a, b) {
		const clean = (raw) => {
			const out = {};
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
			for (const [k, v] of Object.entries(raw)) {
				if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
				if (v && typeof v === 'object') out[k] = { ...v, history: Array.isArray(v.history) ? v.history.slice(-600) : [] };
			}
			return out;
		};
		const left = clean(a), right = clean(b);
		const out = { ...left };
		for (const [k, v] of Object.entries(right)) {
			const prev = out[k];
			if (!prev) { out[k] = v; continue; }
			const newer = (v.updatedAt || 0) >= (prev.updatedAt || 0) ? v : prev;
			const older = newer === v ? prev : v;
			out[k] = {
				...older, ...newer, accountId: k,
				history: base.mergeHistory ? base.mergeHistory(older.history, newer.history) : newer.history,
				updatedAt: Math.max(prev.updatedAt || 0, v.updatedAt || 0)
			};
		}
		const entries = Object.entries(out).sort((x, y) => (y[1].updatedAt || 0) - (x[1].updatedAt || 0));
		return Object.fromEntries(entries.slice(0, 10));
	}
	function listProfiles(rawProfiles) {
		if (!rawProfiles || typeof rawProfiles !== 'object') return [];
		return Object.values(rawProfiles)
			.filter((p) => p && p.accountId)
			.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
			.map((p) => ({
				accountId: p.accountId, label: profileLabel(p), updatedAt: p.updatedAt || null,
				sessionPct: num(p.usage?.five_hour?.utilization),
				weeklyPct: num(p.usage?.seven_day?.utilization),
				plan: p.usage?.plan || null,
				historyPoints: Array.isArray(p.history) ? p.history.length : 0
			}));
	}
	/** Enterprise / API Console spend, only if a payload carries it. */
	function parseSpendBuckets(raw) {
		if (!raw || typeof raw !== 'object') return null;
		const out = {};
		const money = (o) => {
			if (!o || typeof o !== 'object') return null;
			const spent = num(o.spent) ?? num(o.month_to_date) ?? num(o.mtd_spend) ?? num(o.total_spend) ?? num(o.amount);
			const limit = num(o.limit) ?? num(o.org_limit) ?? num(o.monthly_limit) ?? num(o.cap);
			if (spent === null && limit === null) return null;
			return {
				spent, limit, currency: typeof o.currency === 'string' ? o.currency.slice(0, 8).toUpperCase() : 'USD',
				pct: spent !== null && limit > 0 ? clamp100((spent / limit) * 100) : null,
				provenance: 'official'
			};
		};
		const enterprise = money(raw.enterprise) || money(raw.enterprise_spend) || money(raw.org_spend);
		if (enterprise) out.enterprise = enterprise;
		const apiRaw = raw.api_console || raw.api_spend || raw.api_usage;
		const api = money(apiRaw);
		if (api) {
			out.apiSpend = {
				...api,
				daily: Array.isArray(apiRaw.daily) ? apiRaw.daily
					.filter((d) => d && (num(d.amount) !== null || num(d.spent) !== null))
					.map((d) => ({ date: d.date || null, amount: num(d.amount) ?? num(d.spent) })).slice(-90) : [],
				keys: Array.isArray(apiRaw.keys) ? apiRaw.keys
					.filter((k) => k && (k.name || k.id))
					.map((k) => ({ name: String(k.name || k.id).slice(0, 60), spent: num(k.spent) ?? num(k.amount) })).slice(0, 20) : []
			};
		}
		return Object.keys(out).length ? out : null;
	}
	function displayPct(pct, settings = {}) {
		if (num(pct) === null) return null;
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings;
		return s.usageDisplay === 'remaining' ? Math.max(0, 100 - pct) : pct;
	}

	// ---------- 9. Attribution + period comparisons ----------
	function localDayKey(t) { const d = new Date(t); const pad = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
	function attributionBreakdown(history, by = 'model') {
		const pts = base.normalizeHistory ? base.normalizeHistory(history) : [];
		const totals = new Map();
		let total = 0;
		for (let i = 1; i < pts.length; i++) {
			const dWeekly = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null
				? pts[i].weekly - pts[i - 1].weekly : null;
			const dSession = num(pts[i].session) !== null && num(pts[i - 1].session) !== null
				? pts[i].session - pts[i - 1].session : null;
			const delta = dWeekly !== null && dWeekly > 0 && dWeekly < 50 ? dWeekly
				: dSession !== null && dSession > 0 && dSession < 50 ? dSession / 7 : null;
			if (delta === null) continue;
			let key;
			if (by === 'day') key = localDayKey(pts[i].t);
			else if (by === 'conversation') key = pts[i].conversationId || 'unknown chat';
			else if (by === 'project') key = pts[i].project || 'no project';
			else key = pts[i].model ? (base.modelFamily ? base.modelFamily(pts[i].model) : pts[i].model) : 'unknown model';
			totals.set(key, (totals.get(key) || 0) + delta);
			total += delta;
		}
		return {
			by, total,
			rows: [...totals.entries()].map(([key, points]) => ({
				key, points, share: total > 0 ? points / total : 0
			})).sort((a, b) => b.points - a.points)
		};
	}
	function periodComparison(history, nowMs = Date.now()) {
		const pts = base.normalizeHistory ? base.normalizeHistory(history) : [];
		const burnBetween = (fromMs, toMs) => {
			let sum = 0;
			for (let i = 1; i < pts.length; i++) {
				if (pts[i].t < fromMs || pts[i].t > toMs) continue;
				const d = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null
					? pts[i].weekly - pts[i - 1].weekly : null;
				if (d > 0 && d < 50) sum += d;
			}
			return sum;
		};
		const D = 86400000;
		const windows = [7, 30, 90].map((days) => {
			const current = burnBetween(nowMs - days * D, nowMs);
			const previous = burnBetween(nowMs - 2 * days * D, nowMs - days * D);
			return {
				days, current, previous,
				changePct: previous > 0 ? ((current - previous) / previous) * 100 : null,
				hasPrevious: previous > 0
			};
		});
		return { windows, provenance: 'local history' };
	}

	// ---------- 11. Weekly digest (local) ----------
	function weekKey(nowMs = Date.now()) {
		const d = new Date(nowMs);
		const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
		const pad = (n) => String(n).padStart(2, '0');
		return `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
	}
	function shouldSendWeeklyDigest(lastSentWeekKey, nowMs = Date.now(), settings = {}) {
		const s = base.normalizeSettings ? base.normalizeSettings(settings) : settings;
		if (s.weeklyDigest !== true) return false; // opt-in only
		return new Date(nowMs).getDay() === 1 && lastSentWeekKey !== weekKey(nowMs);
	}
	function weeklyDigest(history, usage = null, nowMs = Date.now()) {
		const D = 86400000;
		const pts = (base.normalizeHistory ? base.normalizeHistory(history) : [])
			.filter((p) => p.t >= nowMs - 7 * D);
		const byModel = attributionBreakdown(pts, 'model');
		const byDay = attributionBreakdown(pts, 'day');
		const heat = base.usageHeatmap ? base.usageHeatmap(pts) : null;
		let busiest = null;
		if (heat?.hasData) {
			let best = 0;
			heat.grid.forEach((row, day) => row.forEach((v, hour) => {
				if (v > best) { best = v; busiest = { day, hour, points: v }; }
			}));
		}
		const comparison = periodComparison(history, nowMs).windows[0];
		const tips = base.advisorTips ? base.advisorTips({ usage }) : [];
		const lines = [
			'# Claude Counter weekly digest',
			`Week of ${weekKey(nowMs)} (local history only)`,
			'',
			`- Weekly quota burned (recorded): ${byModel.total.toFixed(1)}pt`,
			comparison.hasPrevious
				? `- vs previous 7 days: ${comparison.changePct >= 0 ? '+' : ''}${comparison.changePct.toFixed(0)}%`
				: '- vs previous 7 days: not enough history yet',
			...byModel.rows.slice(0, 5).map((r) => `- ${r.key}: ${r.points.toFixed(1)}pt (${Math.round(r.share * 100)}%)`),
			busiest ? `- Busiest: ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][busiest.day]} ${busiest.hour}:00` : '- Busiest: no recorded burn this week',
			...tips.map((t) => `- Tip: ${t.text}`),
			'',
			'Generated locally by Claude Counter. Percentages are official; attribution is modelled from local history.'
		];
		return {
			weekKey: weekKey(nowMs), totalPoints: byModel.total, byModel, byDay,
			busiest, comparison, markdown: lines.join('\n') + '\n'
		};
	}

	// ---------- 12. Streaming double-count guard ----------
	/**
	 * A measured-usage event is final only when it is not a streaming
	 * header: explicit stop_reason === null means still streaming.
	 * Events with no stop_reason field at all are accepted (final
	 * conversation payloads often omit it).
	 */
	function isFinalMeasuredUsage(obj) {
		if (!obj || typeof obj !== 'object') return false;
		if ('stop_reason' in obj && obj.stop_reason === null) return false;
		if (obj.type === 'message_start') return false;
		if (obj.message && 'stop_reason' in obj.message && obj.message.stop_reason === null) return false;
		return true;
	}
	function measuredInputTokensFinal(obj) {
		if (!isFinalMeasuredUsage(obj)) return null;
		if (!base.measuredInputTokens) return null;
		return base.measuredInputTokens(obj) ?? base.measuredInputTokens(obj.message || {});
	}
	/** Keep only the final measured usage per message id. */
	function dedupeMeasuredUsage(events) {
		const byId = new Map();
		const anonymous = [];
		for (const e of Array.isArray(events) ? events : []) {
			if (!isFinalMeasuredUsage(e)) continue;
			const id = e.id || e.message?.id || e.uuid || null;
			const tokens = measuredInputTokensFinal(e);
			if (tokens === null) continue;
			if (id) byId.set(id, { id, inputTokens: tokens });
			else anonymous.push({ id: null, inputTokens: tokens });
		}
		return [...byId.values(), ...anonymous];
	}

	// ---------- 10. Snapshot export for MCP / statusline companions ----------
	function snapshotExport({ usage = null, history = [], context = null, settings = {}, updatedAt = Date.now() } = {}) {
		const binding = base.bindingUsage ? base.bindingUsage(usage) : null;
		return {
			exported_by: 'Claude Counter',
			exported_at: new Date(updatedAt).toISOString(),
			usage, binding,
			history: base.normalizeHistory ? base.normalizeHistory(history) : history,
			context: context ? {
				planningTokens: context.planningTokens ?? null,
				model: context.model ?? null,
				contextLimit: context.contextLimit ?? null
			} : null,
			settings: base.normalizeSettings ? base.normalizeSettings(settings) : settings
		};
	}
	function statuslineText(snapshot) {
		const usage = snapshot?.usage || snapshot || null;
		const parts = [];
		// A window that reset after the export no longer has this %.
		const show = (label, pct, resetsAt) => (Date.parse(resetsAt || '') <= Date.now()
			? `${label} reset` : `${label} ${Math.round(clamp100(pct))}%`);
		const fmt = (label, w) => {
			const pct = num(w?.utilization);
			return pct === null ? null : show(label, pct, w.resets_at);
		};
		const session = fmt('session', usage?.five_hour);
		const weekly = fmt('weekly', usage?.seven_day);
		if (session) parts.push(session);
		if (weekly) parts.push(weekly);
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (!b || typeof b.pct !== 'number') continue;
			parts.push(show(String(b.label || b.key || 'Limit').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 60), b.pct, b.resets_at));
		}
		if (num(usage?.credits?.pct) !== null) parts.push(`credits ${Math.round(clamp100(usage.credits.pct))}%`);
		const exportedMs = Date.parse(snapshot?.exported_at || '');
		const age = Number.isFinite(exportedMs) && Date.now() - exportedMs > 3600000
			? ` (export ${Math.round((Date.now() - exportedMs) / 3600000)}h old)` : '';
		return parts.length ? `Claude ${parts.join(' · ')}${age}` : 'Claude usage unknown';
	}

	Object.assign(base, {
		PROVENANCE, provenanceTag, provenanceRows,
		parseLimitsArray, headlineUsage, isNoFiveHourPlan,
		EFFORT_WEIGHTS, effortWeight, peakHourInfo,
		weighImage, weighAttachment, weighAttachments, pdfPageCountFromText,
		normalizeObservations, observationsFromHistory, learnedLimitSizes,
		forecastAccuracy, recordForecastObservation, observationsForOrg, dailyBudget, replyCostStats,
		preSendForecast, burnRateSplit,
		profileLabel, upsertProfile, mergeProfiles, listProfiles, parseSpendBuckets, displayPct,
		attributionBreakdown, periodComparison,
		weekKey, shouldSendWeeklyDigest, weeklyDigest,
		isFinalMeasuredUsage, measuredInputTokensFinal, dedupeMeasuredUsage,
		snapshotExport, statuslineText
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
