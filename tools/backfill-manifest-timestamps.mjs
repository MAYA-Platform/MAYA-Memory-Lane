#!/usr/bin/env node
/**
 * Backfill registered-at timestamps into a library MANIFEST.
 *
 * Why: manifest rows written before 2026-12-14 carried no timestamp field, so
 * every reader that wanted to date a block had to open the block file. That is
 * a 3k-file read per request on a library this size — the exact shape that once
 * wedged the event loop for 141s on this HDD. This tool copies each block's
 * frontmatter `timestamp` onto its manifest row once, so readers stop touching
 * disk.
 *
 * Safety:
 *   - dry-run by default; pass --apply to write
 *   - backs the manifest up before writing
 *   - never invents a timestamp: a block with no frontmatter timestamp is left
 *     null and reported as undated (honest gap, not a guess)
 *   - does not touch shelves/, block files, or chain hashes; only manifest rows
 *
 * Usage:
 *   node tools/backfill-manifest-timestamps.mjs [--library <path>] [--apply]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLibrary, readBlock } from '../lib/memoryLaneCore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { apply: false, library: process.env.MEMORY_LANE_LIBRARY || null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') out.apply = true;
    else if (argv[i] === '--library') out.library = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const libraryPath = args.library || path.resolve(__dirname, '..', 'empty-library');

const lib = loadLibrary(libraryPath);
if (!lib.ok) {
  console.error(`Not a Memory Lane library: ${libraryPath}\n  ${lib.reason}`);
  process.exit(2);
}

const manifestPath = path.join(libraryPath, 'MANIFEST.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

let already = 0;
let filled = 0;
let undated = 0;
const undatedIds = [];

for (const row of manifest.blocks) {
  if (row.timestamp) {
    already++;
    continue;
  }
  const block = readBlock(lib, row.lib_id);
  const ts = block && block.present ? block.fields.timestamp || null : null;
  if (ts) {
    row.timestamp = ts;
    filled++;
  } else {
    undated++;
    if (undatedIds.length < 20) undatedIds.push(`${row.lib_id} ${row.block_id}`);
  }
}

console.log(`library:   ${libraryPath}`);
console.log(`rows:      ${manifest.blocks.length}`);
console.log(`already dated: ${already}`);
console.log(`to fill:       ${filled}`);
console.log(`undated (no frontmatter timestamp): ${undated}`);
if (undatedIds.length) console.log(`  e.g. ${undatedIds.join(', ')}`);
console.log(args.apply ? '\nmode:      APPLY' : '\nmode:      DRY RUN (pass --apply to write)');

if (!args.apply) process.exit(0);
if (filled === 0) {
  console.log('\nnothing to write');
  process.exit(0);
}

const backupPath = `${manifestPath}.before-timestamp-backfill-${new Date()
  .toISOString()
  .replace(/[:.]/g, '')}.bak`;
fs.copyFileSync(manifestPath, backupPath);
const tmpPath = `${manifestPath}.tmp`;
fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
fs.renameSync(tmpPath, manifestPath);

// Read back and prove the write landed for every row that was supposed to change.
const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const stillMissing = after.blocks.filter((r) => !r.timestamp).length;
console.log(`\nbackup:    ${backupPath}`);
console.log(`written:   ${after.blocks.filter((r) => r.timestamp).length}/${after.blocks.length} rows dated`);
console.log(`remaining undated: ${stillMissing}`);
process.exit(stillMissing === undated ? 0 : 1);
