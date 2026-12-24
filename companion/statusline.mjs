#!/usr/bin/env node
/**
 * Statusline companion for Claude Code / shells / menu bars.
 * Reads a Claude Counter snapshot export and prints one line, e.g.
 * "Claude session 73% · weekly 41%".
 * Usage: node companion/statusline.mjs [snapshot.json]
 *    or: CC_SNAPSHOT_FILE=/path/snapshot.json node companion/statusline.mjs
 *    or: cat snapshot.json | node companion/statusline.mjs -
 */
import { readFileSync } from 'node:fs';
import { defaultSnapshotPath, loadSnapshot, statuslineText } from './lib.mjs';

const arg = process.argv[2];
let snapshot = null;
if (arg === '-') {
	try {
		snapshot = JSON.parse(readFileSync(0, 'utf8'));
	} catch {
		snapshot = null;
	}
} else {
	snapshot = loadSnapshot(arg || defaultSnapshotPath());
}
process.stdout.write(statuslineText(snapshot) + '\n');
