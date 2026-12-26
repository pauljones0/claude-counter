#!/usr/bin/env node
// compare-packages.mjs — fail unless two dist/ folders hold the same
// packages: same entries in the same order, with the same contents,
// timestamps and permissions. Compressed bytes may differ, because an
// operating system can ship its own zlib; that is reported, not refused.
// Builds that must match byte for byte compare SHA256SUMS.txt instead.
//
// Usage: node scripts/compare-packages.mjs <dir> <other-dir>
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

/** One line per entry, read from the zip's central directory. */
function describe(zip) {
	const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
	if (end < 0) throw new Error('not a zip file');
	let at = zip.readUInt32LE(end + 16);
	return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
		const method = zip.readUInt16LE(at + 10);
		const nameLength = zip.readUInt16LE(at + 28);
		const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
		const local = zip.readUInt32LE(at + 42);
		const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
		const packed = zip.subarray(start, start + zip.readUInt32LE(at + 20));
		const digest = createHash('sha256').update(method === 8 ? inflateRawSync(packed) : packed).digest('hex');
		const line = [name, `host ${zip[at + 5]}`, `method ${method}`, `time ${zip.readUInt32LE(at + 12)}`,
			`mode ${(zip.readUInt32LE(at + 38) >>> 16).toString(8)}`, digest].join(' ');
		at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
		return line;
	});
}

const dirs = process.argv.slice(2);
if (dirs.length !== 2) {
	console.error('Usage: compare-packages.mjs <dir> <other-dir>');
	process.exit(1);
}
try {
	const [names, others] = dirs.map((dir) => readdirSync(dir).filter((f) => /\.(zip|xpi)$/.test(f)).sort());
	if (!names.length) throw new Error(`no packages in ${dirs[0]}`);
	if (names.join() !== others.join()) throw new Error(`${names.join(', ')} against ${others.join(', ') || 'nothing'}`);
	for (const name of names) {
		const [a, b] = dirs.map((dir) => readFileSync(join(dir, name)));
		const [left, right] = [describe(a), describe(b)];
		const at = Array.from({ length: Math.max(left.length, right.length) }, (_, i) => i).find((i) => left[i] !== right[i]);
		if (at !== undefined) throw new Error(`${name} differs:\n  ${left[at] ?? '(no entry)'}\n  ${right[at] ?? '(no entry)'}`);
		console.log(`${name}: ${a.equals(b) ? 'identical bytes' : 'same contents, compressed differently'}`);
	}
} catch (err) {
	console.error(`compare-packages: ${err.message}`);
	process.exit(1);
}
