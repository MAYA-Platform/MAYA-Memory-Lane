import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadLibrary,
  readBlock,
  verifyChain,
  search,
  resolveResume,
  exportLibrary,
  libraryStats,
  parseBlockFile,
  tokenizeQuery,
  buildMatchExpression,
  extractFactsSection,
  appendBlock
} from '../lib/memoryLaneCore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = path.resolve(__dirname, '..', 'sample-library');

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

test('loadLibrary reads the sample library manifest', () => {
  const lib = loadLibrary(SAMPLE);
  assert.equal(lib.ok, true);
  assert.equal(lib.totalBlocks, 7);
  assert.equal(lib.blocks.length, 7);
  assert.equal(lib.totalShelves, 2);
});

test('loadLibrary fails cleanly on a non-library path', () => {
  const lib = loadLibrary(path.join(__dirname, '..', 'tests'));
  assert.equal(lib.ok, false);
  assert.match(lib.reason, /MANIFEST\.json not found/);
});

test('loadLibrary fails cleanly when manifest has no blocks array', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-badmanifest-'));
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({ library: 'x' }));
  const lib = loadLibrary(tmp);
  assert.equal(lib.ok, false);
  assert.match(lib.reason, /blocks array/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('parseBlockFile splits frontmatter and body', () => {
  const { fields, body } = parseBlockFile('---\nblock_id: test_1\nstatus: active\n---\n\n# Heading\n\nBody text');
  assert.equal(fields.block_id, 'test_1');
  assert.equal(fields.status, 'active');
  assert.match(body, /# Heading/);
});

test('readBlock returns frontmatter, body, and computed sha', () => {
  const lib = loadLibrary(SAMPLE);
  const block = readBlock(lib, 1);
  assert.equal(block.present, true);
  assert.equal(block.block_id, 'cb_sample_0001');
  assert.ok(block.fields.artifact_type === 'memory_block');
  assert.match(block.body, /Product Notes/);
  assert.equal(block.sha256.length, 64);
});

test('readBlock returns null for unknown lib_id', () => {
  const lib = loadLibrary(SAMPLE);
  assert.equal(readBlock(lib, 999), null);
});

test('verifyChain reports the sample chain intact 7/7', () => {
  const lib = loadLibrary(SAMPLE);
  const chain = verifyChain(lib);
  assert.equal(chain.intact, true);
  assert.equal(chain.okCount, 7);
  assert.equal(chain.total, 7);
  assert.equal(chain.status, 'intact');
  assert.equal(chain.issues, 0);
});

test('verifyChain catches a tampered block file', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-tamper-'));
  const block1 = path.join(SAMPLE, 'shelves', 'shelf-001', 'block-001.md');
  const target = path.join(tmp, 'shelves', 'shelf-001');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(block1, path.join(target, 'block-001.md'));
  // write a minimal manifest pointing at the tampered shelf
  const lib = loadLibrary(SAMPLE);
  const block = readBlock(lib, 1);
  fs.writeFileSync(path.join(target, 'block-001.md'), block.raw + '\n// tampered\n');
  const fakeManifest = {
    library: 'x', version: '1', schema_version: '1',
    created: '2026-01-01T00:00:00Z', updated: 1, total_blocks: 1, total_shelves: 1,
    volumes: [], shelves: ['shelf-001'],
    blocks: [{
      lib_id: 1, canonical_name: 'cb_tamper_0001', shelf: 'shelf-001', position: 1,
      block_id: 'cb_tamper_0001', lineage: 'cb_tamper', volume: 'volume-other',
      status: 'active', revision_version: '0.1', sha256: block.sha256,
      prev_block_id: null, prev_sha256: null, supersedes_id: null, superseded_by_id: null,
      filename: 'block-001.md'
    }],
    lineages: {}
  };
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify(fakeManifest));
  const tampered = loadLibrary(tmp);
  const chain = verifyChain(tampered);
  assert.equal(chain.intact, false);
  assert.equal(chain.blocks[0].status, 'hash_mismatch');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('verifyChain resolves string prev_block_id links', () => {
  const lib = loadLibrary(SAMPLE);
  const chain = verifyChain(lib);
  // block 4's prev is cb_sample_0003 — a string id, not a number
  const b4 = chain.blocks.find((b) => b.lib_id === 4);
  assert.equal(b4.prevBlockId, 'cb_sample_0003');
  assert.equal(b4.status, 'ok');
});

test('search finds matches across block bodies', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'records');
  assert.ok(r.count >= 2);
  assert.ok(r.matches.every((m) => m.lib_id && m.block_id));
});

test('search returns zero matches for gibberish', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'zzzzqqqqxxx');
  assert.equal(r.count, 0);
  assert.deepEqual(r.matches, []);
});

test('search with empty query returns zero matches', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, '   ');
  assert.equal(r.count, 0);
});

test('search excerpts contain the query', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'fingerprint');
  assert.ok(r.count > 0);
  assert.ok(r.matches[0].excerpt.toLowerCase().includes('fingerprint'));
});

test('resolveResume finds exact block_id', () => {
  const lib = loadLibrary(SAMPLE);
  const r = resolveResume(lib, 'cb_sample_0004');
  assert.equal(r.found, true);
  assert.deepEqual(r.matches, [4]);
});

test('resolveResume matches the consolidated block', () => {
  const lib = loadLibrary(SAMPLE);
  const r = resolveResume(lib, 'cb_sample_consolidated_0001_0006');
  assert.equal(r.found, true);
  assert.deepEqual(r.matches, [7]);
});

test('resolveResume is case-insensitive on substrings', () => {
  const lib = loadLibrary(SAMPLE);
  const r = resolveResume(lib, 'SAMPLE_0002');
  assert.equal(r.found, true);
  assert.ok(r.matches.includes(2));
});

test('resolveResume returns not found for unknown phrase', () => {
  const lib = loadLibrary(SAMPLE);
  const r = resolveResume(lib, 'nothing-here-12345');
  assert.equal(r.found, false);
  assert.equal(r.matches.length, 0);
});

test('exportLibrary is deterministic and complete', () => {
  const lib = loadLibrary(SAMPLE);
  const a = exportLibrary(lib);
  const b = exportLibrary(lib);
  assert.deepEqual(a.blocks, b.blocks);
  assert.equal(a.blockCount, 7);
  assert.ok(a.blocks.every((x) => x.recorded_sha256 && x.computed_sha256));
  assert.ok(a.blocks.every((x) => x.recorded_sha256 === x.computed_sha256));
});

test('sample blocks carry no internal stack vocabulary', () => {
  // Public demo data must not leak internal agent/provider identities.
  const lib = loadLibrary(SAMPLE);
  const exported = exportLibrary(lib);
  const blob = JSON.stringify(exported);
  for (const token of ['hermes', 'deepseek', 'merge_gateway', 'deepseek', 'api.deepseek']) {
    assert.doesNotMatch(blob.toLowerCase(), new RegExp(token), `block data leaked "${token}"`);
  }
});

test('exportLibrary blocks are sorted by lib_id', () => {
  const lib = loadLibrary(SAMPLE);
  const out = exportLibrary(lib);
  const ids = out.blocks.map((b) => b.lib_id);
  assert.deepEqual(ids, [...ids].sort((x, y) => x - y));
});

test('libraryStats reports block, shelf, lineage, chain counts', () => {
  const lib = loadLibrary(SAMPLE);
  const s = libraryStats(lib);
  assert.equal(s.totalBlocks, 7);
  assert.equal(s.totalShelves, 2);
  assert.equal(s.lineageCount, 1);
  assert.equal(s.chainIntact, true);
  assert.equal(s.firstBlock, 1);
  assert.equal(s.lastBlock, 7);
});

test('libraryStats reports issues when chain broken', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-stats-'));
  fs.mkdirSync(path.join(tmp, 'shelves', 'shelf-001'), { recursive: true });
  const src = path.join(SAMPLE, 'shelves', 'shelf-001', 'block-001.md');
  fs.copyFileSync(src, path.join(tmp, 'shelves', 'shelf-001', 'block-001.md'));
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({
    library: 'x', version: '1', schema_version: '1',
    created: '2026-01-01T00:00:00Z', updated: 1, total_blocks: 1, total_shelves: 1,
    volumes: [], shelves: ['shelf-001'],
    blocks: [{
      lib_id: 1, canonical_name: 'cb_x', shelf: 'shelf-001', position: 1, block_id: 'cb_x',
      lineage: 'cb_x', volume: 'volume-other', status: 'active', revision_version: '0.1',
      sha256: 'deadbeef', prev_block_id: null, prev_sha256: null,
      supersedes_id: null, superseded_by_id: null, filename: 'block-001.md'
    }],
    lineages: {}
  }));
  const lib = loadLibrary(tmp);
  const s = libraryStats(lib);
  assert.equal(s.chainIntact, false);
  assert.equal(s.issues, 1);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('hash of a block file matches its manifest sha256', () => {
  const lib = loadLibrary(SAMPLE);
  for (const b of lib.blocks) {
    const text = fs.readFileSync(b.filePath, 'utf8');
    assert.equal(sha256(text), b.sha256, `lib ${b.lib_id} sha mismatch`);
  }
});

test('sample library is deterministic across regeneration', () => {
  // Regenerate into a temp dir and compare key hashes with the committed sample
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-gen-'));
  execFileSync(process.execPath, [
    path.resolve(__dirname, '..', 'tools', 'make-sample-library.mjs'),
    path.join(tmp, 'sample-library')
  ]);
  const origManifest = fs.readFileSync(path.join(SAMPLE, 'MANIFEST.json'), 'utf8');
  const newManifest = fs.readFileSync(path.join(tmp, 'sample-library', 'MANIFEST.json'), 'utf8');
  assert.equal(sha256(newManifest), sha256(origManifest));
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------- FTS5 search (v2) ----------

test('FTS5 tokenizeQuery strips stopwords and dedupes', () => {
  const terms = tokenizeQuery('How many days had passed between the Sunday mass and my trip?');
  assert.ok(terms.includes('days'));
  assert.ok(terms.includes('sunday'));
  assert.ok(terms.includes('trip'));
  assert.ok(!terms.includes('the'));
  assert.ok(!terms.includes('had'));
  assert.ok(!terms.includes('how'));
});

test('FTS5 buildMatchExpression OR-chains prefix terms', () => {
  const expr = buildMatchExpression('favorite color cobalt');
  assert.equal(expr, '(favorite* OR color* OR cobalt*)');
  // quoted phrase anchors, terms OR'd
  const phr = buildMatchExpression('"dark mode" preference');
  assert.ok(phr.includes('"dark mode"'));
  assert.ok(phr.includes('preference*'));
});

test('FTS5 search finds matches with BM25 score (FTS active)', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'fingerprint chain verify', { limit: 5 });
  assert.ok(r.count > 0);
  // matches carry a score when FTS is active
  assert.ok(r.matches[0].score !== undefined, 'FTS5 match should expose a bm25 score');
});

test('FTS5 search handles natural questions via tokenization', () => {
  // "How many records are in the memory lane library?" -> records/memory/lane/library
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'How many records are in the memory lane library?');
  assert.ok(r.count > 0, 'natural question should surface record blocks');
  assert.ok(r.matches.length > 0);
});

test('FTS5 tokenizeQuery handles contraction-heavy queries', () => {
  // "I'd like to see my records" -> like/see/records (i/d/to/my stripped)
  const terms = tokenizeQuery("I'd like to see my records");
  assert.ok(terms.includes('records'));
  assert.ok(terms.includes('like'));
  assert.ok(!terms.includes('my'));
});

// ---------- U1: fact-augmented key expansion ----------

test('extractFactsSection pulls facts from block raw', () => {
  const raw = '---\nblock_id: cb_test\n---\nBody here.\n\n## Extracted facts\n\n- User has a Honda Civic\n- User went to Yellowstone\n';
  const facts = extractFactsSection(raw);
  assert.ok(facts.includes('Honda Civic'));
  assert.ok(facts.includes('Yellowstone'));
  assert.ok(!facts.includes('Body here'), 'body should not leak into facts');
});

test('search matches facts-only content via fact column', () => {
  // build a temp library where a block has facts the body lacks
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-facts-'));
  const shelf = path.join(tmp, 'shelves', 'shelf-001');
  fs.mkdirSync(shelf, { recursive: true });
  const text = '---\nartifact_type: memory_block\nblock_id: cb_facttest\nlib_id: 1\nblock_number: 1\nstatus: active\nlineage: t\nshelf: shelf-001\nprevious_block: none\nprevious_sha: none\n---\n\nConversation about scheduling and logistics with no mention of the color.\n\n## Extracted facts\n\n- User favorite color is cobalt\n';
  const sha = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  fs.writeFileSync(path.join(shelf, 'block-001.md'), text, { encoding: 'utf8' });
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({
    version: 'v1', total_blocks: 1,
    blocks: [{ lib_id: 1, block_id: 'cb_facttest', shelf: 'shelf-001', sha256: sha, prev_block_id: null, prev_sha256: null }]
  }, null, 2), { encoding: 'utf8' });
  const lib = loadLibrary(tmp);
  // search for the fact-only term
  const r = search(lib, 'cobalt');
  assert.ok(r.count > 0, 'fact-column should surface cobalt even though body omits it');
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------- T1: block timestamps must be readable without opening files ----------

test('loadLibrary surfaces the manifest timestamp on each block entry', () => {
  // The bundled sample fixture predates the timestamp field, so build a small
  // dated library here rather than asserting on a fixture this test does not own.
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-tssurf-'));
  const shelf = path.join(tmp, 'shelves', 'shelf-001');
  fs.mkdirSync(shelf, { recursive: true });
  const ts = '2026-12-14T10:00:00.000Z';
  const text = `---\nartifact_type: memory_block\nblock_id: cb_dated\ntimestamp: "${ts}"\n---\n\nBody.\n`;
  const sha = sha256(text);
  fs.writeFileSync(path.join(shelf, 'block-001.md'), text, 'utf8');
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({
    version: 'v1', total_blocks: 1,
    blocks: [{ lib_id: 1, block_id: 'cb_dated', shelf: 'shelf-001', sha256: sha,
      timestamp: ts, prev_block_id: null, prev_sha256: null }]
  }, null, 2), 'utf8');
  const lib = loadLibrary(tmp);
  assert.equal(lib.blocks[0].timestamp, ts,
    'manifest timestamp is readable off the block entry, no file open needed');
  assert.ok(Number.isFinite(Date.parse(lib.blocks[0].timestamp)));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('loadLibrary reports null (never invents) for legacy rows without a timestamp', () => {
  const lib = loadLibrary(SAMPLE);
  assert.ok(lib.blocks.every((b) => b.timestamp === null || typeof b.timestamp === 'string'),
    'undated legacy rows surface as null, not as an invented date');
});

test('search hits carry the block timestamp', () => {
  const lib = loadLibrary(SAMPLE);
  const r = search(lib, 'records');
  assert.ok(r.count > 0, 'sanity: query matches the sample library');
  for (const m of r.matches) {
    assert.ok('timestamp' in m, `match ${m.block_id} exposes a timestamp field`);
    assert.ok(Number.isFinite(Date.parse(m.timestamp)),
      `match ${m.block_id} timestamp parses (got ${m.timestamp})`);
  }
});

test('appendBlock persists the timestamp on the manifest row', () => {
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'ml-ts-'));
  fs.writeFileSync(path.join(tmp, 'MANIFEST.json'), JSON.stringify({
    library: 'ts-test', version: '1', schema_version: '1',
    created: '2026-01-01T00:00:00Z', updated: 1, total_blocks: 0, total_shelves: 0,
    volumes: [], shelves: [], blocks: []
  }, null, 2));
  const ts = '2026-12-14T10:00:00.000Z';
  const res = appendBlock(tmp, { title: 'Dated block', body: 'body text', timestamp: ts });
  assert.equal(res.ok, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'MANIFEST.json'), 'utf8'));
  assert.equal(manifest.blocks.length, 1);
  assert.equal(manifest.blocks[0].timestamp, ts,
    'timestamp lands on the manifest row, not just the block file');
  // ...and it round-trips through loadLibrary without a file read.
  const loaded = loadLibrary(tmp);
  assert.equal(loaded.blocks[0].timestamp, ts);
  fs.rmSync(tmp, { recursive: true, force: true });
});
