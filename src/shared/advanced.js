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
	base.core.assertDeps('advanced.js', ['normalizeSettings', 'liveUsage', 'pricingFor', 'medianOf', 'pastTime', 'parseUsageBuckets']);
	const { num, clamp100, quantile, ID_MAX_CHARS } = base.core;
	const median = base.medianOf;

	// ---------- 1. Modern limits[] array + no-5h plans ----------
	const MODEL_RE = /(opus|sonnet|haiku|fable|design)/;
	const SESSION_RE = /five|5h|session/;
	function limitKind(entry) {
		const raw = String(entry?.type ?? entry?.kind ?? entry?.name ?? entry?.id ?? entry?.key ?? '').slice(0, 128).toLowerCase();
		const model = String(entry?.model ?? entry?.model_family ?? '').slice(0, 64).toLowerCase();
		// Model check first: five_hour_opus is a model bucket, not the
		// session window.
		const modelBucket = (name) => {
			const session = SESSION_RE.test(raw) || limitWindowHours(entry, 168) <= 6;
			return {
				slot: 'bucket', key: `${session ? 'five_hour' : 'seven_day'}_${name}`,
				label: name.charAt(0).toUpperCase() + name.slice(1), session
			};
		};
		const earlyModel = model || (raw.match(MODEL_RE) || [])[1] || '';
		if (earlyModel && (MODEL_RE.test(model) || !/^(five_hour|seven_day|weekly|session|5h|7d)$/.test(raw))) {
			return modelBucket(earlyModel);
		}
		if (SESSION_RE.test(raw)) return { slot: 'five_hour', key: 'five_hour', label: 'session' };
		if (/seven|7d|weekly/.test(raw) && !model) {
			return { slot: 'seven_day', key: 'seven_day', label: 'weekly' };
		}
		if (model) return modelBucket(model);
		if (/routine/.test(raw)) return { slot: 'routines', key: 'routines', label: 'Routines' };
		if (/credit|overage|extra/.test(raw)) return { slot: 'credits', key: 'credits', label: 'Credits' };
		const label = raw.replace(/[_-]+/g, ' ').trim().slice(0, 60);
		return { slot: 'bucket', key: (raw || 'limit').slice(0, 80), label: label || 'Limit' };
	}
	function limitWindowHours(entry, fallback) {
		const direct = num(entry?.window_hours) ?? num(entry?.windowHours);
		if (direct > 0) return Math.min(direct, 24 * 31);
		const seconds = num(entry?.window_seconds) ?? num(entry?.duration_seconds);
		if (seconds > 0) return Math.min(seconds / 3600, 24 * 31);
		const text = String(entry?.window ?? entry?.duration ?? entry?.period ?? '').toLowerCase();
		const m = text.match(/(\d+(?:\.\d+)?)\s*(h|hour|d|day)/);
		if (m) return Math.min(parseFloat(m[1]) * (m[2].startsWith('d') ? 24 : 1), 24 * 31);
		return fallback;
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
			const { slot, key, label, session } = limitKind(entry);
			const resetMs = base.parseResetMs ? base.parseResetMs(entry.resets_at ?? entry.reset_at ?? entry.resetsAt ?? entry.reset) : null;
			const normalized = {
				key, label, pct: Math.round(clamp100(pct) * 10000) / 10000,
				utilization: Math.round(clamp100(pct) * 10000) / 10000,
				resets_at: resetMs ? new Date(resetMs).toISOString() : null,
				window_hours: limitWindowHours(entry, slot === 'five_hour' || session ? 5 : 168),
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
	function isNoFiveHourPlan(usage) {
		return !!(usage && !usage.five_hour && (usage.seven_day || (usage.buckets || []).length));
	}

	// ---------- 7. Peak-hour / effort weighting (heuristic, adjustable) ----------
	const EFFORT_OUTPUT_TOKENS = Object.freeze({ low: 400, medium: 1000, high: 2500, max: 5000, auto: 1000 });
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
	// Not application/vnd.ms-excel: Windows gives that type to plain .csv.
	const OPAQUE_NAME_RE = /\.(docx?|xls[xmb]?|pptx?|od[tsp]|epub|zip|t?gz|7z|rar|mp[34]|m4a|wav|mov|webm)$/;
	const OPAQUE_MIME_RE = /^(audio|video)\/|openxmlformats|opendocument|epub|zip/;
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
		// Compressed or media: the file size says nothing about its text.
		if (OPAQUE_NAME_RE.test(name) || OPAQUE_MIME_RE.test(mime)) {
			return { kind: 'unknown', tokens: 0, low: 0, high: 0, name: att.name || att.file_name || null, label: 'attachment size unknown' };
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

	// ---------- 4. Learned limit size + forecast error ----------
	/**
	 * Observations: {t, window:'session'|'weekly', weightedTokens,
	 * predictedPct, actualPct}. Implied limit = weightedTokens /
	 * (actualPct/100). actualPct 0 is a real observation: a send too
	 * small to move a whole-percent reading. Confidence grows with
	 * sample count. Also accepts history jumps that carry weightedTokens.
	 */
	function normalizeObservations(raw) {
		if (!Array.isArray(raw)) return [];
		return raw.filter((o) => o && num(o.t) > 0 && num(o.weightedTokens) > 0 && num(o.actualPct) >= 0)
			.map((o) => ({
				t: o.t, window: o.window === 'weekly' ? 'weekly' : 'session',
				weightedTokens: o.weightedTokens,
				predictedPct: num(o.predictedPct), actualPct: o.actualPct,
				model: typeof o.model === 'string' ? o.model.slice(0, 80) : null,
				conversationId: typeof o.conversationId === 'string' ? o.conversationId.slice(0, ID_MAX_CHARS) : null,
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
		// Older history is thinned to hourly: a jump there is several sends.
		const since = pts.length ? pts[pts.length - 1].t - 7 * 86400000 : 0;
		const out = [];
		for (let i = 1; i < pts.length; i++) {
			const weighted = num(pts[i].weightedTokens);
			// Over a long gap the jump is not this one message's cost.
			// Nor is one that ends at 100%, where the reading stops.
			if (!(weighted > 0) || pts[i].t < since || pts[i].t - pts[i - 1].t >= 6 * 3600000) continue;
			const dSession = num(pts[i].session) !== null && num(pts[i - 1].session) !== null ? pts[i].session - pts[i - 1].session : null;
			const dWeekly = num(pts[i].weekly) !== null && num(pts[i - 1].weekly) !== null ? pts[i].weekly - pts[i - 1].weekly : null;
			if (dSession !== null && dSession >= 0 && dSession < 50 && pts[i].session < 100) out.push({ t: pts[i].t, window: 'session', weightedTokens: weighted, actualPct: dSession, model: pts[i].model || null });
			if (dWeekly !== null && dWeekly >= 0 && dWeekly < 50 && pts[i].weekly < 100) out.push({ t: pts[i].t, window: 'weekly', weightedTokens: weighted, actualPct: dWeekly, model: pts[i].model || null });
		}
		return out;
	}
	const MIN_LEARNED_SAMPLES = 3;
	/** Whole-percent readings: a single rise is then mostly rounding. */
	function isCoarse(list) {
		return list.length > 0 && list.every((o) => Math.abs(o.actualPct - Math.round(o.actualPct)) < 1e-6);
	}
	const sumOf = (list, key) => list.reduce((acc, o) => acc + o[key], 0);
	function learnedLimitSizes(observations, history = [], model = null) {
		// Same send is recorded in both the forecast log and history
		// (weightedTokens stamp) at the same moment, but their rises can
		// differ, so the rise is not part of the key.
		const known = base.modelFamily?.(model);
		const family = known === 'default' ? null : known;
		// The log keeps rises, not levels: history, stamped at the same
		// moment, tells which of them were cut short at 100%.
		const seen = new Set(), capped = new Set();
		for (const p of base.normalizeHistory(history)) {
			if (p.session >= 100) capped.add(`${p.t}|session`);
			if (p.weekly >= 100) capped.add(`${p.t}|weekly`);
		}
		const all = [...normalizeObservations(observations), ...observationsFromHistory(history)]
			.filter((o) => { const k = `${o.t}|${o.window}|${o.model || ''}|${Math.round(o.weightedTokens)}`;
				if (seen.has(k) || capped.has(`${o.t}|${o.window}`)) return false; seen.add(k); return true; });
		const forWindow = (window) => {
			// Only sends that moved the reading imply a size, and only
			// they count as samples.
			const sizes = (list) => list.filter((o) => o.actualPct > 0.01)
				.map((o) => o.weightedTokens / (o.actualPct / 100)).filter((v) => v > 1000 && v < 1e9);
			const inWindow = all.filter((o) => o.window === window);
			// A token does not cost every model the same share, so use this
			// model's own sends once there are enough; else all, at low trust.
			const ownSends = family ? inWindow.filter((o) => !o.model || base.modelFamily(o.model) === family) : null;
			const own = ownSends && sizes(ownSends);
			const pooled = sizes(inWindow);
			const mixed = !!own && own.length < MIN_LEARNED_SAMPLES && own.length < pooled.length;
			const implied = own && !mixed ? own : pooled;
			if (!implied.length) return null;
			// Exact readings: the median shrugs off a rise that another
			// device added to. Whole percents: total tokens over total
			// rise, counting the sends that moved nothing, or the limit
			// would look far smaller than it is.
			const med = median(implied), used = own && !mixed ? ownSends : inWindow;
			const limit = isCoarse(used) ? sumOf(used, 'weightedTokens') / (sumOf(used, 'actualPct') / 100) : med;
			const spread = implied.length >= 3 ? (quantile(implied, 0.75) - quantile(implied, 0.25)) / med : null;
			return {
				limitTokens: Math.round(limit), samples: implied.length,
				// Many samples that disagree are not a confident estimate.
				confidence: mixed || implied.length < 8 || spread > 1 ? 'low' : implied.length < 30 || spread > 0.5 ? 'medium' : 'high',
				spread
			};
		};
		return { session: forWindow('session'), weekly: forWindow('weekly') };
	}
	const PRIOR_UNCERTAINTY = 1.68; // assumed 80% error factor before any history
	const PRIOR_WEIGHT = 5; // ...worth this many observations
	/**
	 * Past forecast error as a multiplicative factor (2 = off by 2x
	 * either way). uncertaintyFactor is the 80th percentile of those
	 * errors, at the split-conformal rank ceil(0.8(n+1)), blended in log
	 * space with a wide prior that fades as history grows. It is never
	 * below the median error and is not capped at the prior: bad
	 * forecasts must widen the band. biasFactor > 1 means actual cost
	 * ran above forecast. It is shown, not multiplied in: the learned
	 * limit size is refitted from the same sends, so applying it again
	 * would correct twice. Pass a window to score only its forecasts.
	 * A send that moved nothing has no error factor and is not scored,
	 * but with whole-percent readings the bias is total over total, zeros
	 * included; per-send ratios of rounded rises would invent one.
	 */
	function forecastAccuracy(observations, window = null) {
		const all = normalizeObservations(observations)
			.filter((o) => num(o.predictedPct) > 0.01 && (!window || o.window === window));
		const obs = all.filter((o) => o.actualPct > 0.01);
		const n = obs.length;
		if (!n) return { samples: 0, medianErrorFactor: null, biasFactor: null, uncertaintyFactor: PRIOR_UNCERTAINTY, label: 'no forecast history yet (estimated)' };
		const logs = obs.map((o) => Math.log(o.actualPct / o.predictedPct));
		const errors = logs.map(Math.abs).sort((a, b) => a - b);
		const medLog = median(errors);
		const q80 = errors[Math.min(n, Math.ceil(0.8 * (n + 1))) - 1];
		const blended = (n * q80 + PRIOR_WEIGHT * Math.log(PRIOR_UNCERTAINTY)) / (n + PRIOR_WEIGHT);
		const med = Math.exp(medLog);
		return {
			samples: n, medianErrorFactor: med,
			biasFactor: isCoarse(all) ? sumOf(all, 'actualPct') / sumOf(all, 'predictedPct') : Math.exp(median(logs)),
			uncertaintyFactor: Math.max(1.08, Math.exp(Math.max(medLog, blended))),
			label: `forecasts off by ~${med.toFixed(2)}× median over ${n} readings (local history)`
		};
	}
	function recordForecastObservation(raw, observation) {
		const list = normalizeObservations(raw);
		if (!observation || !(num(observation.weightedTokens) > 0) || !(num(observation.actualPct) >= 0)) return list;
		return [...list, {
			t: num(observation.t) || Date.now(),
			window: observation.window === 'weekly' ? 'weekly' : 'session',
			weightedTokens: observation.weightedTokens,
			predictedPct: num(observation.predictedPct),
			actualPct: observation.actualPct,
			model: typeof observation.model === 'string' ? observation.model.slice(0, 80) : null,
			conversationId: typeof observation.conversationId === 'string' ? observation.conversationId.slice(0, ID_MAX_CHARS) : null,
			...(typeof observation.accountId === 'string' ? { accountId: observation.accountId.slice(0, 128) } : {})
		}].slice(-200);
	}

	// ---------- 2. Pre-send forecast: will this message fit? ----------
	/**
	 * Cost against the open chat's own model cap, when that cap is
	 * tighter than the main window of the same length. Its size is not
	 * reported, so the main window's estimate is scaled by how much
	 * further along the cap is: every token the cap counted, the main
	 * window counted too. Null when the model or main estimate is unknown.
	 */
	function modelCapForecast(usage, model, mains) {
		const family = base.modelFamily ? base.modelFamily(model) : 'default';
		if (family === 'default') return null;
		let best = null;
		for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
			if (num(b?.pct) === null || !`${b.key} ${b.label}`.toLowerCase().includes(family)) continue;
			const window = num(b.window_hours) > 0 && b.window_hours <= 6 ? 'session' : 'weekly';
			const main = mains[window];
			if (!main || main.currentPct === null || !(b.pct > main.currentPct) || (best && b.pct <= best.currentPct)) continue;
			// Whole percents hide up to half a point on each side, which
			// matters most when both are small: widen the band by that.
			const slack = [b.pct, main.currentPct].every(Number.isInteger) ? 0.5 : 0;
			const ratioOf = (cap, spent) => Math.min(10, cap / Math.max(1, spent));
			const pct = main.pct * ratioOf(b.pct, main.currentPct);
			const low = main.low * ratioOf(b.pct - slack, main.currentPct + slack);
			const high = main.high * Math.min(10, (b.pct + slack) / Math.max(0.5, main.currentPct - slack));
			best = {
				window, label: String(b.label || family).slice(0, 40), pct, low, high,
				basis: `scaled from the ${window} estimate`, currentPct: b.pct,
				afterPct: b.pct + pct, afterHighPct: b.pct + high,
				fits: b.pct + pct < 100, fitsHigh: b.pct + high < 100
			};
		}
		return best;
	}
	/**
	 * Weight of one send, in input tokens at the model's standard rate:
	 * context at its cache-read rate when warm, its cache-write rate when
	 * cold, reply at its output rate. A long-prompt tier raises them all.
	 */
	function sendWeight({ fresh, context, output, warm, model }) {
		const unit = base.pricingFor(model).input;
		const p = base.pricingFor(model, fresh + context);
		return (fresh * p.input + context * (warm ? p.cacheRead : p.cacheWrite) + output * p.output) / unit;
	}
	const TYPICAL_DRAFT_TOKENS = 500;
	/**
	 * Weighted-token model (estimated): draft, attachments, context and
	 * expected reply (its length set by effort) by sendWeight; that quota
	 * follows API price ratios is an assumption. Peak multiplier on
	 * top. Converted to % via learned limit sizes when available;
	 * otherwise via median observed jump scaling. Nominal 80% range
	 * from that window's own past forecast errors, widened when the size
	 * of an attachment is itself a guess. A window past its reset has no
	 * current reading, so nothing is said about fitting in it. Null with
	 * an attachment of unknown size: any figure would leave it out.
	 */
	function preSendForecast({
		draftTokens = 0, draftChars = null, attachmentTokens = 0, attachments = null,
		contextTokens = 0, cacheWarm = false, model = null, effort = 'auto',
		usage = null, history = [], observations = [], settings = {},
		nowMs = Date.now(), expectedOutputTokens = null
	} = {}) {
		const draft = num(draftTokens) > 0 ? draftTokens
			: num(draftChars) > 0 ? Math.round(draftChars / 3.5) : 0;
		const weighed = attachments ? weighAttachments(attachments, model) : null;
		if (weighed?.items.some((i) => i.kind === 'unknown')) return null;
		const attach = weighed ? weighed.tokens : (num(attachmentTokens) || 0);
		if (draft <= 0 && attach <= 0) return null;
		const effortKey = String(effort || 'auto').toLowerCase();
		const output = num(expectedOutputTokens) > 0 ? expectedOutputTokens
			: (EFFORT_OUTPUT_TOKENS[effortKey] ?? 1000);
		const context = Math.max(0, num(contextTokens) || 0);
		const live = base.liveUsage(usage, nowMs);
		const peak = peakHourInfo(nowMs, settings, usage);
		const weigh = (attached) => sendWeight({ fresh: draft + attached, context, output, warm: cacheWarm, model }) * peak.multiplier;
		const weightedTokens = Math.round(weigh(attach));
		// How far the attachment guess alone can move the weight, in logs.
		const sizeDown = weighed ? Math.log(weigh(attach) / weigh(weighed.low)) : 0;
		const sizeUp = weighed ? Math.log(weigh(weighed.high) / weigh(attach)) : 0;
		const learned = learnedLimitSizes(observations, history, model);
		const accuracy = forecastAccuracy(observations);
		const coldStart = base.sessionJumps(history, model);
		const pctFor = (window, usageWindow) => {
			const current = num(usageWindow?.utilization);
			let pct = null, basis = null;
			if (learned[window]?.samples >= MIN_LEARNED_SAMPLES) {
				pct = (weightedTokens / learned[window].limitTokens) * 100;
				basis = `learned limit ~${learned[window].limitTokens.toLocaleString()} weighted tokens (${learned[window].samples} samples)`;
			} else if (window === 'session' && coldStart.length >= MIN_LEARNED_SAMPLES) {
				// Too few stamped sends to learn from: scale your typical
				// message by this one's weight against theirs, so a large
				// chat or a cold cache costs more here as well.
				const typical = median(coldStart.map((j) => sendWeight({ fresh: TYPICAL_DRAFT_TOKENS,
					context: j.contextTokens ?? context, output, warm: j.cacheWarm !== false, model })));
				pct = median(coldStart.map((j) => j.jump)) * Math.max(0.2, Math.min(10, weightedTokens / typical));
				basis = 'scaled from your typical message jump (local history)';
			}
			if (pct === null) return null;
			// Session and weekly errors differ; never pool their bands.
			// Size and model errors are independent: add them in quadrature.
			const spread = Math.log(forecastAccuracy(observations, window).uncertaintyFactor);
			const low = pct / Math.exp(Math.hypot(spread, sizeDown)), high = pct * Math.exp(Math.hypot(spread, sizeUp));
			return {
				window, pct, low, high, basis,
				currentPct: current,
				afterPct: current === null ? null : current + pct,
				afterHighPct: current === null ? null : current + high,
				fits: current === null ? null : current + pct < 100,
				fitsHigh: current === null ? null : current + high < 100
			};
		};
		const session = live?.five_hour ? pctFor('session', live.five_hour) : null;
		const weekly = live?.seven_day ? pctFor('weekly', live.seven_day) : null;
		const bucket = modelCapForecast(live, model, { session, weekly });
		const windows = [session, weekly, bucket].filter(Boolean);
		const nameOf = (w) => (w.label ? `${w.label} ${w.window}` : w.window);
		const firstToRunOut = windows.length
			? nameOf([...windows].sort((a, b) => (b.afterPct ?? b.pct) - (a.afterPct ?? a.pct))[0]) : null;
		const fmt = (w) => w ? `${nameOf(w)} +${w.pct.toFixed(1)}% (${w.low.toFixed(1)}–${w.high.toFixed(1)}%)` : null;
		return {
			draftTokens: draft, attachmentTokens: attach, contextTokens: context,
			cacheWarm: !!cacheWarm, effort: effortKey, expectedOutputTokens: output,
			peak, weightedTokens, session, weekly, bucket, firstToRunOut,
			learned, accuracy, provenance: 'estimated',
			label: windows.length
				? `this message ≈ ${windows.map(fmt).join(' · ')}${firstToRunOut && windows.length > 1 ? ` · ${firstToRunOut} runs out first` : ''} (estimated)`
				: `this message ≈ ${weightedTokens.toLocaleString()} weighted tokens (estimated; send a few messages to learn your limit size)`
		};
	}

	// ---------- 8. Multi-account profiles + Enterprise/API defensive ----------
	/** Every profile write carries all accounts in one message (2 MB cap),
	 * so only the latest two keep the whole live history (200 KB at most).
	 * Switching to another account and back loses no points. */
	const MAX_PROFILES = 10, FULL_HISTORY_PROFILES = 2, OLDER_PROFILE_POINTS = 600;
	function capProfiles(profiles) {
		return Object.fromEntries(Object.entries(profiles)
			.filter(([, p]) => p && typeof p === 'object')
			.sort((a, b) => rankTime(b[1]) - rankTime(a[1]))
			.slice(0, MAX_PROFILES)
			.map(([id, p], i) => [id, i >= FULL_HISTORY_PROFILES && p.history?.length > OLDER_PROFILE_POINTS
				? { ...p, history: p.history.slice(-OLDER_PROFILE_POINTS) } : p]));
	}
	function upsertProfile(rawProfiles, accountId, patch = {}, nowMs = Date.now()) {
		const profiles = (rawProfiles && typeof rawProfiles === 'object' && !Array.isArray(rawProfiles)) ? { ...rawProfiles } : {};
		if (!accountId || accountId === '__proto__' || accountId === 'constructor') return profiles;
		const prev = profiles[accountId] || {};
		profiles[accountId] = {
			...prev, ...patch, accountId,
			updatedAt: nowMs
		};
		return capProfiles(profiles);
	}
	/** For choosing which profiles to keep: a future-dated one counts as
	 * current, so a clock set back cannot evict (or favour) it. */
	function rankTime(profile) { return Math.min(num(profile?.updatedAt) ?? 0, Date.now()); }
	/** Merge two profile maps (multi-tab): per account, newer updatedAt
	 * wins for usage/context (a future one never does), histories
	 * union-merge so neither tab's points are lost. Dangerous keys dropped. */
	function mergeProfiles(a, b) {
		const clean = (raw) => {
			const out = {};
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
			for (const [k, v] of Object.entries(raw)) {
				if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
				if (v && typeof v === 'object') out[k] = { ...v, history: Array.isArray(v.history) ? v.history : [] };
			}
			return out;
		};
		const left = clean(a), right = clean(b);
		const out = { ...left };
		for (const [k, v] of Object.entries(right)) {
			const prev = out[k];
			if (!prev) { out[k] = v; continue; }
			const newer = base.pastTime(v.updatedAt) >= base.pastTime(prev.updatedAt) ? v : prev;
			const older = newer === v ? prev : v;
			out[k] = {
				...older, ...newer, accountId: k,
				history: base.mergeHistory ? base.mergeHistory(older.history, newer.history) : newer.history,
				updatedAt: newer.updatedAt || 0
			};
		}
		return capProfiles(out);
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

	Object.assign(base, {
		parseLimitsArray, isNoFiveHourPlan,
		peakHourInfo,
		weighImage, weighAttachment, weighAttachments,
		normalizeObservations, observationsFromHistory, learnedLimitSizes,
		forecastAccuracy, recordForecastObservation, observationsForOrg,
		preSendForecast,
		upsertProfile, mergeProfiles, parseSpendBuckets,
		isFinalMeasuredUsage, measuredInputTokensFinal,
	});
	CC.shared = base;
	if (typeof module !== 'undefined' && module.exports) module.exports = base;
})();
