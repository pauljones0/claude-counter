#!/usr/bin/env node
/**
 * Statusline companion for Claude Code / shells / menu bars. Prints one
 * line, e.g. "Claude session 73% · weekly 41%".
 *
 * Usage: node companion/statusline.mjs [--resets] [--tightest] [--left] [snapshot.json]
 *    or: CC_SNAPSHOT_FILE=/path/snapshot.json node companion/statusline.mjs
 *    or: cat snapshot.json | node companion/statusline.mjs -
 *    or: as a Claude Code statusLine command, with "-": reads the live
 *        limits Claude Code pipes in, so no export is needed.
 * --resets adds the time to each reset; --tightest prints only the limit
 * that runs out first; --left shows % left, as the extension does.
 */
import { readFileSync } from 'node:fs';
import {
	claudeCodeStatusline, defaultSnapshotPath, fromClaudeCode, loadSnapshot, readSnapshot, statuslineText
} from './lib.mjs';

const args = process.argv.slice(2);
const resets = args.includes('--resets');
const tightest = args.includes('--tightest');
const left = args.includes('--left');
const source = args.find((a) => !a.startsWith('--'));

function readStdinJson() {
	try {
		return JSON.parse(readFileSync(0, 'utf8'));
	} catch {
		return null;
	}
}

const { snapshot: input, problem } = source === '-'
	? { snapshot: readStdinJson(), problem: null } : readSnapshot(source || defaultSnapshotPath());
// The reason goes to stderr, so a status bar still gets its one line.
if (problem) process.stderr.write(`${problem}\n`);
const live = source === '-' ? fromClaudeCode(input) : null;
const line = live
	? claudeCodeStatusline(live, live.usage ? null : loadSnapshot(), { tightest, left })
	: statuslineText(input, { resets, tightest, left });
process.stdout.write(line + '\n');
