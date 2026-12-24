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

	const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
	function getOrgIdFromCookie() {
		try {
			// Cookie is page-writable: only a well-formed ID may drive
			// org-switch state replacement.
			const raw = document.cookie
				.split('; ')
				.find((row) => row.startsWith('lastActiveOrg='))
				?.split('=')[1] || null;
			const decoded = raw ? decodeURIComponent(raw) : null;
			return decoded && ORG_ID_RE.test(decoded) ? decoded : null;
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
	function waitForAnyElement(selectors, timeoutMs, opts) {
		return CC.domWatch ? CC.domWatch.waitForAny(selectors, timeoutMs, opts)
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
	}

	// Parsing lives in shared/usage.js (tested): endpoint percentages are
	// 0-100, SSE fractions are 0-1, reset times may be ISO/seconds/ms,
	// and free-plan null windows classify as 'no-limits', not zeros.
	const parseUsageFromUsageEndpoint = (raw) => CC.shared?.parseUsageEndpoint(raw) ?? null;
	const parseUsageFromMessageLimit = (raw) => CC.shared?.parseMessageLimit(raw) ?? null;

	let currentConversationId = null;
	let currentOrgId = null;
	/** Untagged state predates org tags and is accepted. */
	const isCurrentOrg = (orgId) => !orgId || !currentOrgId || orgId === currentOrgId;

	let usageState = null; // last snapshot
	let historyState = [];
	// Export fallback only. Weak: a tree can be many MB, so it must not
	// stay in memory for as long as the chat is open.
	let lastConversationRef = null;
	let usageResetMs = { five_hour: null, seven_day: null }; // cached parsed timestamps
	let lastUsageSseMs = 0;
	let usageFetchInFlight = false;
	let usageFetchSeq = 0;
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
	let fetchState = null; // last ccFetchStatus state this tab reported
	let fetchAnswerDue = false; // the popup asked and is waiting
	let lastProfileWriteMs = 0;
	let tickTimer = null;
	let conversationSeq = 0;
	let conversationInFlight = false;
	let pendingOrgReplace = null; // cookie org awaiting endpoint confirmation
	let conversationPending = null;
	let lastDraftSignature = '';
	const rolloverHandledForResetMs = { five_hour: null, seven_day: null };

	/** Judged when asked: a cache warm at load goes cold while you type. */
	const isCacheWarm = () => (lastContextMeta.cachedUntil || 0) > Date.now();

	/** Cache parsed reset times (no Date.parse per tick). Call wherever
	 * usageState is replaced, or rollover watches the wrong window. */
	function cacheResetTimes(usage) {
		const parse = (w) => CC.shared?.parseResetMs?.(w?.resets_at) ?? null;
		usageResetMs = { five_hour: parse(usage?.five_hour), seven_day: parse(usage?.seven_day) };
	}

	const ui = new CC.ui.CounterUI({
		onUsageRefresh: async () => {
			await refreshUsage({ force: true });
		}
	});
	ui.initialize();

	// Settings + snapshot sharing with popup/background via storage.local.
	// Guarded: userscript builds have no extension APIs and skip this.
	const ext = globalThis.browser || globalThis.chrome;
	let currentSettings = CC.shared ? CC.shared.normalizeSettings(null) : null;
	let storedReady = null;
	if (ext?.storage?.local && CC.shared) {
		storedReady = ext.storage.local.get(['ccSettings', 'ccSnapshot', 'ccHistory', 'ccHistoryClearedAt', 'ccProfiles', 'ccForecastLog', 'ccContext', 'ccQueueReminder']).then((stored) => {
			// Migration belongs to the background's store chain; the
			// normalizers here tolerate a store it has not reached yet.
			currentSettings = CC.shared.normalizeSettings(stored.ccSettings);
			ui.applySettings(currentSettings);
			// Show last known usage immediately, marked stale if old,
			// instead of blank bars until the first fetch lands.
			if (!historyState.length) historyState = CC.shared.applyClearTombstone(CC.shared.normalizeHistory(stored.ccHistory), stored.ccHistoryClearedAt);
			if (!Object.keys(profilesState).length) profilesState = stored.ccProfiles || {};
			if (!observationsState.length) observationsState = CC.shared.normalizeObservations ? CC.shared.normalizeObservations(stored.ccForecastLog) : [];
			scheduleTick(); // a hidden tab wakes only for an armed reminder
			const cookieOrg = getOrgIdFromCookie();
			const contextOrg = stored.ccContext?.orgId;
			if (!contextState && isCurrentOrg(contextOrg) && (!contextOrg || !cookieOrg || contextOrg === cookieOrg)) {
				contextState = stored.ccContext || null;
			}
			if (!queueArmed) queueArmed = stored.ccQueueReminder || null;
			const snapOrg = stored.ccSnapshot?.orgId || null;
			if (stored.ccSnapshot?.usage && !usageState && (!snapOrg || !cookieOrg || snapOrg === cookieOrg)) {
				usageState = stored.ccSnapshot.usage;
				lastUsageUpdateMs = stored.ccSnapshot.updatedAt || 0;
				cacheResetTimes(usageState);
				if (snapOrg && !currentOrgId) currentOrgId = snapOrg;
				ui.setUsage(usageState, lastUsageUpdateMs);
				// A window that ended while no tab was open refreshes now.
				if (!document.hidden) tick();
				scheduleTick();
			} else if (snapOrg && cookieOrg && snapOrg !== cookieOrg) {
				// Different account than last session: don't restore its
				// history/context as current; profiles keep it separate.
				historyState = CC.shared.normalizeHistory(profilesState[cookieOrg]?.history);
				contextState = profilesState[cookieOrg]?.context || null;
				currentOrgId = cookieOrg;
			}
		}).catch(() => {});
		ext.storage.onChanged.addListener((changes, area) => {
			if (area !== 'local') return;
			if (changes.ccSettings) {
				currentSettings = CC.shared.normalizeSettings(changes.ccSettings.newValue);
				ui.applySettings(currentSettings);
			}
			// Adopt other tabs' newer state instead of clobbering it on
			// our next write. Own-write echoes are no-ops by timestamp.
			const snap = changes.ccSnapshot?.newValue;
			if (snap?.usage && (snap.updatedAt || 0) > lastUsageUpdateMs
				&& isCurrentOrg(snap.orgId)) {
				usageState = snap.usage;
				lastUsageUpdateMs = snap.updatedAt || 0;
				cacheResetTimes(usageState);
				ui.setUsage(usageState, lastUsageUpdateMs);
				scheduleTick();
				refreshOpenDraft();
			}
			if (typeof changes.ccHistoryClearedAt?.newValue === 'number') {
				// Clear-history tombstone from popup/another tab: drop
				// everything at/before it so our next union-merge write
				// cannot resurrect cleared points.
				historyState = CC.shared.applyClearTombstone(historyState, changes.ccHistoryClearedAt.newValue);
				observationsState = observationsState.filter((o) => o.t > changes.ccHistoryClearedAt.newValue);
			}
			const hist = changes.ccHistory?.newValue;
			if (Array.isArray(hist) && hist.length === 0 && historyState.length) {
				historyState = []; // popup clear-history: don't resurrect
				observationsState = [];
			} else if (Array.isArray(hist) && hist.length
				&& (hist[hist.length - 1]?.t || 0) > (historyState[historyState.length - 1]?.t || 0)
				&& CC.shared?.mergeHistory) {
				let union = CC.shared.mergeHistory(historyState, hist);
				if (currentOrgId) union = union.filter((pt) => !pt.accountId || pt.accountId === currentOrgId);
				historyState = union;
			}
			const profs = changes.ccProfiles?.newValue;
			if (profs && CC.shared?.mergeProfiles) profilesState = CC.shared.mergeProfiles(profilesState, profs);
			const ctx = changes.ccContext?.newValue;
			if (ctx && isCurrentOrg(ctx.orgId) && (ctx.updatedAt || 0) > (contextState?.updatedAt || 0)) contextState = ctx;
			if (changes.ccQueueReminder) queueArmed = changes.ccQueueReminder.newValue || null;
			if (changes.ccQueueReminder || changes.ccSettings) scheduleTick();
			// Popup refresh button: storage flag, no extra permission.
			// Backoff inside refreshUsage still applies.
			if (typeof changes.ccRefreshRequest?.newValue === 'number') {
				// Leader election: every tab sees the flag, only the
				// lock winner fetches (no thundering herd on /usage).
				if (navigator.locks?.request) {
					navigator.locks.request('claude-counter-refresh', { ifAvailable: true },
						(lock) => (lock ? answerRefresh() : undefined)).catch(() => {});
				} else {
					answerRefresh();
				}
			}
		});
		ui.onSponsoredDismiss = () => {
			currentSettings = { ...currentSettings, sponsoredDismissed: true };
			ui.applySettings(currentSettings);
			persistWrite({ ccSettings: currentSettings });
		};
	}


	// Multi-tab safe persistence: every tab holds whole-object state,
	// so writes go to the background, which re-reads and merges them on
	// one chain (shared/storage.js). Tabs union history/profiles and
	// never overwrite a newer snapshot/context.
	let coalescedWrite = null; // {values, orgId}
	let coalesceTimer = null;
	function flushCoalescedWrite() {
		// Null the timer too: a cleared-but-set handle would stop every
		// later coalesced write from ever being scheduled.
		clearTimeout(coalesceTimer);
		coalesceTimer = null;
		const pending = coalescedWrite;
		coalescedWrite = null;
		return pending ? persistWriteNow(pending.values, { orgId: pending.orgId }) : Promise.resolve();
	}
	function persistWrite(write, opts = {}) {
		// Coalesce high-frequency snapshot/history/profile writes
		// (SSE bursts, forged-event floods) into one store RPC/sec.
		// Settings/clear/replace/context writes are immediate.
		const coalescable = !opts.replace
			&& Object.keys(write).every((k) => ['ccSnapshot', 'ccHistory', 'ccProfiles', 'ccForecastLog'].includes(k));
		if (!coalescable) {
			flushCoalescedWrite();
			return persistWriteNow(write, opts);
		}
		// A write belongs to the org it was made under, not whichever
		// org is current when the timer fires.
		if (coalescedWrite && coalescedWrite.orgId !== currentOrgId) flushCoalescedWrite();
		coalescedWrite = { values: { ...coalescedWrite?.values, ...write }, orgId: currentOrgId };
		if (!coalesceTimer) coalesceTimer = setTimeout(flushCoalescedWrite, 1000);
		return Promise.resolve();
	}
	// Closing the tab must not drop the last second of readings.
	window.addEventListener('pagehide', () => { flushCoalescedWrite(); });

	async function persistWriteNow(write, { replace = false, orgId = currentOrgId } = {}) {
		if (!ext?.storage?.local) return;
		let merged;
		try {
			merged = await CC.shared.sendStorageWrite(ext, write, { replace, orgId });
		} catch (err) {
			// Refused or unwritable. Memory still holds the state, so
			// the next write carries it; never force it past the writer.
			console.warn('Claude Counter: storage write failed', err);
			return;
		}
		// Adopt only if memory still holds what we sent: an org switch,
		// clear-history, or newer point during the round trip wins.
		if (!merged) return;
		if (merged.ccHistory && historyState === write.ccHistory) historyState = merged.ccHistory;
		if (merged.ccProfiles && profilesState === write.ccProfiles) profilesState = merged.ccProfiles;
		if (merged.ccForecastLog && observationsState === write.ccForecastLog) observationsState = merged.ccForecastLog;
	}

	const keepsProfiles = () => !currentSettings || currentSettings.keepAccountProfiles !== false;

	/** Make the current in-memory org the stored one. Live keys are
	 * replaced; profiles are merged, because this tab's copy may lack
	 * points other tabs stored. Without profiles, all of it goes. */
	function persistOrgSwitch(extra = {}) {
		if (keepsProfiles()) persistWrite({ ccProfiles: profilesState });
		return persistWrite({
			ccHistory: historyState, ccContext: contextState, ccDraft: null, ...extra,
			...(keepsProfiles() ? {} : { ccProfiles: {}, ccForecastLog: observationsState })
		}, { replace: true });
	}

	/** The usage endpoint answered for the org the cookie named. */
	function confirmOrgSwitch(source) {
		if (source !== 'usage' || !pendingOrgReplace || pendingOrgReplace !== currentOrgId) return;
		pendingOrgReplace = null;
		persistOrgSwitch();
	}

	/** Does an SSE reading only repeat what we hold? Frames are partial,
	 * so a field it does not carry counts as unchanged. */
	function repeatsReading(next, prev) {
		const sameWindow = (key) => !next[key] || (next[key].utilization === prev[key]?.utilization
			&& next[key].resets_at === prev[key]?.resets_at);
		const sameBucket = (b) => (prev.buckets || []).some((p) => p.key === b.key
			&& p.pct === b.pct && p.resets_at === b.resets_at);
		return sameWindow('five_hour') && sameWindow('seven_day')
			&& (next.buckets || []).every(sameBucket)
			&& (!next.credits || JSON.stringify(next.credits) === JSON.stringify(prev.credits))
			&& (!next.plan || next.plan === prev.plan);
	}

	// Bridge must be ready before we can make requests
	let bridgeReady = CC.injectBridgeOnce();

	function applyUsageUpdate(normalized, source, rawForClassify) {
		const noLimits = !normalized && CC.shared?.classifyUsage(rawForClassify, null) === 'no-limits';
		if (normalized || noLimits) confirmOrgSwitch(source);
		if (!normalized) {
			// Free plan / no limits: record the state so the popup can
			// explain instead of showing zeros or a stale snapshot.
			if (noLimits && ext?.storage?.local) {
				const snap = CC.shared.makeSnapshot
					? CC.shared.makeSnapshot({ usage: null, state: 'no-limits', source, orgId: currentOrgId })
					: { usage: null, state: 'no-limits', updatedAt: Date.now(), fetchedAt: Date.now(), source, orgId: currentOrgId };
				persistWrite({ ccSnapshot: snap });
			}
			// Failed/empty refresh: keep the last good reading, mark stale.
			if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
			return;
		}
		const now = Date.now();
		// Snapshot integrity: an implausible all-zero reading (forged
		// event, partial payload, upstream glitch) never overwrites a
		// good one before its reset time. mergeSnapshot was tested
		// but unwired; this is its production call site.
		if (usageState && CC.shared?.mergeSnapshot && CC.shared?.makeSnapshot) {
			const prevSnap = CC.shared.makeSnapshot({
				usage: usageState, state: 'ok', source, orgId: currentOrgId, nowMs: lastUsageUpdateMs || now
			});
			const nextSnap = CC.shared.makeSnapshot({
				usage: normalized, state: 'ok', source, orgId: currentOrgId, nowMs: now
			});
			if (CC.shared.mergeSnapshot(prevSnap, nextSnap, now).usage === usageState
				&& normalized !== usageState) {
				ui.setUsage(usageState, lastUsageUpdateMs); // stale, not zero
				return;
			}
		}
		// Identical event: refresh UI clock only. Replayed/forged
		// events must not rewrite storage or keep a dead snapshot
		// looking fresh via updatedAt. An identical endpoint reading
		// is confirmation: it renews updatedAt and clears a stored
		// limit-refused state.
		if (usageState && source !== 'usage' && !pendingForecast
			&& repeatsReading(normalized, usageState)) {
			ui.setUsage(usageState, lastUsageUpdateMs);
			return;
		}
		// The message this reading pays for, as forecast when it was sent.
		const sent = pendingForecast && now - pendingForecast.t < 10 * 60 * 1000 ? pendingForecast.forecast : null;
		// Forecast-error feedback: compare the pre-send prediction made
		// at generation start with the actual usage jump.
		if (sent && CC.shared?.recordForecastObservation) {
			const f = sent;
			const actualSession = normalized.five_hour && pendingForecast.prevSession !== null
				? normalized.five_hour.utilization - pendingForecast.prevSession : null;
			const actualWeekly = normalized.seven_day && pendingForecast.prevWeekly !== null
				? normalized.seven_day.utilization - pendingForecast.prevWeekly : null;
			if (actualSession > 0.01 && actualSession < 50) {
				observationsState = CC.shared.recordForecastObservation(observationsState, {
					t: now, window: 'session', weightedTokens: f.weightedTokens,
					predictedPct: f.session?.pct ?? null, actualPct: actualSession, model: lastContextMeta.model, conversationId: currentConversationId,
					accountId: currentOrgId
				});
			}
			if (actualWeekly > 0.01 && actualWeekly < 50) {
				observationsState = CC.shared.recordForecastObservation(observationsState, {
					t: now, window: 'weekly', weightedTokens: f.weightedTokens,
					predictedPct: f.weekly?.pct ?? null, actualPct: actualWeekly, model: lastContextMeta.model, conversationId: currentConversationId,
					accountId: currentOrgId
				});
			}
			pendingForecast = null;
			if (ext?.storage?.local) persistWrite({ ccForecastLog: observationsState });
		}
		// Free/no-5h plans: stored reading is a floor until reset —
		// a dropping partial payload must not erase usage.
		if (CC.shared?.applyUsageFloor && usageState) {
			const freeish = !normalized.five_hour || /free/i.test(normalized.plan || '');
			normalized = CC.shared.applyUsageFloor(usageState, normalized, { apply: freeish, nowMs: now });
		}
		const previousUsage = usageState;
		const previousUsageAt = lastUsageUpdateMs || null;
		if (previousUsage && source === 'sse') {
			// Partial SSE frames (one window, no buckets/credits/plan)
			// must not erase known fields. Endpoint payloads replace
			// wholesale, so removed buckets / plan changes take effect.
			normalized = {
				...previousUsage, ...normalized,
				five_hour: normalized.five_hour || previousUsage.five_hour || null,
				seven_day: normalized.seven_day || previousUsage.seven_day || null,
				buckets: normalized.buckets?.length ? normalized.buckets : previousUsage.buckets,
				credits: normalized.credits || previousUsage.credits,
				plan: normalized.plan || previousUsage.plan,
				orgId: normalized.orgId || previousUsage.orgId
			};
		} else if (previousUsage) {
			// Endpoint: keep buckets/credits only when the payload
			// carries no bucket/credit-shaped keys at all.
			const raw = rawForClassify && typeof rawForClassify === 'object' ? rawForClassify : {};
			const hasBucketKeys = 'limits' in raw || Object.keys(raw).some((k) => /^(seven_day|weekly|five_hour|session)[_-]/i.test(k));
			const hasCreditKeys = ['credits', 'prepaid_credits', 'extra_usage', 'overage'].some((k) => k in raw);
			normalized = {
				...normalized,
				buckets: normalized.buckets?.length ? normalized.buckets
					: hasBucketKeys ? normalized.buckets : previousUsage.buckets,
				credits: normalized.credits || (hasCreditKeys ? null : previousUsage.credits)
			};
			if (!normalized.buckets?.length) delete normalized.buckets;
			if (!normalized.credits) delete normalized.credits;
		}
		usageState = normalized;
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		cacheResetTimes(normalized);
		ui.setUsage(normalized, now);
		if (ext?.storage?.local) {
			const snap = CC.shared?.makeSnapshot
				? CC.shared.makeSnapshot({ usage: normalized, state: 'ok', source, orgId: currentOrgId, nowMs: now })
				: { usage: normalized, state: 'ok', updatedAt: now, fetchedAt: now, source, orgId: currentOrgId };
			snap.previousUsage = previousUsage || null;
			snap.previousUsageAt = previousUsage ? previousUsageAt : null;
			const write = { ccSnapshot: snap };
			if (!currentSettings || currentSettings.recordHistory !== false) {
				const meta = {
					...lastContextMeta,
					accountId: currentOrgId || undefined,
					conversationId: currentConversationId || undefined,
					weightedTokens: sent?.weightedTokens || undefined,
					cacheWarm: sent ? sent.cacheWarm : lastContextMeta.cachedUntil ? isCacheWarm() : undefined,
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
			if (currentOrgId && CC.shared?.upsertProfile && keepsProfiles()) {
				profilesState = CC.shared.upsertProfile(profilesState, currentOrgId, {
					usage: normalized, history: historyState, context: contextState
				}, now);
				// Profile embeds the full history; persisting it on every
				// usage update rewrote ~200KB to storage each time. The
				// snapshot above is the live source; profiles only need
				// persisting when history moved or every 5 minutes.
				if (write.ccHistory || now - lastProfileWriteMs >= 5 * 60 * 1000) {
					write.ccProfiles = profilesState;
					lastProfileWriteMs = now;
				}
			}
			persistWrite(write);
		}
		checkQueueReminder();
		scheduleTick();
		refreshOpenDraft();
	}

	/** Local-only queue-at-reset reminder: notify once, never auto-send. */
	function checkQueueReminder() {
		if (!CC.shared?.queueReminderState || !currentSettings?.queueReminder) return;
		const result = CC.shared.queueReminderState(usageState, currentSettings, queueArmed, Date.now(), currentOrgId);
		// When notify is due, background must consume it — persisting
		// the advanced armed here first would eat the notification.
		const changed = !result.shouldNotify
			&& JSON.stringify(result.armed) !== JSON.stringify(queueArmed);
		if (!result.shouldNotify) queueArmed = result.armed;
		if (changed && ext?.storage?.local) {
			persistWrite({ ccQueueReminder: queueArmed });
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
				let restoredAtMs = 0;
				if (keepsProfiles() && CC.shared?.upsertProfile) {
					profilesState = CC.shared.upsertProfile(profilesState, currentOrgId, {
						usage: usageState, history: historyState, context: contextState
					}, lastUsageUpdateMs || Date.now()); // reading's age, not the switch time
					const target = profilesState[newOrgId];
					usageState = target?.usage || null;
					if (usageState) restoredAtMs = target.updatedAt || 0;
					historyState = CC.shared.normalizeHistory(target?.history);
					contextState = target?.context || null;
					lastConversationRef = null;
					ui.setUsage(usageState, target?.updatedAt || 0);
					if (ext?.storage?.local) {
						// Cookie is page-writable: an unknown org does not
						// authorize a destructive replace until the usage
						// endpoint confirms it (applyUsageUpdate flushes).
						if (target) {
							pendingOrgReplace = null;
							persistOrgSwitch({
								ccSnapshot: usageState ? { usage: usageState, state: 'ok', updatedAt: target?.updatedAt || Date.now(), source: 'profile', orgId: newOrgId } : null
							});
						} else {
							pendingOrgReplace = newOrgId;
						}
					}
				} else {
					usageState = null;
					historyState = [];
					contextState = null;
					profilesState = {};
					observationsState = [];
					lastConversationRef = null;
					ui.setUsage(null);
					if (ext?.storage?.local) pendingOrgReplace = newOrgId;
				}
				lastDraftForecast = null;
				pendingForecast = null;
				lastDraftSignature = '';
				lastContextMeta = {};
				usageFetchInFlight = false;
				// The previous org's clocks must not age, throttle, or
				// suppress this one. 429 backoff deliberately carries over.
				lastUsageUpdateMs = restoredAtMs;
				lastUsageFetchMs = 0;
				lastUsageSseMs = 0;
				cacheResetTimes(usageState);
				ui.setPreSend(null);
			}
			currentOrgId = newOrgId;
		}
	}

	/** Tell the popup how the last fetch went. Written when the state
	 * changes or the popup is waiting, not on every poll. */
	function reportFetch(state, retryAtMs = null) {
		if (!ext?.storage?.local || (state === fetchState && !fetchAnswerDue)) return;
		fetchState = state;
		if (state !== 'checking') fetchAnswerDue = false;
		persistWrite({ ccFetchStatus: { state, at: Date.now(), retryAtMs } });
	}

	/** Popup refresh: say at once that a tab heard it, then the result. */
	function answerRefresh() {
		fetchAnswerDue = true;
		reportFetch('checking');
		return refreshUsage({ force: true });
	}

	/** Resolves true once this org's refresh got a final answer; false
	 * when skipped, superseded, or failed in a way worth retrying. */
	async function refreshUsage({ force = false } = {}) {
		if (!(await bridgeReady)) bridgeReady = CC.injectBridgeOnce();
		await bridgeReady;
		// Cookie first, so a switch without navigation is noticed.
		const orgId = getOrgIdFromCookie() || currentOrgId;
		if (!orgId) { reportFetch('signed-out'); return false; }
		updateOrgIdIfNeeded(orgId);

		if (usageFetchInFlight) return false;
		// Backoff always applies (even with no snapshot — otherwise a
		// persistent 429 gets hammered every tick/click). The poll
		// interval is bypassed only by explicit force (rollover/click).
		if (Date.now() < nextUsageRetryMs) { reportFetch('error', nextUsageRetryMs); return false; }
		if (!force && CC.shared && !CC.shared.shouldPoll('usage', lastUsageFetchMs, Date.now(), usageFailures)) return false;
		usageFetchInFlight = true;
		const seq = ++usageFetchSeq;
		const fetchOrgId = orgId;
		const sseAtStart = lastUsageSseMs;
		lastUsageFetchMs = Date.now();
		// Refreshes for a new org are refused while the old org's fetch
		// is in flight, so that fetch hands over when it settles.
		const handOverIfSwitched = () => {
			if (fetchOrgId === currentOrgId) return false;
			if (seq !== usageFetchSeq) return true;
			usageFetchInFlight = false;
			refreshUsage({ force: true }).catch(() => {});
			return true;
		};
		let raw;
		try {
			raw = await CC.bridge.requestUsage(orgId, { isCurrent: () => fetchOrgId === currentOrgId });
		} catch (e) {
			if (handOverIfSwitched()) return false;
			// Bridge rate-limit/replay guard is not an upstream failure:
			// don't count it toward 429 backoff.
			if (/Rate limited or replayed/.test(e?.message || '')) { if (fetchAnswerDue) reportFetch('error'); return false; }
			usageFailures++;
			nextUsageRetryMs = Date.now() + (CC.shared?.retryDelayMs
				? CC.shared.retryDelayMs(usageFailures, { status: 503 }) : 30000);
			reportFetch('error', nextUsageRetryMs);
			if (usageState) ui.setUsage(usageState, lastUsageUpdateMs); // stale, not zero
			return false;
		} finally {
			if (seq === usageFetchSeq) usageFetchInFlight = false;
		}
		// Backoff first: a 429 counts even if the reading is discarded.
		const status = raw && typeof raw === 'object' && 'status' in raw && 'body' in raw ? raw.status : null;
		const retryable = !!CC.shared?.isRetryableStatus?.(status);
		if (retryable) {
			usageFailures++;
			nextUsageRetryMs = Date.now() + CC.shared.retryDelayMs(usageFailures,
				{ status, retryAfterSec: raw.retryAfterSec });
		}
		if (handOverIfSwitched()) return false;
		// A slow fetch must not overwrite a newer SSE update, and an
		// org switch mid-fetch must not mislabel old-org data.
		if (seq !== usageFetchSeq || lastUsageSseMs > sseAtStart) { reportFetch('ok'); return false; }
		// Bridge returns {status, body} so 429s can back off (older shape tolerated).
		if (raw && typeof raw === 'object' && 'status' in raw && 'body' in raw) {
			if (raw.status >= 400) {
				// Failed refresh never overwrites a good snapshot. A 429
				// here throttles this poll; it says nothing about the
				// user's own limit, so it is never "Limit reached".
				reportFetch(raw.status === 401 ? 'signed-out' : 'error', retryable ? nextUsageRetryMs : null);
				// A refusal that means the user's own limit is reached is
				// still recorded as such (Retry-After backoff is kept).
				const refused = CC.shared?.parseLimitRefused
					? CC.shared.parseLimitRefused(raw.body, raw.status) : null;
				if (refused?.refused) handleLimitRefused({ error: raw.body, status: raw.status, resetsAtMs: refused.resetsAtMs });
				if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
				return !retryable;
			}
			raw = raw.body;
		}
		usageFailures = 0;
		nextUsageRetryMs = 0;
		const parsed = parseUsageFromUsageEndpoint(raw);
		applyUsageUpdate(parsed, 'usage', raw);
		reportFetch(parsed || CC.shared?.classifyUsage(raw, null) === 'no-limits' ? 'ok' : 'error');
		return true;
	}

	async function refreshConversation() {
		if (!(await bridgeReady)) bridgeReady = CC.injectBridgeOnce();
		await bridgeReady;
		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		const orgId = getOrgIdFromCookie() || currentOrgId;
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		// Captured before the await: labelling the reply with whatever
		// chat is open when it lands put one chat's tokens on another.
		const conversationId = currentConversationId;
		try {
			const data = await CC.bridge.requestConversation(orgId, conversationId,
				{ isCurrent: () => conversationId === currentConversationId });
			await handleConversationPayload({ orgId, conversationId, data });
		} catch {
			// ignore
		}
	}

	let draftTimer = null;
	function scheduleDraftForecast(delayMs = 300) {
		if (draftTimer) clearTimeout(draftTimer);
		draftTimer = setTimeout(() => {
			try { updateDraftForecast(); } catch { /* draft UI is best-effort */ }
		}, delayMs);
	}

	function handleGenerationStart() {
		if (currentConversationId) ui.setPendingCache(true);
		if (lastDraftForecast) {
			pendingForecast = {
				forecast: lastDraftForecast, t: Date.now(),
				prevSession: usageState?.five_hour?.utilization ?? null,
				prevWeekly: usageState?.seven_day?.utilization ?? null
			};
			// Sent: the composer is emptied by script, which may fire no
			// input event. Look again shortly in case this was a retry
			// and a draft is still sitting there.
			clearDraftForecast();
			scheduleDraftForecast(1500);
		}
	}

	/** For the open chat and org, and an actual tree. */
	function isUsablePayload({ orgId, conversationId, data }) {
		return !!conversationId && conversationId === currentConversationId
			&& !(orgId && currentOrgId && orgId !== currentOrgId)
			&& !!data && !data.error;
	}

	async function handleConversationPayload(payload) {
		if (!isUsablePayload(payload)) return;
		// Single-flight: concurrent payloads queue latest-only instead
		// of running concurrent tokenizations that discard each other.
		if (conversationInFlight) {
			conversationPending = payload;
			conversationSeq++; // the running count is outdated: stop it
			return;
		}
		conversationInFlight = true;
		try {
			for (let next = payload; next; next = conversationPending) {
				conversationPending = null;
				// One malformed tree must not strand the queued one.
				try { await handleConversationPayloadNow(next); } catch (err) {
					console.warn('Claude Counter: conversation metrics failed', err);
				}
			}
		} finally {
			conversationInFlight = false;
		}
	}

	async function handleConversationPayloadNow(payload) {
		if (!isUsablePayload(payload)) return; // may have waited in the queue
		const { orgId, conversationId, data } = payload;
		updateOrgIdIfNeeded(orgId);
		const seq = ++conversationSeq;
		lastConversationRef = new WeakRef(data);
		const metrics = await CC.tokens.computeConversationMetrics(data,
			{ isStale: () => seq !== conversationSeq });
		if (!metrics || seq !== conversationSeq || conversationId !== currentConversationId) return; // superseded
		lastContextMeta = {
			model: metrics.model || undefined, contextTokens: metrics.planningTokens,
			conversationId: currentConversationId || undefined,
			project: data?.project?.name || data?.project_name || undefined,
			cachedUntil: metrics.cachedUntil || null
		};
		ui.setConversationMetrics(metrics);
		scheduleTick();
		refreshOpenDraft();
		if (metrics.tokenizerLoaded === false) {
			// Estimated: count again once the tokenizer is in.
			CC.tokenizer?.ensureLoadedIdle().then((loaded) => {
				if (loaded && seq === conversationSeq) return handleConversationPayload(payload);
			}).catch(() => {});
		}
		contextState = {
				planningTokens: metrics.planningTokens, calibrated: metrics.calibrated,
				composition: metrics.composition, turnsToFull: metrics.turnsToFull,
				compaction: metrics.compaction, cache: metrics.cache, model: metrics.model,
				contextLimit: metrics.contextLimit, conversationId: currentConversationId, orgId: currentOrgId, updatedAt: Date.now()
			};
		if (ext?.storage?.local) {
			persistWrite({ ccContext: contextState });
		}
	}

	/** Is this stream event about the account on screen? The bridge
	 * names the org its request was made for. That may reveal a switch,
	 * but only the cookie can confirm one; otherwise it is a late
	 * stream from the previous account. */
	function isEventForCurrentOrg(orgId) {
		if (!orgId) return true;
		if (!currentOrgId || orgId === getOrgIdFromCookie()) updateOrgIdIfNeeded(orgId);
		return orgId === currentOrgId;
	}

	function handleLimitRefused(payload) {
		if (!isEventForCurrentOrg(payload?.orgId)) return;
		const refused = CC.shared?.parseLimitRefused
			? CC.shared.parseLimitRefused(payload?.error ?? payload, payload?.status ?? null)
			: { refused: true, resetsAtMs: payload?.resetsAtMs ?? null };
		const resetsAtMs = payload?.resetsAtMs ?? refused.resetsAtMs;
		if (ext?.storage?.local) {
			// Keep last good usage; record refused state + reset floor.
			// updatedAt stays the age of the numbers: a refusal carries
			// no new reading and must not make old ones look fresh.
			const now = Date.now();
			persistWrite({ ccSnapshot: {
				usage: usageState, state: 'limit-refused', source: 'sse', orgId: currentOrgId,
				updatedAt: (usageState && lastUsageUpdateMs) || now, fetchedAt: now, resetsAtMs
			} });
		}
		if (usageState) ui.setUsage(usageState, lastUsageUpdateMs);
	}

	function handleMessageLimit({ orgId, ...messageLimit }) {
		if (!isEventForCurrentOrg(orgId)) return;
		// Compressed stream frames expand before parsing.
		const expanded = CC.shared?.extractStreamLimit
			? CC.shared.extractStreamLimit(messageLimit) : messageLimit;
		messageLimit = expanded || messageLimit;
		const parsed = parseUsageFromMessageLimit(messageLimit);
		applyUsageUpdate(parsed, 'sse', messageLimit);
	}

	let exporting = false;
	ui.onExportConversation = async () => {
		const conversationId = currentConversationId;
		const orgId = currentOrgId || getOrgIdFromCookie();
		if (!conversationId || !CC.shared || exporting) return;
		// Fetched on demand, so the export is also up to date.
		const cached = lastConversationRef;
		exporting = true;
		let data = null;
		try {
			if (orgId) data = await CC.bridge.requestConversation(orgId, conversationId);
		} catch (err) {
			console.warn('Claude Counter: export fetch failed', err);
		} finally {
			exporting = false;
		}
		if (!data || data.error) data = cached?.deref();
		if (!data) return;
		const markdown = CC.shared.conversationToMarkdown(data);
		const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
		const a = document.createElement('a');
		a.href = url;
		a.download = CC.shared.exportFilename(data.name, 'md');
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
			if (ext?.storage?.local) persistWrite({ ccContext: contextState });
		}
	});

	let navAbort = null;
	async function handleUrlChange() {
		const prevConversationId = currentConversationId;
		currentConversationId = getConversationId();
		if (currentConversationId !== prevConversationId) {
			conversationSeq++;
			lastConversationRef = null;
			lastContextMeta = {};
			lastDraftSignature = '';
		}

		// Attach usage line and header independently - they have different anchor elements
		// and CHAT_MENU_TRIGGER doesn't exist on home/new pages
		// Earlier navigation's waits are dropped, not left to time out.
		navAbort?.abort();
		navAbort = new AbortController();
		const { signal } = navAbort;
		waitForAnyElement(CC.DOM.USAGE_ANCHORS, 60000, { signal }).then((el) => {
			if (signal.aborted) return;
			if (el) ui.attachUsageLine();
			else if (usageState) ui._showFloating?.();
		});
		waitForAnyElement(CC.DOM.HEADER_ANCHORS, 60000, { signal }).then((el) => {
			if (el && !signal.aborted) ui.attachHeader();
		});
		// Best-effort orgId from cookie. Before the no-chat return:
		// switching accounts usually lands on a page without a chat.
		const prevOrgId = currentOrgId;
		updateOrgIdIfNeeded(getOrgIdFromCookie());

		if (!currentConversationId) {
			ui.setConversationMetrics();
			await storedReady; // a stored reading saves the fetch
			if (!usageState || (prevOrgId && currentOrgId !== prevOrgId)) await refreshUsage();
			return;
		}

		await refreshConversation();

		// Usage is org-level, not conversation-level. Only fetch on first load or if stale.
		if (!usageState) await refreshUsage();
	}

	// No beforeunload cleanup: the listeners die with the page, and a
	// beforeunload handler can disable the back/forward cache.
	observeUrlChanges(handleUrlChange);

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
		const mine = unobserveBranch;
		setTimeout(() => {
			if (unobserveBranch === mine) { unobserveBranch(); unobserveBranch = null; }
		}, 60000);
	});

	function readDraft() {
		const composer = document.querySelector('div[contenteditable="true"][role="textbox"]') ||
			document.querySelector('[data-testid="chat-input"] [contenteditable="true"]') ||
			document.querySelector('textarea[placeholder]');
		// Not innerText: it forces a synchronous layout per read. Join
		// block children so paragraph breaks still count as characters.
		const text = composer ? (composer.value ?? (composer.children?.length
			? Array.from(composer.childNodes, (n) => n.textContent).join('\n')
			: composer.textContent) ?? '') : '';
		const attachments = [];
		for (const input of document.querySelectorAll('input[type="file"]')) {
			for (const file of input.files || []) {
				attachments.push({ name: file.name, mime: file.type, bytes: file.size });
			}
		}
		// Image previews already attached in the composer area. Only
		// when file inputs yielded nothing — both present = same files
		// counted twice. Never fall back to whole-document scope.
		const scope = attachments.length ? null
			: composer?.closest('[data-testid="chat-input-grid-container"]');
		for (const img of scope?.querySelectorAll('img[src^="blob:"]') || []) {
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

	const DRAFT_SAMPLE_CHARS = 20000;
	/** Draft size on the same calibrated scale as the chat's own count.
	 * Null until the tokenizer is in; the forecast then uses characters. */
	function countDraftTokens(text) {
		if (!text || !CC.tokenizer?.isLoaded?.()) return null;
		// Counted on every typing pause: long drafts are sampled.
		const sample = text.slice(0, DRAFT_SAMPLE_CHARS);
		const rawCount = Math.ceil(CC.tokenizer.countTokens(sample) * text.length / sample.length);
		return CC.shared.calibrateTokens({ rawCount, model: lastContextMeta.model })?.estimate ?? null;
	}

	/** Everything the forecast depends on, not just the draft. */
	function draftSignature(text, attachments, effort) {
		return JSON.stringify([effort, lastContextMeta.contextTokens, lastContextMeta.model, isCacheWarm(),
			!!CC.tokenizer?.isLoaded?.(), usageState?.five_hour?.utilization, usageState?.seven_day?.utilization,
			(usageState?.buckets || []).map((b) => b?.pct), attachments, text]);
	}

	function clearDraftForecast() {
		lastDraftForecast = null;
		lastDraftLabel = '';
		lastDraftSignature = '';
		ui.setPreSend(null);
		if (ext?.storage?.local) persistWrite({ ccDraft: null });
	}

	function updateDraftForecast() {
		if (!CC.shared?.preSendForecast) return;
		if (currentSettings && currentSettings.showPreSendForecast === false) {
			if (lastDraftForecast) { lastDraftForecast = null; ui.setPreSend(null); }
			return;
		}
		const { text, attachments, effort } = readDraft();
		const signature = draftSignature(text, attachments, effort);
		if (signature === lastDraftSignature) return; // unchanged draft: skip forecast
		lastDraftSignature = signature;
		if (!text && !attachments.length) {
			if (lastDraftForecast) clearDraftForecast();
			return;
		}
		const forecast = CC.shared.preSendForecast({
			draftTokens: countDraftTokens(text) ?? 0, draftChars: text.length, attachments,
			contextTokens: lastContextMeta.contextTokens || 0,
			cacheWarm: isCacheWarm(),
			model: lastContextMeta.model, effort,
			usage: usageState, history: historyState,
			observations: CC.shared.observationsForOrg(observationsState, currentOrgId), settings: currentSettings || {}
		});
		lastDraftForecast = forecast;
		ui.setPreSend(forecast);
		if (forecast && forecast.label !== lastDraftLabel) {
			lastDraftLabel = forecast.label;
			if (ext?.storage?.local) {
				persistWrite({ ccDraft: { forecast, updatedAt: Date.now() } });
			}
		}
	}

	// Initial attach + fetches
	handleUrlChange();

	function tick() {
		// Error-isolated: one throwing section must not kill the loop.
		try { ui.tick(); } catch (err) { console.warn('Claude Counter tick', err); }
		try { checkQueueReminder(); } catch (err) { console.warn('Claude Counter queue', err); }
		// The cache ran out under an open draft: sending now costs more.
		if (lastDraftForecast && lastDraftForecast.cacheWarm !== isCacheWarm()) refreshOpenDraft();

		// Refresh usage when a window ends (5h / 7d). SSE won't fire at rollover unless a message is sent.
		const now = Date.now();

		for (const key of ['five_hour', 'seven_day']) {
			if (usageResetMs[key] && now >= usageResetMs[key] && rolloverHandledForResetMs[key] !== usageResetMs[key]) {
				const resetMs = usageResetMs[key];
				refreshUsage({ force: true }).then((attempted) => {
					if (attempted) rolloverHandledForResetMs[key] = resetMs;
				}).catch(() => {});
			}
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
	function scheduleTick() {
		if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
		const delay = CC.shared?.nextTickDelayMs
			? CC.shared.nextTickDelayMs({
				hidden: document.hidden,
				cacheUntilMs: ui.lastCachedUntilMs,
				resetMsList: [usageResetMs.five_hour, usageResetMs.seven_day],
				reminderMs: currentSettings?.queueReminder ? queueArmed?.resetMs : null
			})
			: (document.hidden ? null : 1000);
		if (delay === null) return; // hidden: visibilitychange re-arms
		tickTimer = setTimeout(() => { try { tick(); } finally { scheduleTick(); } }, delay);
	}
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) { try { tick(); } catch { /* scheduleTick below */ } }
		scheduleTick();
	});
	scheduleTick();

	/** New usage or context: a warning already shown may be outdated. */
	function refreshOpenDraft() {
		if (lastDraftForecast) scheduleDraftForecast();
	}
	document.addEventListener('input', (e) => {
		if (e.target?.closest?.('[data-cc]')) return;
		scheduleDraftForecast();
	}, true);
	document.addEventListener('focusin', (e) => {
		// Focus never loads the tokenizer: character counts do until it is in.
		if (e.target?.closest?.('div[contenteditable="true"], textarea')) scheduleDraftForecast();
	}, true);
})();
