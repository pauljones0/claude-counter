/**
 * companion/lib.mjs — Pure helpers for the MCP / statusline companions.
 * Reads a Claude Counter snapshot export (popup: "Export snapshot JSON").
 * No network. Original implementation.
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultSnapshotPath(env = process.env) {
	return env.CC_SNAPSHOT_FILE || join(homedir(), '.claude-counter', 'snapshot.json');
}

export function loadSnapshot(path = defaultSnapshotPath()) {
	if (!existsSync(path)) return null;
	try {
		if (statSync(path).size > 5 * 1024 * 1024) return null; // cap: snapshot exports are small
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return null;
	}
}
/** Strip terminal control/ANSI sequences from snapshot-derived text. */
export function sanitizeText(value, max = 60) {
	return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function statuslineText(snapshot) {
	const usage = snapshot?.usage || snapshot || null;
	const parts = [];
	const fmt = (label, w) => {
		const pct = num(w?.utilization);
		return pct === null ? null : `${label} ${Math.round(pct)}%`;
	};
	const session = fmt('session', usage?.five_hour);
	const weekly = fmt('weekly', usage?.seven_day);
	if (session) parts.push(session);
	if (weekly) parts.push(weekly);
	for (const b of Array.isArray(usage?.buckets) ? usage.buckets : []) {
		if (num(b.pct) !== null) parts.push(`${sanitizeText(b.label || b.key || 'Limit')} ${Math.round(Math.max(0, Math.min(100, b.pct)))}%`);
	}
	if (usage?.credits?.pct != null) parts.push(`credits ${Math.round(usage.credits.pct)}%`);
	const exportedMs = Date.parse(snapshot?.exported_at || '');
	const age = Number.isFinite(exportedMs) && Date.now() - exportedMs > 3600000
		? ` (export ${Math.round((Date.now() - exportedMs) / 3600000)}h old)` : '';
	return parts.length ? `Claude ${parts.join(' · ')}${age}` : 'Claude usage unknown';
}

/** Structured get_usage result for MCP clients. Percentages official. */
export function usageSummary(snapshot) {
	const usage = snapshot?.usage || null;
	if (!usage) {
		return {
			available: false,
			message: 'No Claude Counter snapshot found. Open the extension popup and use "Export snapshot JSON", then point CC_SNAPSHOT_FILE at it.'
		};
	}
	const windowSummary = (w) => w && num(w.utilization) !== null
		? { pct: w.utilization, resets_at: w.resets_at || null, provenance: 'official' }
		: null;
	return {
		available: true,
		exported_at: snapshot.exported_at || null,
		session_5h: windowSummary(usage.five_hour),
		weekly_7d: windowSummary(usage.seven_day),
		buckets: (Array.isArray(usage.buckets) ? usage.buckets : []).map((b) => ({
			label: sanitizeText(b.label || b.key || 'Limit'), pct: num(b.pct), resets_at: b.resets_at || null, provenance: 'official'
		})),
		credits: usage.credits || null,
		plan: usage.plan || null,
		binding: snapshot.binding || null,
		history_points: Array.isArray(snapshot.history) ? snapshot.history.length : 0,
		note: 'Percentages are official values exported locally by Claude Counter; forecasts are not included.'
	};
}

export const MCP_TOOLS = [
	{
		name: 'get_usage',
		description: 'Get current Claude session/weekly usage percentages, per-model buckets, credits, and reset times from a local Claude Counter snapshot export.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	},
	{
		name: 'get_statusline',
		description: 'Get a one-line Claude usage statusline, e.g. "Claude session 73% · weekly 41%".',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	}
];

/** Handle one JSON-RPC message; returns a response object or null. */
export function handleMcpMessage(message, snapshot) {
	if (!message || typeof message !== 'object') return null;
	const { id, method, params } = message;
	const reply = (result) => (id === undefined ? null : { jsonrpc: '2.0', id, result });
	const error = (code, text) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message: text } });
	switch (method) {
		case 'initialize':
			return reply({
				protocolVersion: params?.protocolVersion || '2024-11-05',
				capabilities: { tools: {} },
				serverInfo: { name: 'claude-counter', version: '0.6.0' }
			});
		case 'notifications/initialized':
			return null;
		case 'tools/list':
			return reply({ tools: MCP_TOOLS });
		case 'tools/call': {
			const name = params?.name;
			if (name === 'get_usage') {
				return reply({ content: [{ type: 'text', text: JSON.stringify(usageSummary(snapshot), null, 2) }] });
			}
			if (name === 'get_statusline') {
				return reply({ content: [{ type: 'text', text: statuslineText(snapshot) }] });
			}
			return error(-32602, `Unknown tool: ${name}`);
		}
		case 'ping':
			return reply({});
		default:
			return error(-32601, `Method not found: ${method}`);
	}
}
