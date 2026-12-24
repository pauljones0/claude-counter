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

	/**
	 * Wait for an element to appear in the DOM using MutationObserver.
	 * More efficient than polling - reacts immediately when element appears.
	 * @param {string} selector - CSS selector
	 * @param {number} [timeoutMs] - Optional timeout in ms. Returns null if timeout expires.
	 */
	function waitForElement(selector, timeoutMs) {
		return new Promise((resolve) => {
			const existing = document.querySelector(selector);
			if (existing) {
				resolve(existing);
				return;
			}

			let timeoutId;
			const observer = new MutationObserver(() => {
				const el = document.querySelector(selector);
				if (el) {
					if (timeoutId) clearTimeout(timeoutId);
					observer.disconnect();
					resolve(el);
				}
			});

			observer.observe(document.body, { childList: true, subtree: true });

			if (timeoutMs) {
				timeoutId = setTimeout(() => {
					observer.disconnect();
					resolve(null);
				}, timeoutMs);
			}
		});
	}

	CC.waitForElement = waitForElement;

	/** Wait for the first of several selectors (layout-change resilience). */
	function waitForAnyElement(selectors, timeoutMs) {
		const existing = CC.queryFirst ? CC.queryFirst(selectors) : null;
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve) => {
			let timeoutId;
			const observer = new MutationObserver(() => {
				const el = CC.queryFirst ? CC.queryFirst(selectors) : null;
				if (el) {
					if (timeoutId) clearTimeout(timeoutId);
					observer.disconnect();
					resolve(el);
				}
			});
			observer.observe(document.body, { childList: true, subtree: true });
			if (timeoutMs) {
				timeoutId = setTimeout(() => { observer.disconnect(); resolve(null); }, timeoutMs);
			}
		});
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
	let lastDraftPollMs = 0;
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
		ext.storage.local.get(['ccSettings', 'ccSnapshot', 'ccHistory', 'ccProfiles', 'ccForecastLog', 'ccContext']).then((stored) => {
			currentSettings = CC.shared.normalizeSettings(stored.ccSettings);
			ui.applySettings(currentSettings);
			// Show last known usage immediately, marked stale if old,
			// instead of blank bars until the first fetch lands.
			historyState = CC.shared.normalizeHistory(stored.ccHistory);
			profilesState = stored.ccProfiles || {};
			observationsState = CC.shared.normalizeObservations ? CC.shared.normalizeObservations(stored.ccForecastLog) : [];
			contextState = stored.ccContext || null;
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
				ext.storage.local
					.set({ ccSnapshot: { usage: null, state: 'no-limits', updatedAt: Date.now(), source } })
					.catch(() => {});
			}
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
		usageState = normalized;
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		// Cache parsed timestamps to avoid Date.parse() every tick
		usageResetMs.five_hour = normalized.five_hour?.resets_at ? Date.parse(normalized.five_hour.resets_at) : null;
		usageResetMs.seven_day = normalized.seven_day?.resets_at ? Date.parse(normalized.seven_day.resets_at) : null;
		ui.setUsage(normalized, now);
		if (ext?.storage?.local) {
			const write = { ccSnapshot: { usage: normalized, state: 'ok', updatedAt: now, source } };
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
		// Tiered polling + exponential backoff after 429/5xx failures.
		if (CC.shared && !CC.shared.shouldPoll('usage', lastUsageFetchMs, Date.now(), usageFailures) && usageState) return;
		usageFetchInFlight = true;
		lastUsageFetchMs = Date.now();
		let raw;
		try {
			raw = await CC.bridge.requestUsage(orgId);
		} catch {
			usageFailures++;
			return;
		} finally {
			usageFetchInFlight = false;
		}
		// Bridge returns {status, body} so 429s can back off (older shape tolerated).
		if (raw && typeof raw === 'object' && 'status' in raw && 'body' in raw) {
			if (raw.status === 429 || raw.status >= 500) { usageFailures++; return; }
			raw = raw.body;
		}
		usageFailures = 0;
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

	function handleMessageLimit(messageLimit) {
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
		});
		waitForAnyElement(CC.DOM.HEADER_ANCHORS, 60000).then((el) => {
			if (el) ui.attachHeader();
		});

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
	let branchObserver = null;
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

		// Clean up any existing observer
		if (branchObserver) branchObserver.disconnect();

		// Watch for the indicator text to change (with cleanup timeout)
		branchObserver = new MutationObserver(() => {
			if (indicator.textContent !== originalText) {
				branchObserver.disconnect();
				branchObserver = null;
				refreshConversation();
			}
		});

		branchObserver.observe(indicator, { childList: true, characterData: true, subtree: true });

		// Clean up if nothing changes after 60 seconds
		setTimeout(() => {
			if (branchObserver) {
				branchObserver.disconnect();
				branchObserver = null;
			}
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

	function pollDraftForecast() {
		if (!CC.shared?.preSendForecast) return;
		if (currentSettings && currentSettings.showPreSendForecast === false) {
			if (lastDraftForecast) { lastDraftForecast = null; ui.setPreSend(null); }
			return;
		}
		const { text, attachments, effort } = readDraft();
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
		if (Date.now() - lastDraftPollMs >= 800 && !document.hidden) {
			lastDraftPollMs = Date.now();
			try { pollDraftForecast(); } catch { /* draft UI is best-effort */ }
		}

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

	// Keep countdowns + markers updated.
	setInterval(tick, 1000);
})();
