#!/usr/bin/env node

// Resumably fetches Flora of Australia prose descriptions from the public
// ALA Profiles API (CC BY 4.0) for APC taxa in ausflora-data/apc-taxonomy.json.
//
// Endpoint:
//   https://profiles.ala.org.au/opus/foa/profile/<scientificName>/json
//
// Usage:
//   node scripts/fetch-foa-descriptions.js --limit 50
//   node scripts/fetch-foa-descriptions.js --concurrency 6
//   node scripts/fetch-foa-descriptions.js --ranks SPECIES,SUBSPECIES,VARIETY,FORM
//   node scripts/fetch-foa-descriptions.js --retry-missing
//   node scripts/fetch-foa-descriptions.js --refresh

const fs = require('fs').promises;
const path = require('path');

const FOA_PROFILE_BASE = 'https://profiles.ala.org.au/opus/foa/profile';
const DEFAULT_RANKS = ['SPECIES', 'SUBSPECIES', 'VARIETY', 'FORM', 'GENUS', 'FAMILY'];
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 12;
const SAVE_INTERVAL = 100;

const root = path.resolve(__dirname, '..');
const apcPath = path.join(root, 'ausflora-data', 'apc-taxonomy.json');
const outPath = path.join(root, 'ausflora-data', 'foa-descriptions.json');

// Map Flora of Australia profile attribute titles to compact output fields.
const ATTRIBUTE_MAP = new Map([
  ['description', 'description'],
  ['diagnostic features', 'diagnostic'],
  ['habitat', 'habitat'],
  ['distribution', 'distribution'],
  ['phenology', 'phenology'],
  ['notes', 'notes'],
  ['source', 'source']
]);

function parseArgs(argv) {
  const opts = {
    limit: Infinity,
    concurrency: DEFAULT_CONCURRENCY,
    ranks: new Set(DEFAULT_RANKS),
    refresh: false,
    retryMissing: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--limit' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) opts.limit = Math.floor(n);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1) {
        opts.concurrency = Math.min(MAX_CONCURRENCY, Math.floor(n));
      }
    } else if (arg === '--ranks' && argv[i + 1]) {
      opts.ranks = new Set(
        argv[++i]
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(Boolean)
      );
    } else if (arg === '--refresh') {
      opts.refresh = true;
    } else if (arg === '--retry-missing') {
      opts.retryMissing = true;
    }
  }
  return opts;
}

function cleanHtml(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let html = raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\sstyle="[^"]*"/gi, '')
    .replace(/\sclass="[^"]*"/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<p>\s*<\/p>/gi, '')
    .replace(/\s+\n/g, '\n')
    .trim();
  // Check whether any visible text remains after stripping tags.
  const plain = html.replace(/<[^>]+>/g, '').trim();
  return plain ? html : '';
}

function stripTags(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFoaRecord(payload) {
  const profile = payload?.profile;
  if (!profile || profile.opusShortName !== 'foa') return null;

  const out = {};
  if (profile.uuid) out.uuid = String(profile.uuid);
  if (profile.profileStatus) out.status = String(profile.profileStatus);

  const attrs = Array.isArray(profile.attributes) ? profile.attributes : [];
  let hasContent = false;
  for (const attr of attrs) {
    const key = ATTRIBUTE_MAP.get(String(attr?.title || '').trim().toLowerCase());
    if (!key) continue;
    if (key === 'source') {
      const text = stripTags(attr.text);
      if (text) out.source = text;
    } else {
      const html = cleanHtml(attr.text);
      if (html) {
        out[key] = out[key] ? `${out[key]}\n${html}` : html;
        hasContent = true;
      }
    }
  }

  return hasContent ? out : null;
}

async function fetchProfileJson(scientificName) {
  const url = `${FOA_PROFILE_BASE}/${encodeURIComponent(scientificName)}/json`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'ausflora-offline (open CC-BY flora builder)',
          Accept: 'application/json'
        }
      });
      if (res.status === 404) return { status: 'missing', payload: null };
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const err = new Error(`HTTP ${res.status}`);
        err.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
        throw err;
      }
      if (!res.ok) return { status: 'missing', payload: null };
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('json')) return { status: 'missing', payload: null };
      return { status: 'ok', payload: await res.json() };
    } catch (err) {
      if (attempt >= 4) throw err;
      const delay = err.retryAfterMs || 1000 * Math.pow(2, attempt - 1);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

async function loadExisting() {
  try {
    const parsed = JSON.parse(await fs.readFile(outPath, 'utf8'));
    return {
      taxa: parsed.taxa && typeof parsed.taxa === 'object' ? parsed.taxa : {},
      missing: new Set(Array.isArray(parsed.missing) ? parsed.missing : [])
    };
  } catch {
    return { taxa: {}, missing: new Set() };
  }
}

async function saveState(taxa, missingSet) {
  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'Flora of Australia (https://profiles.ala.org.au/opus/foa, CC BY 4.0)',
    taxa,
    missing: [...missingSet].sort()
  };
  const tmpPath = `${outPath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload));
  await fs.rename(tmpPath, outPath);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apc = JSON.parse(await fs.readFile(apcPath, 'utf8'));
  const { taxa, missing } = await loadExisting();

  // Build candidate list: species first, then infraspecific, then genus/family.
  const rankOrder = new Map(DEFAULT_RANKS.map((r, i) => [r, i]));
  const candidates = Object.entries(apc.taxa || {})
    .filter(([id, t]) => {
      if (!t?.name || !opts.ranks.has(t.rank)) return false;
      if (!opts.refresh && taxa[id]) return false;
      if (!opts.refresh && !opts.retryMissing && missing.has(id)) return false;
      return true;
    })
    .sort(([, a], [, b]) => {
      const ra = rankOrder.has(a.rank) ? rankOrder.get(a.rank) : 99;
      const rb = rankOrder.has(b.rank) ? rankOrder.get(b.rank) : 99;
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

  const queue = candidates.slice(0, opts.limit);
  console.log(
    `Flora of Australia fetch: ${queue.length} to check (${Object.keys(taxa).length} cached hits, ${missing.size} cached misses, concurrency=${opts.concurrency}).`
  );
  if (!queue.length) {
    console.log('Nothing to fetch.');
    return;
  }

  let cursor = 0;
  let processed = 0;
  let hits = 0;
  let misses = 0;
  let errors = 0;
  let stopping = false;
  const startedAt = Date.now();

  const handleSignal = () => {
    if (!stopping) {
      stopping = true;
      console.log('\nStopping cleanly and saving checkpoint...');
    }
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  let saveChain = Promise.resolve();
  function scheduleSave() {
    saveChain = saveChain.then(() => saveState(taxa, missing));
    return saveChain;
  }

  async function worker() {
    while (!stopping) {
      const idx = cursor;
      cursor += 1;
      if (idx >= queue.length) break;
      const [id, taxon] = queue[idx];
      try {
        const res = await fetchProfileJson(taxon.name);
        const record = res.status === 'ok' ? extractFoaRecord(res.payload) : null;
        if (record) {
          taxa[id] = record;
          missing.delete(id);
          hits += 1;
        } else {
          delete taxa[id];
          missing.add(id);
          misses += 1;
        }
      } catch (err) {
        errors += 1;
        console.warn(`  Error fetching ${taxon.name} (${id}): ${err.message}`);
      }
      processed += 1;
      if (processed % SAVE_INTERVAL === 0 || processed === queue.length) {
        const elapsedSec = (Date.now() - startedAt) / 1000;
        const rate = (processed / Math.max(elapsedSec, 0.1)).toFixed(1);
        console.log(
          `  [${processed}/${queue.length}] hits=${hits} misses=${misses} errors=${errors} (${rate}/s)`
        );
        await scheduleSave();
      }
    }
  }

  const workers = Array.from({ length: Math.min(opts.concurrency, queue.length) }, () => worker());
  await Promise.all(workers);
  await scheduleSave();

  console.log(
    `Done. Total cached: ${Object.keys(taxa).length} descriptions, ${missing.size} missing.`
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
