/**
 * companion/lib.mjs — Pure helpers for the MCP / statusline companions.
 * Reads a Claude Counter snapshot export (popup > Details > Share & backup:
 * "Export numbers (JSON)"), or the JSON Claude Code pipes to a statusline.
 * No network. Original implementation.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultSnapshotPath(env = process.env) {
	return env.CC_SNAPSHOT_FILE || join(homedir(), '.claude-counter', 'snapshot.json');
}

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024; // snapshot exports are small

/**
 * Read a snapshot export. Returns { snapshot, problem }: exactly one is
 * null, and problem says in a sentence why the file could not be used.
 */
export function readSnapshot(path = defaultSnapshotPath()) {
	const fail = (problem) => ({ snapshot: null, problem });
	const home = homedir();
	// The message can reach an AI assistant: leave the user name out.
	const shown = sanitizeText(path.startsWith(join(home, '/')) ? `~${path.slice(home.length)}` : path, 300);
	try {
		const { size } = statSync(path);
		if (size > MAX_SNAPSHOT_BYTES) return fail(`The snapshot at ${shown} is over 5 MB, too large for a Claude Counter export.`);
	} catch (e) {
		return fail(e.code === 'ENOENT' ? `No snapshot at ${shown}.` : `The snapshot at ${shown} could not be read (${e.code}).`);
	}
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch (e) {
		return fail(`The snapshot at ${shown} could not be read (${e.code}).`);
	}
	try {
		const snapshot = JSON.parse(text);
		if (snapshot && typeof snapshot === 'object') return { snapshot, problem: null };
	} catch { /* reported below */ }
	return fail(`The snapshot at ${shown} is not valid JSON; it may be damaged or half-saved.`);
}

export function loadSnapshot(path = defaultSnapshotPath()) {
	return readSnapshot(path).snapshot;
}

/** Strip terminal control/ANSI sequences from snapshot-derived text. */
export function sanitizeText(value, max = 60) {
	return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const clampPct = (v) => Math.max(0, Math.min(100, v));

/** "2h 5m" / "3d 4h" / "12m" until a reset. */
export function formatUntil(ms) {
	const minutes = Math.max(1, Math.ceil(ms / 60000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
	return hours % 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : `${hours / 24}d`;
}

/**
 * Every limit in a snapshot, flattened. `reset` means the window rolled
 * over after the snapshot was taken, so its percentage is obsolete.
 */
function listWindows(usage, nowMs) {
	const out = [];
	const add = (key, label, pct, resetsAt) => {
		if (num(pct) === null) return;
		const resetMs = Date.parse(resetsAt || '');
		out.push({
			key, label, pct: clampPct(pct), resets_at: resetsAt || null,
			resetMs: Number.isFinite(resetMs) ? resetMs : null, reset: resetMs <= nowMs
		});
	};
	add('five_hour', 'session', usage?.five_hour?.utilization, usage?.five_hour?.resets_at);
	add('seven_day', 'weekly', usage?.seven_day?.utilization, usage?.seven_day?.resets_at);
	for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
		if (b) add(b.key || null, sanitizeText(b.label || b.key || 'Limit'), b.pct, b.resets_at);
	}
	return out;
}

/** The window closest to its cap, or null once every window has reset. */
function tightestWindow(windows) {
	// Limits that are both used up: the one that resets last holds.
	const holds = (w, best) => (w.pct >= 100 && best.pct >= 100 ? w.resetMs > best.resetMs : w.pct > best.pct);
	return windows.filter((w) => !w.reset).reduce((best, w) => (!best || holds(w, best) ? w : best), null);
}

/**
 * One line of usage; `resets` adds a countdown after each window,
 * `tightest` keeps only the limit that runs out first, `left` shows
 * "27% left" like the extension instead of "73%" used.
 */
export function statuslineText(snapshot, { nowMs = Date.now(), resets = false, tightest = false, left = false } = {}) {
	const usage = snapshot?.usage || snapshot || null;
	const pctText = (pct) => (left ? `${Math.round(100 - pct)}% left` : `${Math.round(pct)}%`);
	const windows = listWindows(usage, nowMs);
	const first = tightest ? tightestWindow(windows) : null;
	const parts = (first ? [first] : windows).map((w) => {
		if (w.reset) return `${w.label} reset`;
		const until = resets && w.resetMs !== null ? ` (${formatUntil(w.resetMs - nowMs)})` : '';
		return `${w.label} ${pctText(w.pct)}${until}`;
	});
	if (!first && num(usage?.credits?.pct) !== null) parts.push(`credits ${pctText(clampPct(usage.credits.pct))}`);
	const exportedMs = Date.parse(snapshot?.exported_at || '');
	const age = Number.isFinite(exportedMs) && nowMs - exportedMs > 3600000
		? ` (export ${Math.round((nowMs - exportedMs) / 3600000)}h old)` : '';
	return parts.length ? `Claude ${parts.join(' · ')}${age}` : 'Claude usage unknown';
}

/**
 * Convert the JSON Claude Code pipes to a statusline command into
 * {usage, contextPct}, or null when it is some other JSON. usage is null
 * until Claude Code reports rate_limits (after the first response, on
 * subscription plans only).
 */
export function fromClaudeCode(input) {
	if (!input || typeof input !== 'object' || input.usage) return null;
	if (!input.rate_limits && !input.context_window && !input.hook_event_name) return null;
	const window = (w) => {
		const pct = num(w?.used_percentage);
		if (pct === null) return null;
		const ms = num(w.resets_at) > 0 ? w.resets_at * 1000 : NaN; // epoch seconds
		return {
			utilization: clampPct(pct),
			resets_at: ms <= 8.64e15 ? new Date(ms).toISOString() : null
		};
	};
	const five = window(input.rate_limits?.five_hour);
	const seven = window(input.rate_limits?.seven_day);
	const context = num(input.context_window?.used_percentage);
	return {
		usage: five || seven ? { five_hour: five, seven_day: seven } : null,
		contextPct: context === null ? null : clampPct(context)
	};
}

/**
 * Line for Claude Code: live limits when it reports them, otherwise the
 * exported snapshot (which labels its own age).
 */
export function claudeCodeStatusline(live, fallbackSnapshot = null, { nowMs = Date.now(), tightest = false, left = false } = {}) {
	const snapshot = live?.usage ? { usage: live.usage } : fallbackSnapshot;
	const context = num(live?.contextPct) === null ? '' : `context ${left ? `${Math.round(100 - live.contextPct)}% left` : `${Math.round(live.contextPct)}%`}`;
	if (!snapshot) return context ? `Claude ${context}` : 'Claude usage unknown';
	const limits = statuslineText(snapshot, { nowMs, resets: true, tightest, left });
	return context ? `${limits} · ${context}` : limits;
}

/** Size of the chat that was open at export time, or null. */
function contextSummary(context) {
	const tokens = num(context?.planningTokens);
	if (!(tokens > 0)) return null;
	const limit = num(context.contextLimit) > 0 ? context.contextLimit : null;
	return {
		tokens, limit, pct: limit ? Math.round(clampPct((tokens / limit) * 100)) : null,
		model: typeof context.model === 'string' ? sanitizeText(context.model) : null,
		provenance: 'estimated'
	};
}

const EXPORT_HINT = 'In the extension popup, use Details > Share & backup > "Export numbers (JSON)" and save the file as ~/.claude-counter/snapshot.json, or set CC_SNAPSHOT_FILE to its path.';

/** Structured get_usage result for MCP clients. Percentages official. */
export function usageSummary(snapshot, nowMs = Date.now(), problem = null) {
	const usage = snapshot?.usage || null;
	if (!usage) {
		return {
			available: false,
			message: `${problem || (snapshot ? 'The snapshot has no usage numbers.' : 'No Claude Counter snapshot found.')} ${EXPORT_HINT}`
		};
	}
	const windows = listWindows(usage, nowMs);
	// pct goes null once a window has reset: the old number would read
	// as current to an assistant deciding whether to start more work.
	const summary = (w) => (w ? {
		pct: w.reset ? null : w.pct, resets_at: w.resets_at,
		...(w.resetMs !== null && !w.reset ? { resets_in: formatUntil(w.resetMs - nowMs) } : {}),
		...(w.reset ? { reset_since_export: true } : {}),
		provenance: 'official'
	} : null);
	const isMain = (w) => w.key === 'five_hour' || w.key === 'seven_day';
	const tightest = tightestWindow(windows);
	const exportedMs = Date.parse(snapshot.exported_at || '');
	return {
		available: true,
		exported_at: snapshot.exported_at || null,
		export_age_minutes: Number.isFinite(exportedMs) ? Math.max(0, Math.round((nowMs - exportedMs) / 60000)) : null,
		session_5h: summary(windows.find((w) => w.key === 'five_hour')),
		weekly_7d: summary(windows.find((w) => w.key === 'seven_day')),
		buckets: windows.filter((w) => !isMain(w)).map((w) => ({ label: w.label, ...summary(w) })),
		context: contextSummary(snapshot.context),
		credits: usage.credits || null,
		plan: usage.plan || null,
		binding: tightest ? { key: tightest.key, pct: tightest.pct, label: tightest.label } : null,
		history_points: Array.isArray(snapshot.history) ? snapshot.history.length : 0,
		note: 'Percentages are official values as of exported_at; a null pct with reset_since_export means that window has reset since. context is an estimate for the chat open at export. Forecasts are not included.'
	};
}

export const MCP_TOOLS = [
	{
		name: 'get_usage',
		description: 'Get current Claude session/weekly usage percentages, per-model buckets, credits, reset times, and the open chat\'s context size from a local Claude Counter snapshot export.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	},
	{
		name: 'get_statusline',
		description: 'Get a one-line Claude usage statusline, e.g. "Claude session 73% · weekly 41%".',
		inputSchema: {
			type: 'object',
			properties: {
				resets: { type: 'boolean', description: 'Add the time until each limit resets.' },
				tightest: { type: 'boolean', description: 'Only the limit that runs out first.' },
				left: { type: 'boolean', description: 'Show % left instead of % used.' }
			},
			additionalProperties: false
		}
	}
];

/** Versions that start with initialize, newest first. The tools here are
 * the same in all of them; 2025-03-26 also needs batches. */
export const MCP_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * Handle one JSON-RPC message; returns a response object or null.
 * problem: why there is no snapshot, from readSnapshot().
 */
export function handleMcpMessage(message, snapshot, problem = null) {
	if (!message || typeof message !== 'object') return null;
	if (Array.isArray(message)) {
		const replies = message.map((m) => (Array.isArray(m) ? null : handleMcpMessage(m, snapshot, problem))).filter(Boolean);
		return replies.length ? replies : null;
	}
	const { id, method, params } = message;
	const reply = (result) => (id === undefined ? null : { jsonrpc: '2.0', id, result });
	const error = (code, text) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message: text } });
	switch (method) {
		case 'initialize':
			return reply({
				// The client's version if we speak it, otherwise our newest.
				protocolVersion: MCP_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
				capabilities: { tools: {} },
				serverInfo: { name: 'claude-counter', version: '0.7.0' }
			});
		case 'notifications/initialized':
			return null;
		case 'tools/list':
			return reply({ tools: MCP_TOOLS });
		case 'tools/call': {
			const name = params?.name;
			if (name === 'get_usage') {
				return reply({ content: [{ type: 'text', text: JSON.stringify(usageSummary(snapshot, Date.now(), problem), null, 2) }] });
			}
			if (name === 'get_statusline') {
				return reply({ content: [{ type: 'text', text: statuslineText(snapshot, {
					resets: params.arguments?.resets === true, tightest: params.arguments?.tightest === true,
					left: params.arguments?.left === true
				}) }] });
			}
			return error(-32602, `Unknown tool: ${name}`);
		}
		case 'ping':
			return reply({});
		default:
			return error(-32601, `Method not found: ${method}`);
	}
}
