#!/usr/bin/env node
/**
 * Memory Lane — core library reader.
 *
 * Reads a Memory Lane library from disk (files are the canonical truth) and
 * exposes the operations the Memory Lane UI needs:
 *
 *   - loadLibrary()        read MANIFEST.json + shelf manifests
 *   - readBlock()          read one block file (frontmatter + markdown)
 *   - verifyChain()        recompute SHA-256 per block and walk prev links
 *   - search()             full-text search across block bodies
 *   - resolveResume()      find the block(s) a resume phrase points at
 *   - exportLibrary()      deterministic JSON bundle of the whole library
 *
 * Zero dependencies. Files stay the source of truth; nothing here writes to
 * the library. The UI is a window over the files, never a replacement for
 * them — if the index dies, Memory Lane rebuilds everything from the chain.
 *
 * Search (v2, 2026-08-04): uses SQLite FTS5 (via built-in node:sqlite) for
 * BM25-ranked full-text search with prefix matching, stopword stripping and
 * quoted-phrase support. Falls back to the original substring scan when
 * node:sqlite is unavailable (Node < 22.5), so the library still works
 * everywhere — just with weaker search.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { graphSearch } from './graph.js';
import { captureLibrarySnapshot, captureLibrarySnapshotAsync } from './libraryFingerprint.js';

// FTS5 indexes are reused only while the indexed file bytes stay unchanged.
const FTS_CACHE = new WeakMap();

// Internal evidence identity travels with object spreads but is never JSON-serialized.
export const SEARCH_EVIDENCE = Symbol('search evidence');
export function evidenceIdentity(entry, block) {
  return { lib_id: entry.lib_id, block_id: entry.block_id, filePath: entry.filePath,
    lineage: entry.lineage, canonical_name: entry.canonical_name, manifest: entry.sha256,
    sha256: block.sha256 };
}

// At most one full async corpus snapshot is retained by an active search.
// Waiters hold only their arguments; each is captured afresh when admitted.
let searching = false;
const searchWaiters = [];
const MAX_WAITING_SEARCHES = 4;
function searchAbortError() {
  return Object.assign(new Error('Memory search cancelled.'), { code: 'ABORT_ERR' });
}

async function acquireSearch(signal) {
  if (signal?.aborted) throw searchAbortError();
  if (searching) {
    if (searchWaiters.length >= MAX_WAITING_SEARCHES) {
      throw Object.assign(new Error('Memory search is busy; retry shortly.'), { code: 'MEMORY_SEARCH_BUSY' });
    }
    await new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => { signal?.removeEventListener('abort', cancel); resolve(); }
      };
      const cancel = () => {
        const index = searchWaiters.indexOf(waiter);
        if (index !== -1) searchWaiters.splice(index, 1);
        reject(searchAbortError());
      };
      searchWaiters.push(waiter);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  else searching = true;
}
function releaseSearch() {
  const next = searchWaiters.shift();
  if (next) next.resolve();
  else searching = false;
}

// Common English stopwords — words that add no retrieval signal. Stripping
// them keeps the FTS query tight (AND-chaining content words is more precise
// than AND-chaining "the"/"did"/"my").
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while',
  'of', 'at', 'by', 'for', 'with', 'about', 'against', 'between', 'into',
  'through', 'during', 'before', 'after', 'above', 'below', 'to', 'from',
  'up', 'down', 'in', 'out', 'on', 'off', 'over', 'under', 'again', 'further',
  'once', 'here', 'there', 'all', 'any', 'both', 'each', 'few', 'more', 'most',
  'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so',
  'than', 'too', 'very', 'just', 'can', 'will', 'would', 'should', 'could',
  'may', 'might', 'must', 'shall', 'do', 'does', 'did', 'have', 'has', 'had',
  'been', 'being', 'am', 'is', 'are', 'was', 'were', 'be', 'get', 'got',
  'how', 'what', 'which', 'who', 'whom', 'whose', 'why', 'where', 'i', 'me',
  'my', 'we', 'us', 'our', 'you', 'your', 'they', 'them', 'their', 'he', 'him',
  'his', 'she', 'her', 'it', 'its', 'this', 'that', 'these', 'those', 'as',
  'didn', 'doesn', 'isn', 'wasn', 'weren', 'haven', 'hasn', 'hadn', 'wouldn',
  'couldn', 'shouldn', 'cant', 'cannot', 'wont', 'dont', 'im', 'ive', 'youre',
  's', 't', 'll', 're', 've', 'ok', 'okay', 'yeah', 'yes', 'sure', 'please',
  'thanks', 'thank', 'hi', 'hello', 'hey'
]);

// FTS5 treats these characters specially; tokens are sanitized to bare
// alphanumerics so user input can never break out of a MATCH expression.
const FTS_SPECIAL = /[^0-9A-Za-z]+/g;

function hasNodeSqlite() {
  return loadSqlite() !== null;
}

function loadSqlite() {
  // Node 22.5+ exposes node:sqlite synchronously via getBuiltinModule.
  // search() is synchronous, so this must be sync too.
  try {
    if (process.getBuiltinModule) {
      const mod = process.getBuiltinModule('node:sqlite');
      if (mod && typeof mod.DatabaseSync === 'function') return mod;
    }
  } catch {}
  return null;
}

/**
 * Tokenize a query into clean FTS terms: lowercase, split on non-alphanumeric,
 * drop stopwords and single characters, keep numbers (dates/years matter).
 * Returns an array of sanitized term strings.
 */
export function tokenizeQuery(query) {
  const raw = String(query || '').toLowerCase().split(FTS_SPECIAL).filter(Boolean);
  const seen = new Set();
  const terms = [];
  for (const t of raw) {
    const clean = t.replace(/[^0-9a-z]+/g, '');
    if (!clean || clean.length < 2) continue;          // drop 1-char noise
    if (STOPWORDS.has(clean)) continue;                 // drop stopwords
    if (seen.has(clean)) continue;                      // dedupe
    seen.add(clean);
    terms.push(clean);
  }
  return terms;
}

/**
 * Build (or fetch cached) FTS5 index for a library. The index is in-memory,
 * per-library, rebuilt when indexed bytes change, never persisted,
 * zero dependencies (node:sqlite is built into Node 22.5+).
 */
function getFtsIndex(library, snapshot) {
  const sqlite = loadSqlite();
  if (!sqlite) return null;
  const cached = FTS_CACHE.get(library);
  const { fingerprint, blocks } = snapshot || captureLibrarySnapshot(library);
  if (cached && cached.fingerprint === fingerprint) return cached;
  if (cached) { cached.db.close(); FTS_CACHE.delete(library); }

  const db = new sqlite.DatabaseSync(':memory:');
  db.exec(`
    CREATE VIRTUAL TABLE blocks_fts USING fts5(
      body,
      facts,
      block_id UNINDEXED,
      lib_id UNINDEXED,
      display UNINDEXED,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
  const insert = db.prepare(
    'INSERT INTO blocks_fts (body, facts, block_id, lib_id, display) VALUES (?, ?, ?, ?, ?)'
  );

  for (const entry of library.blocks) {
    const block = blocks.get(entry.lib_id);
    if (!block) continue;
    // U1 (2026-08-04): Fact-augmented key expansion (K = V + facts, per
    // LongMemEval paper). Extract the "## Extracted facts" section (if any)
    // into a separate FTS column so queries match against the high-signal
    // facts summary, not just the raw transcript. BM25 weighting below keeps
    // facts slightly preferred when both match.
    const facts = extractFactsSection(block.raw);
    // Index raw text + a weighted display line (block_id + canonical_name) so
    // identifier-ish queries match strongly.
    const display = [entry.block_id, entry.canonical_name, entry.lineage]
      .filter(Boolean).join(' ').toLowerCase();
    insert.run(block.raw, facts, entry.block_id, entry.lib_id, display);
  }

  const index = { db, fingerprint, select: db.prepare(
    'SELECT block_id, lib_id, bm25(blocks_fts, 3.0, 5.0, 1.0, 3.0) AS rank ' +
    'FROM blocks_fts WHERE blocks_fts MATCH ? ORDER BY rank LIMIT ?'
  ) };
  FTS_CACHE.set(library, index);
  return index;
}

/**
 * U1: Extract the "## Extracted facts" section from a block's raw markdown.
 * Returns the facts text (or empty string). Facts are the LLM-written summary
 * of durable info — indexing them as their own column gives query-time boost.
 */
export function extractFactsSection(raw) {
  const m = /## Extracted facts\s*\n([\s\S]*)$/i.exec(raw || '');
  if (!m) return '';
  return m[1]
    .split('\n')
    .map((l) => l.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * Build an FTS5 MATCH expression from a raw query string.
 * - quoted "exact phrase" segments become literal phrases
 * - bare terms get a prefix wildcard (term*) for morphological reach
 * - terms are OR-chained (recall-first; BM25 ranks the best block above the
 *   rest). Quoted phrases, when present, are AND-ed with the OR-term group so
 *   an explicit phrase still anchors the query.
 * Returns null when there is nothing searchable left.
 */
export function buildMatchExpression(query) {
  const q = String(query || '').trim();
  if (!q) return null;

  // Extract quoted phrases first.
  const phrases = [];
  const noPhrases = q.replace(/"([^"]+)"/g, (_, p) => {
    const terms = tokenizeQuery(p);
    if (terms.length) phrases.push(`"${terms.join(' ')}"`);
    return ' ';
  });

  const terms = tokenizeQuery(noPhrases).map((t) => `${t}*`);
  const orGroup = terms.length ? `(${terms.join(' OR ')})` : null;
  if (phrases.length && orGroup) return `${phrases.join(' AND ')} AND ${orGroup}`;
  if (phrases.length) return phrases.join(' AND ');
  if (orGroup) return orGroup;
  return null;
}

/** Find the first occurrence of any query term in raw text for the excerpt. */
export function findExcerpt(raw, query) {
  const terms = tokenizeQuery(query);
  const lower = raw.toLowerCase();
  let idx = -1;
  for (const t of terms) {
    const found = lower.indexOf(t);
    if (found !== -1 && (idx === -1 || found < idx)) idx = found;
  }
  if (idx === -1) return raw.slice(0, 200).replace(/\s+/g, ' ').trim();
  const start = Math.max(0, idx - 80);
  const end = Math.min(raw.length, idx + 120);
  let excerpt = raw.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) excerpt = '…' + excerpt;
  if (end < raw.length) excerpt = excerpt + '…';
  return excerpt;
}

// Hash agreement compares current file bytes with this manifest; it does not
// establish source truth, chain integrity, or manifest authenticity.
export function manifestHashStatus(entry, block) {
  const expected = entry.sha256;
  if (expected === undefined || expected === null) return 'missing';
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected)) return 'invalid';
  return block.sha256 === expected.toLowerCase() ? 'match' : 'mismatch';
}

/**
 * Search block bodies using FTS5 when available and substring fallback.
 * Matches include manifest_hash_status for their excerpt's file bytes.
 * `explain: true` adds bounded stream labels; labels describe retrieval,
 * not source truth, authorization, or proof that a result moved in rank.
 */
export function search(library, query, options = {}) {
  return searchWithSnapshot(library, query, options, null);
}

// Async consumers can read the same exact bytes concurrently. The synchronous
// API remains available for callers that need it, with unchanged freshness.
export async function searchAsync(library, query, options = {}) {
  const q = String(query || '').trim();
  if (!q) return search(library, query, options);
  await acquireSearch(options.signal);
  try {
    if (options.signal?.aborted) throw searchAbortError();
    const snapshot = await captureLibrarySnapshotAsync(library);
    if (options.signal?.aborted) throw searchAbortError();
    return searchWithSnapshot(library, query, options, snapshot);
  } finally {
    releaseSearch();
  }
}

function searchWithSnapshot(library, query, { limit = 25, infix = false, explain = false } = {}, existingSnapshot = null) {
  const q = String(query || '').trim();
  if (!q) return { query: query || '', count: 0, matches: [] };

  const matches = [];
  const byLib = new Map(library.blocks.map((b) => [b.lib_id, b]));
  const matchExpr = buildMatchExpression(q);

  // --- Primary path: FTS5 ---
  const snapshot = existingSnapshot || (matchExpr && loadSqlite() ? captureLibrarySnapshot(library) : null);
  const index = matchExpr ? getFtsIndex(library, snapshot) : null;
  if (index) {
    try {
      const rows = index.select.all(matchExpr, limit * 4);
      for (const row of rows) {
        const entry = byLib.get(Number(row.lib_id));
        if (!entry) continue;
        const block = snapshot.blocks.get(entry.lib_id);
        if (!block) continue;
        matches.push({
          lib_id: entry.lib_id,
          block_id: entry.block_id,
          display_name: entry.canonical_name || entry.block_id,
          lineage: entry.lineage || null,
          excerpt: findExcerpt(block.raw, q),
          manifest_hash_status: manifestHashStatus(entry, block),
          [SEARCH_EVIDENCE]: evidenceIdentity(entry, block),
          score: Number(row.rank),
          ...(explain === true ? { retrieval_reasons: ['fts'] } : {}),
        });
        if (matches.length >= limit) break;
      }
    } catch (err) {
      // FTS error (e.g. malformed expr) — fall through to substring.
      matches.length = 0;
    }
  }

  // --- Graph lane (HippoRAG-patterns-lite) + cross-boost fusion ---
  // The graph walk scores blocks by entity co-occurrence (bounded 2-hop,
  // IDF-weighted). Fusion is conservative, two moves:
  //   1. CROSS-BOOST: within the lexical top-10, blocks the graph also
  //      ranks in its top-10 move to the front (stable order kept). The
  //      candidate set never changes — the graph only re-sorts evidence
  //      lexical search already found. Measured on LongMemEval oracle:
  //      recall@5 61.08% -> 62.93%, recall@10 unchanged.
  //   2. APPEND: graph-only hits (blocks the graph surfaces but the words
  //      miss) go AFTER all lexical matches, filling thin result sets.
  let graphOnly = [];
  try {
    const graph = matches.length ? graphSearch(library, q, { limit: limit * 2, snapshot }) : null;
    if (graph && graph.count > 0) {
      const gTop = new Set(graph.matches.slice(0, 10).map((m) => m.lib_id));
      const head = matches.slice(0, 10);
      const boosted = head.filter((m) => gTop.has(m.lib_id));
      const plain = head.filter((m) => !gTop.has(m.lib_id));
      const tail = matches.slice(10);
      // Append graph-only hits after all lexical matches (thin-set fill).
      const present = new Set(matches.map((m) => m.lib_id));
      const entryByLib = new Map(library.blocks.map((b) => [b.lib_id, b]));
      const appended = [];
      for (const g of graph.matches) {
        if (present.has(g.lib_id)) continue;
        if (matches.length + appended.length >= limit) break;
        const entry = entryByLib.get(g.lib_id);
        if (!entry) continue;
        const block = snapshot ? snapshot.blocks.get(g.lib_id) : readBlock(library, g.lib_id);
        if (!block || (snapshot === null && !block.present)) continue;
        appended.push({
          lib_id: entry.lib_id,
          block_id: entry.block_id,
          display_name: entry.canonical_name || entry.block_id,
          lineage: entry.lineage || null,
          excerpt: findExcerpt(block.raw, q),
          manifest_hash_status: manifestHashStatus(entry, block),
          [SEARCH_EVIDENCE]: evidenceIdentity(entry, block),
          score: null,
          via: 'graph',
          ...(explain === true ? { retrieval_reasons: ['graph_suggestion'] } : {})
        });
        present.add(entry.lib_id);
      }
      matches.length = 0;
      matches.push(...boosted, ...plain, ...tail);
      if (infix === true) graphOnly = appended;
      else matches.push(...appended);
      if (explain === true) for (const match of boosted) match.retrieval_reasons.push('graph_cross_boost_group');
    }
  } catch {
    // Graph lane must never break lexical search — swallow and continue.
  }

  // --- Fallback / augmentation: substring scan ---
  // Default fallback is unchanged. Opt-in infix also fills spare result slots.
  if (matches.length === 0 || (infix === true && matches.length < limit)) {
    const ql = q.toLowerCase();
    const present = new Set(matches.map(match => match.lib_id));
    for (const entry of library.blocks) {
      if (present.has(entry.lib_id)) continue;
      const captured = snapshot && snapshot.blocks.get(entry.lib_id);
      const block = snapshot ? captured : readBlock(library, entry.lib_id);
      if (!block || (!snapshot && !block.present)) continue;
      const haystack = block.raw.toLowerCase();
      const idx = haystack.indexOf(ql);
      if (idx === -1) continue;
      const start = Math.max(0, idx - 80);
      const end = Math.min(block.raw.length, idx + q.length + 120);
      let excerpt = block.raw.slice(start, end).replace(/\s+/g, ' ').trim();
      if (start > 0) excerpt = '…' + excerpt;
      if (end < block.raw.length) excerpt = excerpt + '…';
      matches.push({
        lib_id: entry.lib_id,
        block_id: entry.block_id,
        display_name: entry.canonical_name || entry.block_id,
        lineage: entry.lineage || null,
        excerpt,
        manifest_hash_status: manifestHashStatus(entry, block),
        [SEARCH_EVIDENCE]: evidenceIdentity(entry, block),
        ...(explain === true ? { retrieval_reasons: ['substring'] } : {}),
      });
      if (matches.length >= limit) break;
    }
  }

  // Direct substring matches take priority over graph-only suggestions.
  const present = new Set(matches.map(match => match.lib_id));
  for (const match of graphOnly) {
    if (matches.length >= limit) break;
    if (!present.has(match.lib_id)) matches.push(match);
  }

  return { query: String(query), count: matches.length, matches };
}

/**
 * Parse the YAML frontmatter of a block file (the small subset of YAML the
 * library uses: flat `key: value` lines). Returns { fields, body, raw }.
 */
export function parseBlockFile(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return { fields: {}, body: text, raw: text };
  }
  const fields = {};
  const fm = match[1];
  for (const line of fm.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  return { fields, body: match[2].trim(), raw: text };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Load the library manifest. Returns null (with a reason) if the path does
 * not look like a Memory Lane library.
 */
export function loadLibrary(rootDir) {
  const manifestPath = path.join(rootDir, 'MANIFEST.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: `MANIFEST.json not found at ${manifestPath} — this folder is not a Memory Lane library yet. To bring an existing folder of notes (an Obsidian vault, a docs tree) into Memory Lane, run: node tools/import-vault.mjs "<your folder>" --library "${manifestPath.replace(/[\\/]MANIFEST\.json$/, '')}" — it creates the library and imports every markdown note as a searchable, chain-linked block. A Memory Lane library is its own folder with its own MANIFEST.json; an external vault is imported, not opened in place.` };
  }
  const manifest = readJsonSafe(manifestPath);
  if (!manifest || !Array.isArray(manifest.blocks)) {
    return { ok: false, reason: 'MANIFEST.json is missing a blocks array' };
  }
  // Enrich each manifest entry with the on-disk filename it should map to.
  const blocks = manifest.blocks.map((b) => {
    const shelf = b.shelf || shelfFor(b.lib_id);
    const filename = b.filename || `block-${String(b.lib_id).padStart(3, '0')}.md`;
    return {
      ...b,
      shelf: shelf,
      filename: filename,
      filePath: path.join(rootDir, 'shelves', shelf, filename)
    };
  });
  return {
    ok: true,
    rootDir,
    manifest,
    blocks,
    totalBlocks: manifest.total_blocks ?? blocks.length,
    totalShelves: manifest.total_shelves ?? 0,
    updated: manifest.updated ?? null,
    version: manifest.version ?? null,
    schemaVersion: manifest.schema_version ?? null
  };
}

/** Default shelf assignment when a manifest entry lacks one. */
function shelfFor(libId) {
  const shelfNum = Math.floor((libId - 1) / 6) + 1;
  return `shelf-${String(shelfNum).padStart(3, '0')}`;
}

/**
 * Read a single block file by lib_id. Returns the parsed block with its
 * computed on-disk SHA-256, or null if the file is missing.
 */
export function readBlock(library, libId) {
  const entry = library.blocks.find((b) => b.lib_id === Number(libId));
  if (!entry) return null;
  if (!fs.existsSync(entry.filePath)) {
    return { ...entry, present: false, reason: `missing: ${entry.filePath}` };
  }
  const content = fs.readFileSync(entry.filePath);
  const text = content.toString('utf8');
  const { fields, body, raw } = parseBlockFile(text);
  return {
    ...entry,
    present: true,
    fields,
    body,
    raw,
    sha256: sha256(content),
    bytes: content.length
  };
}

/**
 * Verify the SHA-256 chain across the whole library.
 *
 * For every block entry: recompute the hash of the on-disk file and compare
 * with the manifest's recorded sha256. Then walk prev_block_id links and
 * confirm each previous block's hash matches the recorded prev_sha256 where
 * present. Returns a per-block status array plus an overall verdict and the
 * length of the verified run.
 */
export function verifyChain(library) {
  const byLib = new Map(library.blocks.map((b) => [b.lib_id, b]));
  const byBlockId = new Map();
  for (const b of library.blocks) {
    if (b.block_id) byBlockId.set(b.block_id, b);
    if (b.canonical_name && !byBlockId.has(b.canonical_name)) byBlockId.set(b.canonical_name, b);
  }
  const results = [];
  let verifiedRun = 0;

  for (const entry of library.blocks) {
    const block = readBlock(library, entry.lib_id);
    const hashMatch = block && block.present && block.sha256 === entry.sha256;
    let prevOk = null;
    let prevBlock = null;

    if (entry.prev_block_id) {
      prevBlock = byBlockId.get(entry.prev_block_id) || byLib.get(entry.prev_block_id) || null;
      if (!prevBlock) {
        prevOk = { status: 'missing', detail: `prev ${entry.prev_block_id} not in manifest` };
      } else if (entry.prev_sha256) {
        const prevFile = readBlock(library, prevBlock.lib_id);
        prevOk = prevFile && prevFile.present && prevFile.sha256 === entry.prev_sha256
          ? { status: 'ok' }
          : { status: 'mismatch', expected: entry.prev_sha256, actual: prevFile ? prevFile.sha256 : null };
      } else {
        prevOk = { status: 'unchecked', detail: 'no prev_sha256 recorded' };
      }
    } else if (entry.prev_sha256) {
      // A digest alone cannot identify which record should be compared.
      prevOk = { status: 'unchecked', detail: 'predecessor hash recorded without predecessor ID' };
    }

    const ok = hashMatch && (prevOk === null || prevOk.status === 'ok');
    let status;
    if (ok) {
      status = 'ok';
      verifiedRun += 1;
    } else if (hashMatch && prevOk && prevOk.status === 'unchecked') {
      status = 'unchecked'; // link exists by ID but no recorded hash to compare
    } else {
      status = hashMatch ? 'link_issue' : 'hash_mismatch';
    }
    results.push({
      lib_id: entry.lib_id,
      block_id: entry.block_id,
      lineage: entry.lineage || null,
      shelf: entry.shelf,
      status,
      recordedSha: entry.sha256,
      computedSha: block ? block.sha256 : null,
      present: block ? block.present : false,
      prevBlockId: entry.prev_block_id || null,
      prevCheck: prevOk
    });
  }

  const total = results.length;
  const okCount = results.filter((r) => r.status === 'ok').length;
  const hardIssues = results.filter((r) => r.status !== 'ok' && r.status !== 'unchecked').length;
  const unchecked = results.filter((r) => r.status === 'unchecked').length;
  const issues = total - okCount;
  // An empty library is vacuously intact: nothing to verify, nothing broken.
  const intact = okCount === total;
  // Three-state verdict: green (intact),
  // blue (unverifiable links), red (corruption or missing chain entries).
  let status = 'intact';
  if (!intact) status = hardIssues > 0 ? 'issues' : 'unchecked';
  return {
    intact,
    total,
    okCount,
    issues,
    hardIssues,
    unchecked,
    verifiedRun,
    status,
    blocks: results
  };
}

/**
 * Resolve a resume phrase to the block(s) it points at. Tries exact block_id
 * first, then canonical_name, then a case-insensitive substring match across
 * block_id, display_name, and canonical_name.
 */
export function resolveResume(library, phrase) {
  const p = String(phrase || '').trim();
  if (!p) return { found: false, phrase: '', matches: [] };
  const norm = p.toLowerCase();

  const exact = library.blocks.filter(
    (b) => b.block_id === p || b.canonical_name === p || `block ${b.lib_id}` === p.toLowerCase()
  );
  if (exact.length > 0) {
    return { found: true, phrase, matches: exact.map((b) => b.lib_id), blocks: exact };
  }

  const matches = library.blocks.filter(
    (b) =>
      (b.block_id || '').toLowerCase().includes(norm) ||
      (b.canonical_name || '').toLowerCase().includes(norm) ||
      (b.lineage || '').toLowerCase().includes(norm)
  );
  // Preserve literal phrase matching first. For natural requests, resolve only
  // complete explicitly named identifiers; never guess an unknown reference.
  if (matches.length === 0) {
    const names = [...norm.matchAll(/\bcb_[a-z0-9_-]+/g)].map((m) => m[0]);
    const numbers = [...norm.matchAll(/\bblock\s+(\d+)\b(?![\w-]|\.\d)/g)].map((m) => Number(m[1]));
    const requested = [
      ...names.map((name) => library.blocks.filter((b) =>
        (b.block_id || '').toLowerCase() === name || (b.canonical_name || '').toLowerCase() === name)),
      ...numbers.map((number) => library.blocks.filter((b) => b.lib_id === number)),
    ];
    if (requested.length && requested.every((group) => group.length)) {
      const selected = new Set(requested.flat());
      const blocks = library.blocks.filter((b) => selected.has(b));
      return { found: true, phrase, matches: blocks.map((b) => b.lib_id), blocks };
    }
  }
  return {
    found: matches.length > 0,
    phrase,
    matches: matches.map((b) => b.lib_id),
    blocks: matches
  };
}

/**
 * Deterministic JSON export of the whole library: manifest summary plus every
 * block (fields, body, recorded + computed hash). Sorted by lib_id so the
 * output is byte-stable across runs.
 */
export function exportLibrary(library) {
  const blocks = library.blocks
    .slice()
    .sort((a, b) => a.lib_id - b.lib_id)
    .map((entry) => {
      const block = readBlock(library, entry.lib_id);
      return {
        lib_id: entry.lib_id,
        block_id: entry.block_id,
        canonical_name: entry.canonical_name || null,
        lineage: entry.lineage || null,
        shelf: entry.shelf,
        status: entry.status || 'active',
        prev_block_id: entry.prev_block_id || null,
        recorded_sha256: entry.sha256 || null,
        computed_sha256: block && block.present ? block.sha256 : null,
        present: block ? block.present : false,
        fields: block ? block.fields : {},
        body: block && block.present ? block.body : null
      };
    });
  return {
    library: {
      version: library.version,
      schemaVersion: library.schemaVersion,
      totalBlocks: library.totalBlocks,
      totalShelves: library.totalShelves,
      updated: library.updated
    },
    exportedAt: new Date().toISOString(),
    blockCount: blocks.length,
    blocks
  };
}

/**
 * --- Write path (v3, 2026-08-05) ---
 *
 * The read-only library grows up: createBlockText() + appendBlock() seal a
 * new block onto the chain with the exact registrar semantics used by the
 * continuity library:
 *
 *   - lib_id = max(existing lib_id) + 1   (never total_blocks + 1)
 *   - prev_block_id / prev_sha256 link to the current tail block
 *   - 6 blocks per shelf, shelf-NNN layout, block-NNN.md filenames
 *   - master MANIFEST.json + per-shelf shelf-manifest.json both updated
 *   - same-content dedup (identical sha256 is skipped, not duplicated)
 *
 * The chain stays tamper-evident: every new block records the hash of its
 * predecessor, so verifyChain() walks the whole linked list exactly as it
 * does for hand-sealed blocks. Files remain the source of truth.
 */

/**
 * Build the markdown text of a block file (frontmatter + body + facts).
 * Mirrors the sample-library format so hand-sealed and auto-sealed blocks
 * are indistinguishable on disk.
 */
export function createBlockText({
  blockId,
  displayName,
  blockNumber,
  status = 'active',
  timestamp,
  previousBlock = 'none',
  title,
  body = '',
  facts = [],
  source = null
} = {}) {
  const ts = timestamp || new Date().toISOString();
  const factsSection = facts.length
    ? `\n## Extracted facts\n${facts.map((f) => `- ${f}`).join('\n')}\n`
    : '';
  const sourceSection = source ? `\n*Source: ${source}*\n` : '';
  const clean = (s) => String(s || '').replace(/"/g, "'").trim();
  return [
    '---',
    'artifact_type: memory_block',
    `block_id: ${clean(blockId)}`,
    `display_name: "${clean(displayName)}"`,
    `block_number: ${blockNumber}`,
    `status: ${status}`,
    `timestamp: "${ts}"`,
    `previous_block: ${clean(previousBlock)}`,
    '---',
    '',
    `# ${clean(title) || 'Memory block'}`,
    '',
    String(body).trim(),
    sourceSection.trim(),
    factsSection.trim(),
    ''
  ].filter((l, i, a) => !(i > 0 && l === '' && a[i - 1] === '')).join('\n') + '\n';
}

/**
 * Append a new block onto the library chain. Reads the current manifest,
 * allocates max(lib_id)+1, links to the tail block, writes the file to its
 * shelf, then updates the shelf manifest and the master manifest.
 *
 * Returns { ok, lib_id, block_id, sha256, prev_block_id, prev_sha256,
 * skipped } — skipped=true when identical content is already registered.
 */
export function appendBlock(rootDir, opts = {}) {
  const {
    title = 'Memory block',
    body = '',
    facts = [],
    source = null,
    lineage = 'auto',
    displayName = null,
    status = 'active',
    timestamp = null
  } = opts;

  const manifestPath = path.join(rootDir, 'MANIFEST.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: `MANIFEST.json not found at ${manifestPath}` };
  }
  const manifest = readJsonSafe(manifestPath);
  if (!manifest || !Array.isArray(manifest.blocks)) {
    return { ok: false, reason: 'MANIFEST.json is missing a blocks array' };
  }

  // Allocate next lib_id — max+1, never count+1 (registrar bugfix 2026-08-05).
  const existingIds = manifest.blocks.map((b) => Number(b.lib_id) || 0);
  const libId = existingIds.length ? Math.max(...existingIds) + 1 : 1;

  // Link to the current tail block (last entry in manifest order).
  const tail = manifest.blocks.length ? manifest.blocks[manifest.blocks.length - 1] : null;
  const prevBlockId = tail ? tail.block_id : null;
  const prevSha256 = tail ? tail.sha256 : null;

  const canonical = `cb_${String(lineage).replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}_${String(libId).padStart(3, '0')}`;
  const blockId = canonical;
  const ts = timestamp || new Date().toISOString();
  // Dedup key: stable content fingerprint EXCLUDING both the live timestamp
  // AND the extracted facts (LLM extraction is non-deterministic, so facts
  // must never gate dedup). Same raw input -> same key -> skipped.
  const dedupKey = sha256(JSON.stringify({ title, body, source, lineage }));
  const text = createBlockText({
    blockId,
    displayName: displayName || title,
    blockNumber: libId,
    status,
    timestamp: ts,
    previousBlock: prevBlockId || 'none',
    title,
    body,
    facts,
    source
  });
  const sha = sha256(text);

  // Same-content dedup: identical dedup_key (or legacy sha256 for blocks
  // sealed before dedup_key existed) already registered -> skip.
  for (const b of manifest.blocks) {
    if ((b.dedup_key && b.dedup_key === dedupKey) || b.sha256 === sha) {
      return { ok: true, skipped: true, lib_id: b.lib_id, block_id: b.block_id, sha256: sha };
    }
  }

  // Shelf layout: 6 blocks per shelf.
  const shelfNum = Math.floor((libId - 1) / 6) + 1;
  const shelfPos = ((libId - 1) % 6) + 1;
  const shelf = `shelf-${String(shelfNum).padStart(3, '0')}`;
  const filename = `block-${String(libId).padStart(3, '0')}.md`;
  const shelfDir = path.join(rootDir, 'shelves', shelf);
  fs.mkdirSync(shelfDir, { recursive: true });
  fs.writeFileSync(path.join(shelfDir, filename), text, 'utf8');

  const entry = {
    lib_id: libId,
    canonical_name: canonical,
    shelf,
    position: shelfPos,
    block_id: canonical,
    lineage,
    volume: 'volume-memory-layer',
    status,
    revision_version: '0.1',
    sha256: sha,
    dedup_key: dedupKey,
    prev_block_id: prevBlockId,
    prev_sha256: prevSha256,
    supersedes_id: null,
    superseded_by_id: null,
    filename
  };

  // --- Update shelf manifest ---
  const smfPath = path.join(shelfDir, 'shelf-manifest.json');
  const smf = readJsonSafe(smfPath) || { shelf_id: shelf, block_count: 0, block_range: '', blocks: [] };
  smf.blocks.push(entry);
  smf.block_count = smf.blocks.length;
  const first = smf.blocks[0].lib_id;
  const last = smf.blocks[smf.blocks.length - 1].lib_id;
  smf.block_range = `blocks ${String(first).padStart(3, '0')}-${String(last).padStart(3, '0')}`;
  fs.writeFileSync(smfPath, JSON.stringify(smf, null, 2) + '\n', 'utf8');

  // --- Update master manifest ---
  manifest.blocks.push(entry);
  manifest.total_blocks = libId;
  manifest.total_shelves = Math.max(Number(manifest.total_shelves) || 0, shelfNum);
  manifest.updated = ts;
  if (!Array.isArray(manifest.shelves)) manifest.shelves = [];
  if (!manifest.shelves.includes(shelf)) manifest.shelves.push(shelf);
  if (manifest.lineages && !Array.isArray(manifest.lineages)) manifest.lineages = [];
  if (manifest.lineages && !manifest.lineages.includes(lineage)) manifest.lineages.push(lineage);
  if (!Array.isArray(manifest.volumes)) manifest.volumes = [];
  if (!manifest.volumes.includes('volume-memory-layer')) manifest.volumes.push('volume-memory-layer');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return {
    ok: true,
    skipped: false,
    lib_id: libId,
    block_id: canonical,
    shelf,
    filename,
    sha256: sha,
    prev_block_id: prevBlockId,
    prev_sha256: prevSha256
  };
}

/**
 * Library statistics for the UI header: block count, shelf count, lineage
 * count, first/last block numbers, intact status.
 */
export function libraryStats(library) {
  const chain = verifyChain(library);
  const lineages = new Set(library.blocks.map((b) => b.lineage).filter(Boolean));
  const libIds = library.blocks.map((b) => b.lib_id).sort((a, b) => a - b);
  return {
    totalBlocks: library.blocks.length,
    totalShelves: library.totalShelves || new Set(library.blocks.map((b) => b.shelf)).size,
    lineageCount: lineages.size,
    firstBlock: libIds.length ? libIds[0] : null,
    lastBlock: libIds.length ? libIds[libIds.length - 1] : null,
    chainIntact: chain.intact,
    issues: chain.issues,
    okCount: chain.okCount
  };
}
