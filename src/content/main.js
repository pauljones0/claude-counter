/**
 * @file main.js — Entry point and orchestrator for Claude Counter.
 *
 * Wires together the bridge, token counter, and UI modules. Responsibilities:
 *
 *   - Detects the current conversation ID and org ID from the URL/cookies
 *   - Listens for URL changes (SPA navigation) to re-attach UI and fetch data
 *   - Processes SSE message_limit events for real-time usage bar updates
 *   - Fetches conversation trees and computes token metrics
 *   - Handles usage window rollovers (auto-refreshes when a 5h/7d window resets)
 *   - Watches for branch navigation (Previous/Next buttons) to re-count tokens
 *   - Runs a 1-second tick loop for countdown timers and time-position markers
 */
(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	if (CC.__started) return;
	CC.__started = true;

	function getConversationId() {
		const match = window.location.pathname.match(/\/chat\/([^/?]+)/);
		return match ? match[1] : null;
	}

	function getOrgIdFromCookie() {
		try {
			return document.cookie
				.split('; ')
				.find((row) => row.startsWith('lastActiveOrg='))
				?.split('=')[1] || null;
		} catch {
			return null;
		}
	}

	/** Wait for an element via the one shared throttled observer. */
	function waitForElement(selector, timeoutMs) {
		return CC.domWatch ? CC.domWatch.waitForAny([selector], timeoutMs)
			: Promise.resolve(document.querySelector(selector));
	}
	CC.waitForElement = waitForElement;

	/** Wait for the first of several selectors (layout-change resilience). */
	function waitForAnyElement(selectors, timeoutMs) {
		return CC.domWatch ? CC.domWatch.waitForAny(selectors, timeoutMs)
			: Promise.resolve(CC.queryFirst ? CC.queryFirst(selectors) : null);
	}
	CC.waitForAnyElement = waitForAnyElement;

	function observeUrlChanges(callback) {
		let lastPath = window.location.pathname;

		const fireIfChanged = () => {
			const current = window.location.pathname;
			if (current !== lastPath) {
				lastPath = current;
				callback();
			}
		};

		// Listen for custom event from bridge (history methods wrapped early)
		window.addEventListener('cc:urlchange', fireIfChanged);
		// Also popstate for back/forward buttons
		window.addEventListener('popstate', fireIfChanged);

		return () => {
			window.removeEventListener('cc:urlchange', fireIfChanged);
			window.removeEventListener('popstate', fireIfChanged);
		};
	}

	// Parsing lives in shared/usage.js (tested): endpoint percentages are
	// 0-100, SSE fractions are 0-1, reset times may be ISO/seconds/ms,
	// and free-plan null windows classify as 'no-limits', not zeros.
	const parseUsageFromUsageEndpoint = (raw) => CC.shared?.parseUsageEndpoint(raw) ?? null;
	const parseUsageFromMessageLimit = (raw) => CC.shared?.parseMessageLimit(raw) ?? null;

	let currentConversationId = null;
	let currentOrgId = null;

	let usageState = null; // last snapshot
	let historyState = [];
	let lastConversationData = null; // memory only, for Markdown export
	let usageResetMs = { five_hour: null, seven_day: null }; // cached parsed timestamps
	let lastUsageSseMs = 0;
	let usageFetchInFlight = false;
	let usageFailures = 0;
	let lastUsageFetchMs = 0;
	let lastContextMeta = {};
	let lastUsageUpdateMs = 0;
	let profilesState = {};
	let observationsState = [];
	let contextState = null;
	let lastDraftForecast = null;
	let lastDraftLabel = '';
	let pendingForecast = null;
	let nextUsageRetryMs = 0;
	let queueArmed = null;
	let lastDraftHash = '';
	const rolloverHandledForResetMs = { five_hour: null, seven_day: null };

	const ui = new CC.ui.CounterUI({
		onUsageRefresh: async () => {
			await refreshUsage();
		}
	});
	ui.initialize();

	// Settings + snapshot sharing with popup/background via storage.local.
	// Guarded: userscript builds have no extension APIs and skip this.
	const ext = globalThis.browser || globalThis.chrome;
	let currentSettings = CC.shared ? CC.shared.normalizeSettings(null) : null;
	if (ext?.storage?.local && CC.shared) {
		ext.storage.local.get(['ccSettings', 'ccSnapshot', 'ccHistory', 'ccProfiles', 'ccForecastLog', 'ccContext', 'ccQueueReminder']).then((stored) => {
			currentSettings = CC.shared.normalizeSettings(stored.ccSettings);
			ui.applySettings(currentSettings);
			// Show last known usage immediately, marked stale if old,
			// instead of blank bars until the first fetch lands.
			historyState = CC.shared.normalizeHistory(stored.ccHistory);
			profilesState = stored.ccProfiles || {};
			observationsState = CC.shared.normalizeObservations ? CC.shared.normalizeObservations(stored.ccForecastLog) : [];
			contextState = stored.ccContext || null;
			queueArmed = stored.ccQueueReminder || null;
			if (stored.ccSnapshot?.usage && !usageState) {
				usageState = stored.ccSnapshot.usage;
				lastUsageUpdateMs = stored.ccSnapshot.updatedAt || 0;
				ui.setUsage(usageState, lastUsageUpdateMs);
			}
		}).catch(() => {});
		ext.storage.onChanged.addListener((changes, area) => {
			if (area === 'local' && changes.ccSettings) {
				currentSettings = CC.shared.normalizeSettings(changes.ccSettings.newValue);
				ui.applySettings(currentSettings);
			}
		});
		ui.onSponsoredDismiss = () => {
			currentSettings = { ...currentSettings, sponsoredDismissed: true };
			ui.applySettings(currentSettings);
			ext.storage.local.set({ ccSettings: currentSettings }).catch(() => {});
		};
	}

	// Bridge must be ready before we can make requests
	const bridgeReady = CC.injectBridgeOnce();

	function applyUsageUpdate(normalized, source, rawForClassify) {
		if (!normalized) {
			// Free plan / no limits: record the state so the popup can
			// explain instead of showing zeros or a stale snapshot.
			if (CC.shared?.classifyUsage(rawForClassify, null) === 'no-limits' && ext?.storage?.local) {
				const snap = CC.shared.makeSnapshot
					? CC.shared.makeSnapshot({ usage: null, state: 'no-limits', source, orgId: currentOrgId })
					: { usage: null, state: 'no-limits', updatedAt: Date.now(), fetchedAt: Date.now(), source, orgId: currentOrgId };
				ext.storage.local.set({ ccSnapshot: snap }).catch(() => {});
			}
			// Failed/empty refresh: keep the last good reading, mark stale.
			if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
			return;
		}
		const now = Date.now();
		// Forecast-error feedback: compare the pre-send prediction made
		// at generation start with the actual usage jump.
		if (pendingForecast && now - pendingForecast.t < 10 * 60 * 1000 && CC.shared?.recordForecastObservation) {
			const f = pendingForecast.forecast;
			const actualSession = normalized.five_hour && pendingForecast.prevSession !== null
				? normalized.five_hour.utilization - pendingForecast.prevSession : null;
			const actualWeekly = normalized.seven_day && pendingForecast.prevWeekly !== null
				? normalized.seven_day.utilization - pendingForecast.prevWeekly : null;
			if (actualSession > 0.01 && actualSession < 50) {
				observationsState = CC.shared.recordForecastObservation(observationsState, {
					t: now, window: 'session', weightedTokens: f.weightedTokens,
					predictedPct: f.session?.pct ?? null, actualPct: actualSession, model: lastContextMeta.model
				});
			}
			if (actualWeekly > 0.01 && actualWeekly < 50) {
				observationsState = CC.shared.recordForecastObservation(observationsState, {
					t: now, window: 'weekly', weightedTokens: f.weightedTokens,
					predictedPct: f.weekly?.pct ?? null, actualPct: actualWeekly, model: lastContextMeta.model
				});
			}
			pendingForecast = null;
			if (ext?.storage?.local) ext.storage.local.set({ ccForecastLog: observationsState }).catch(() => {});
		}
		// Free/no-5h plans: stored reading is a floor until reset —
		// a dropping partial payload must not erase usage.
		if (CC.shared?.applyUsageFloor && usageState) {
			const freeish = !normalized.five_hour || /free/i.test(normalized.plan || '');
			normalized = CC.shared.applyUsageFloor(usageState, normalized, { apply: freeish, nowMs: now });
		}
		const previousUsage = usageState;
		usageState = normalized;
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		// Cache parsed timestamps to avoid Date.parse() every tick
		usageResetMs.five_hour = normalized.five_hour?.resets_at ? Date.parse(normalized.five_hour.resets_at) : null;
		usageResetMs.seven_day = normalized.seven_day?.resets_at ? Date.parse(normalized.seven_day.resets_at) : null;
		ui.setUsage(normalized, now);
		if (ext?.storage?.local) {
			const snap = CC.shared?.makeSnapshot
				? CC.shared.makeSnapshot({ usage: normalized, state: 'ok', source, orgId: currentOrgId, nowMs: now })
				: { usage: normalized, state: 'ok', updatedAt: now, fetchedAt: now, source, orgId: currentOrgId };
			snap.previousUsage = previousUsage || null;
			const write = { ccSnapshot: snap };
			if (!currentSettings || currentSettings.recordHistory !== false) {
				const meta = {
					...lastContextMeta,
					accountId: currentOrgId || undefined,
					conversationId: currentConversationId || undefined,
					weightedTokens: lastDraftForecast?.weightedTokens || undefined,
					effort: currentSettings?.effortLevel
				};
				const nextHistory = CC.shared.appendHistory(historyState, normalized, now, meta);
				if (nextHistory !== historyState && nextHistory.length !== historyState.length) {
					historyState = nextHistory;
					write.ccHistory = historyState;
				} else if (nextHistory.length && nextHistory[nextHistory.length - 1]?.t === now) {
					historyState = nextHistory;
					write.ccHistory = historyState;
				}
			}
			// Keep a per-account profile so switching orgs shows each
			// account's own numbers side by side in the popup.
			if (currentOrgId && CC.shared?.upsertProfile &&
				(!currentSettings || currentSettings.keepAccountProfiles !== false)) {
				profilesState = CC.shared.upsertProfile(profilesState, currentOrgId, {
					usage: normalized, history: historyState, context: contextState
				}, now);
				write.ccProfiles = profilesState;
			}
			ext.storage.local.set(write).catch(() => {});
		}
		checkQueueReminder();
	}

	/** Local-only queue-at-reset reminder: notify once, never auto-send. */
	function checkQueueReminder() {
		if (!CC.shared?.queueReminderState || !currentSettings?.queueReminder) return;
		const result = CC.shared.queueReminderState(usageState, currentSettings, queueArmed);
		const changed = JSON.stringify(result.armed) !== JSON.stringify(queueArmed);
		queueArmed = result.armed;
		if (changed && ext?.storage?.local) {
			ext.storage.local.set({ ccQueueReminder: queueArmed }).catch(() => {});
		}
		if (result.shouldNotify && ext?.runtime?.sendMessage) {
			ext.runtime.sendMessage({ type: 'cc:queue-reset' }).catch(() => {});
		}
	}

	function updateOrgIdIfNeeded(newOrgId) {
		if (newOrgId && typeof newOrgId === 'string' && newOrgId !== currentOrgId) {
			// Account/org switch: never show the previous account's numbers
			// as current. With profiles on, each account keeps its own
			// snapshot/history; otherwise everything cached is cleared.
			if (CC.shared?.shouldClearOnAccountChange(currentOrgId, newOrgId)) {
				const keepProfiles = !currentSettings || currentSettings.keepAccountProfiles !== false;
				if (keepProfiles && CC.shared?.upsertProfile) {
					profilesState = CC.shared.upsertProfile(profilesState, currentOrgId, {
						usage: usageState, history: historyState, context: contextState
					});
					const target = profilesState[newOrgId];
					usageState = target?.usage || null;
					historyState = CC.shared.normalizeHistory(target?.history);
					contextState = target?.context || null;
					lastConversationData = null;
					ui.setUsage(usageState, target?.updatedAt || 0);
					if (ext?.storage?.local) {
						ext.storage.local.set({
							ccProfiles: profilesState,
							ccSnapshot: usageState ? { usage: usageState, state: 'ok', updatedAt: target?.updatedAt || Date.now(), source: 'profile' } : null,
							ccHistory: historyState, ccContext: contextState, ccDraft: null
						}).catch(() => {});
					}
				} else {
					usageState = null;
					historyState = [];
					profilesState = {};
					lastConversationData = null;
					ui.setUsage(null);
					if (ext?.storage?.local) {
						ext.storage.local.set({ ccSnapshot: null, ccHistory: [], ccContext: null, ccProfiles: {}, ccDraft: null }).catch(() => {});
					}
				}
				lastDraftForecast = null;
				pendingForecast = null;
				ui.setPreSend(null);
			}
			currentOrgId = newOrgId;
		}
	}

	async function refreshUsage() {
		await bridgeReady;
		const orgId = currentOrgId || getOrgIdFromCookie();
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		if (usageFetchInFlight) return;
		// Tiered polling + jittered exponential backoff after 429/5xx.
		if (Date.now() < nextUsageRetryMs && usageState) return;
		if (CC.shared && !CC.shared.shouldPoll('usage', lastUsageFetchMs, Date.now(), usageFailures) && usageState) return;
		usageFetchInFlight = true;
		lastUsageFetchMs = Date.now();
		let raw;
		try {
			raw = await CC.bridge.requestUsage(orgId);
		} catch {
			usageFailures++;
			nextUsageRetryMs = Date.now() + (CC.shared?.retryDelayMs
				? CC.shared.retryDelayMs(usageFailures, { status: 503 }) : 30000);
			if (usageState) ui.setUsage(usageState, lastUsageUpdateMs); // stale, not zero
			return;
		} finally {
			usageFetchInFlight = false;
		}
		// Bridge returns {status, body} so 429s can back off (older shape tolerated).
		if (raw && typeof raw === 'object' && 'status' in raw && 'body' in raw) {
			if (raw.status >= 400) {
				// Failed refresh never overwrites a good snapshot.
				const refused = CC.shared?.parseLimitRefused
					? CC.shared.parseLimitRefused(raw.body, raw.status) : null;
				if (refused?.refused) handleLimitRefused({ error: raw.body, status: raw.status, resetsAtMs: refused.resetsAtMs });
				if (CC.shared?.isRetryableStatus?.(raw.status)) {
					usageFailures++;
					nextUsageRetryMs = Date.now() + CC.shared.retryDelayMs(usageFailures,
						{ status: raw.status, retryAfterSec: raw.retryAfterSec });
				}
				if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
				return;
			}
			raw = raw.body;
		}
		usageFailures = 0;
		nextUsageRetryMs = 0;
		const parsed = parseUsageFromUsageEndpoint(raw);
		applyUsageUpdate(parsed, 'usage', raw);
	}

	async function refreshConversation() {
		await bridgeReady;
		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		const orgId = currentOrgId || getOrgIdFromCookie();
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		try {
			await CC.bridge.requestConversation(orgId, currentConversationId);
		} catch {
			// ignore
		}
	}

	function handleGenerationStart() {
		if (!currentConversationId) return;
		ui.setPendingCache(true);
		if (lastDraftForecast) {
			pendingForecast = {
				forecast: lastDraftForecast, t: Date.now(),
				prevSession: usageState?.five_hour?.utilization ?? null,
				prevWeekly: usageState?.seven_day?.utilization ?? null
			};
		}
	}

	async function handleConversationPayload({ orgId, conversationId, data }) {
		if (!conversationId || conversationId !== currentConversationId) return;
		updateOrgIdIfNeeded(orgId);
		if (!data) return;

		lastConversationData = data;
		const metrics = await CC.tokens.computeConversationMetrics(data);
		lastContextMeta = {
			model: metrics.model || undefined, contextTokens: metrics.planningTokens,
			conversationId: currentConversationId || undefined,
			project: data?.project?.name || data?.project_name || undefined,
			cacheWarm: !!(metrics.cachedUntil && metrics.cachedUntil > Date.now())
		};
		ui.setConversationMetrics(metrics);
		contextState = {
				planningTokens: metrics.planningTokens, calibrated: metrics.calibrated,
				composition: metrics.composition, turnsToFull: metrics.turnsToFull,
				compaction: metrics.compaction, cache: metrics.cache, model: metrics.model,
				contextLimit: metrics.contextLimit, updatedAt: Date.now()
			};
		if (ext?.storage?.local) {
			ext.storage.local.set({ ccContext: {
				planningTokens: metrics.planningTokens, calibrated: metrics.calibrated,
				composition: metrics.composition, turnsToFull: metrics.turnsToFull,
				compaction: metrics.compaction, cache: metrics.cache, model: metrics.model,
				contextLimit: metrics.contextLimit, updatedAt: Date.now()
			} }).catch(() => {});
		}
	}

	function handleLimitRefused(payload) {
		const refused = CC.shared?.parseLimitRefused
			? CC.shared.parseLimitRefused(payload?.error ?? payload, payload?.status ?? null)
			: { refused: true, resetsAtMs: payload?.resetsAtMs ?? null };
		const resetsAtMs = payload?.resetsAtMs ?? refused.resetsAtMs;
		if (ext?.storage?.local) {
			// Keep last good usage; record refused state + reset floor.
			const snap = CC.shared?.makeSnapshot
				? { ...CC.shared.makeSnapshot({ usage: usageState, state: 'limit-refused', source: 'sse', orgId: currentOrgId }),
					updatedAt: lastUsageUpdateMs || Date.now(), resetsAtMs }
				: { usage: usageState, state: 'limit-refused', updatedAt: lastUsageUpdateMs, resetsAtMs };
			ext.storage.local.set({ ccSnapshot: snap }).catch(() => {});
		}
		if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
	}

	function handleMessageLimit(messageLimit) {
		// Compressed stream frames expand before parsing.
		const expanded = CC.shared?.extractStreamLimit
			? CC.shared.extractStreamLimit(messageLimit) : messageLimit;
		messageLimit = expanded || messageLimit;
		const parsed = parseUsageFromMessageLimit(messageLimit);
		applyUsageUpdate(parsed, 'sse', messageLimit);
	}

	ui.onExportConversation = () => {
		if (!lastConversationData || !CC.shared) return;
		const markdown = CC.shared.conversationToMarkdown(lastConversationData);
		const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
		const a = document.createElement('a');
		a.href = url;
		a.download = CC.shared.exportFilename(lastConversationData.name, 'md');
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 5000);
	};

	CC.bridge.on('cc:generation_start', handleGenerationStart);
	CC.bridge.on('cc:conversation', handleConversationPayload);
	CC.bridge.on('cc:message_limit', handleMessageLimit);
	CC.bridge.on('cc:limit_refused', handleLimitRefused);
	CC.bridge.on('cc:measured_usage', (usage) => {
		if (!CC.shared?.isFinalMeasuredUsage?.(usage)) return;
		const tokens = CC.shared.measuredInputTokensFinal?.(usage);
		if (tokens && contextState) {
			contextState = { ...contextState, measuredTokens: tokens };
			if (ext?.storage?.local) ext.storage.local.set({ ccContext: contextState }).catch(() => {});
		}
	});

	async function handleUrlChange() {
		currentConversationId = getConversationId();

		// Attach usage line and header independently - they have different anchor elements
		// and CHAT_MENU_TRIGGER doesn't exist on home/new pages
		waitForAnyElement(CC.DOM.USAGE_ANCHORS, 60000).then((el) => {
			if (el) ui.attachUsageLine();
			else if (usageState) ui._showFloating?.();
		});
		waitForAnyElement(CC.DOM.HEADER_ANCHORS, 60000).then((el) => {
			if (el) ui.attachHeader();
		});
		if (currentConversationId) CC.tokenizer?.ensureLoadedIdle?.();

		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		// Best-effort orgId from cookie.
		updateOrgIdIfNeeded(getOrgIdFromCookie());

		await refreshConversation();

		// Usage is org-level, not conversation-level. Only fetch on first load or if stale.
		if (!usageState) await refreshUsage();
	}

	const unobserveUrl = observeUrlChanges(handleUrlChange);
	window.addEventListener('beforeunload', unobserveUrl);

	// Refresh on branch navigation - watch for the branch indicator to change
	let unobserveBranch = null;
	document.addEventListener('click', (e) => {
		if (!currentConversationId) return;
		const btn = e.target.closest('button[aria-label="Previous"], button[aria-label="Next"]');
		if (!btn) return;

		// Find the branch indicator span (matches "X / Y" pattern) near the clicked button
		const container = btn.closest('.inline-flex');
		const spans = container?.querySelectorAll('span') || [];
		const indicator = Array.from(spans).find((s) => /^\d+\s*\/\s*\d+$/.test(s.textContent.trim()));
		if (!indicator) return;

		const originalText = indicator.textContent;

		if (unobserveBranch) unobserveBranch();
		// Shared observer, scoped to the indicator itself.
		unobserveBranch = CC.domWatch.observe(indicator,
			{ childList: true, characterData: true, subtree: true }, () => {
				if (indicator.textContent !== originalText) {
					unobserveBranch();
					unobserveBranch = null;
					refreshConversation();
				}
			});
		setTimeout(() => {
			if (unobserveBranch) { unobserveBranch(); unobserveBranch = null; }
		}, 60000);
	});

	function readDraft() {
		const composer = document.querySelector('div[contenteditable="true"][role="textbox"]') ||
			document.querySelector('[data-testid="chat-input"] [contenteditable="true"]') ||
			document.querySelector('textarea[placeholder]');
		const text = composer ? (composer.value ?? composer.innerText ?? composer.textContent ?? '') : '';
		const attachments = [];
		for (const input of document.querySelectorAll('input[type="file"]')) {
			for (const file of input.files || []) {
				attachments.push({ name: file.name, mime: file.type, bytes: file.size });
			}
		}
		// Image previews already attached in the composer area.
		const scope = composer?.closest('[data-testid="chat-input-grid-container"]') || document;
		for (const img of scope.querySelectorAll('img[src^="blob:"]')) {
			if (img.naturalWidth > 0) {
				attachments.push({ kind: 'image', mime: 'image/png', width: img.naturalWidth, height: img.naturalHeight });
			}
		}
		// Effort: settings win unless set to auto, then scan selector text.
		let effort = currentSettings?.effortLevel || 'auto';
		if (effort === 'auto') {
			const selectorText = (document.querySelector('[data-testid="model-selector-dropdown"]')?.textContent || '').toLowerCase();
			const m = selectorText.match(/\b(low|medium|high|max)\b/);
			if (m) effort = m[1];
			else if (/extended thinking/.test(selectorText)) effort = 'high';
		}
		return { text: String(text || '').trim(), attachments, effort };
	}

	function draftHash(text, attachments, effort) {
		let h = 2166136261;
		const sig = `${effort}|${attachments.length}|${text}`;
		for (let i = 0; i < sig.length; i++) {
			h ^= sig.charCodeAt(i);
			h = Math.imul(h, 16777619);
		}
		return `${sig.length}:${(h >>> 0).toString(16)}`;
	}

	function updateDraftForecast() {
		if (!CC.shared?.preSendForecast) return;
		if (currentSettings && currentSettings.showPreSendForecast === false) {
			if (lastDraftForecast) { lastDraftForecast = null; ui.setPreSend(null); }
			return;
		}
		const { text, attachments, effort } = readDraft();
		const hash = draftHash(text, attachments, effort);
		if (hash === lastDraftHash) return; // unchanged draft: skip forecast
		lastDraftHash = hash;
		if (!text && !attachments.length) {
			if (lastDraftForecast) {
				lastDraftForecast = null;
				lastDraftLabel = '';
				ui.setPreSend(null);
				if (ext?.storage?.local) ext.storage.local.set({ ccDraft: null }).catch(() => {});
			}
			return;
		}
		const forecast = CC.shared.preSendForecast({
			draftChars: text.length, attachments,
			contextTokens: lastContextMeta.contextTokens || 0,
			cacheWarm: !!lastContextMeta.cacheWarm,
			model: lastContextMeta.model, effort,
			usage: usageState, history: historyState,
			observations: observationsState, settings: currentSettings || {}
		});
		lastDraftForecast = forecast;
		ui.setPreSend(forecast);
		if (forecast && forecast.label !== lastDraftLabel) {
			lastDraftLabel = forecast.label;
			if (ext?.storage?.local) {
				ext.storage.local.set({ ccDraft: { forecast, updatedAt: Date.now() } }).catch(() => {});
			}
		}
	}

	// Initial attach + fetches
	handleUrlChange();

	function tick() {
		ui.tick();
		checkQueueReminder();

		// Refresh usage when a window ends (5h / 7d). SSE won't fire at rollover unless a message is sent.
		const now = Date.now();

		if (usageResetMs.five_hour && now >= usageResetMs.five_hour && rolloverHandledForResetMs.five_hour !== usageResetMs.five_hour) {
			rolloverHandledForResetMs.five_hour = usageResetMs.five_hour;
			refreshUsage();
		}
		if (usageResetMs.seven_day && now >= usageResetMs.seven_day && rolloverHandledForResetMs.seven_day !== usageResetMs.seven_day) {
			rolloverHandledForResetMs.seven_day = usageResetMs.seven_day;
			refreshUsage();
		}

		// Optional hourly safety refresh.
		const ONE_HOUR_MS = 60 * 60 * 1000;
		const sseAge = now - lastUsageSseMs;
		const anyAge = now - lastUsageUpdateMs;
		if (!document.hidden && sseAge > ONE_HOUR_MS && anyAge > ONE_HOUR_MS) {
			refreshUsage();
		}
	}

	// Event-driven timers: no fixed 1s interval. Tick aligns to the
	// next second boundary only while a per-second countdown is live,
	// otherwise to the next minute; paused entirely while hidden and
	// re-armed (with an immediate catch-up tick) on visibilitychange.
	// Draft forecast is input-driven (debounced 300ms, hash-skipped),
	// not polled.
	let tickTimer = null;
	function scheduleTick() {
		if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
		const delay = CC.shared?.nextTickDelayMs
			? CC.shared.nextTickDelayMs({
				hidden: document.hidden,
				cacheUntilMs: ui.lastCachedUntilMs,
				resetMsList: [usageResetMs.five_hour, usageResetMs.seven_day]
			})
			: (document.hidden ? null : 1000);
		if (delay === null) return; // hidden: visibilitychange re-arms
		tickTimer = setTimeout(() => { tick(); scheduleTick(); }, delay);
	}
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) { tick(); }
		scheduleTick();
	});
	scheduleTick();

	let draftTimer = null;
	const scheduleDraftForecast = () => {
		if (draftTimer) clearTimeout(draftTimer);
		draftTimer = setTimeout(() => {
			try { updateDraftForecast(); } catch { /* draft UI is best-effort */ }
		}, 300);
	};
	document.addEventListener('input', (e) => {
		if (e.target?.closest?.('[data-cc]')) return;
		scheduleDraftForecast();
	}, true);
	document.addEventListener('focusin', (e) => {
		// Composer focus is the other tokenizer demand signal.
		if (e.target?.closest?.('div[contenteditable="true"], textarea')) {
			CC.tokenizer?.ensureLoaded?.('composer-focus');
			scheduleDraftForecast();
		}
	}, true);
})();
