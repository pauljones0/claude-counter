#!/usr/bin/env node
/**
 * Statusline companion for Claude Code / shells / menu bars. Prints one
 * line, e.g. "Claude session 73% · weekly 41%".
 *
 * Usage: node companion/statusline.mjs [--resets] [snapshot.json]
 *    or: CC_SNAPSHOT_FILE=/path/snapshot.json node companion/statusline.mjs
 *    or: cat snapshot.json | node companion/statusline.mjs -
 *    or: as a Claude Code statusLine command, with "-": reads the live
 *        limits Claude Code pipes in, so no export is needed.
 */
import { readFileSync } from 'node:fs';
import {
	claudeCodeStatusline, defaultSnapshotPath, fromClaudeCode, loadSnapshot, statuslineText
} from './lib.mjs';

const args = process.argv.slice(2);
const resets = args.includes('--resets');
const source = args.find((a) => a !== '--resets');

function readStdinJson() {
	try {
		return JSON.parse(readFileSync(0, 'utf8'));
	} catch {
		return null;
	}
}

const input = source === '-' ? readStdinJson() : loadSnapshot(source || defaultSnapshotPath());
const live = source === '-' ? fromClaudeCode(input) : null;
const line = live
	? claudeCodeStatusline(live, live.usage ? null : loadSnapshot())
	: statuslineText(input, { resets });
process.stdout.write(line + '\n');
