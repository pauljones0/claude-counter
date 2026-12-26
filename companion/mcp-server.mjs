#!/usr/bin/env node
/**
 * MCP stdio server: exposes get_usage / get_statusline from a local
 * Claude Counter snapshot export. No network, no credentials.
 * Usage: CC_SNAPSHOT_FILE=/path/snapshot.json node companion/mcp-server.mjs
 */
import { createInterface } from 'node:readline';
import { defaultSnapshotPath, readSnapshot, handleMcpMessage } from './lib.mjs';

const snapshotPath = process.argv[2] || defaultSnapshotPath();
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
	if (!line.trim()) return;
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}
	// Reload per request so a fresh popup export is picked up live.
	const { snapshot, problem } = readSnapshot(snapshotPath);
	const response = handleMcpMessage(message, snapshot, problem);
	if (response) process.stdout.write(JSON.stringify(response) + '\n');
});
