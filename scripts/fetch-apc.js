#!/usr/bin/env node

// Fetches the Australian Plant Census (APC) taxonomic spine and APNI common names
// from the National Species List (NSL, CC BY 3.0) and compiles a compact
// ausflora-data/apc-taxonomy.json for build-web-data.js.
//
// Sources:
//   https://biodiversity.org.au/nsl/services/export/taxonCsv
//   https://biodiversity.org.au/nsl/services/export/commonCsv
//
// Usage:
//   node scripts/fetch-apc.js

const fs = require('fs').promises;
const path = require('path');

const APC_TAXON_CSV_URL = 'https://biodiversity.org.au/nsl/services/export/taxonCsv';
const APC_COMMON_CSV_URL = 'https://biodiversity.org.au/nsl/services/export/commonCsv';

const root = path.resolve(__dirname, '..');
const outPath = path.join(root, 'ausflora-data', 'apc-taxonomy.json');

// Canonical state/territory codes in display order.
const STATE_CODES = ['WA', 'NT', 'SA', 'QLD', 'NSW', 'ACT', 'VIC', 'TAS'];

// Map APC taxonDistribution abbreviations to canonical state codes (plus external territories).
const APC_STATE_MAP = {
  WA: 'WA',
  NT: 'NT',
  SA: 'SA',
  Qld: 'QLD',
  QLD: 'QLD',
  NSW: 'NSW',
  ACT: 'ACT',
  Vic: 'VIC',
  VIC: 'VIC',
  Tas: 'TAS',
  TAS: 'TAS'
};

const EXTERNAL_TERRITORIES = new Set([
  'CoI', 'ChI', 'AR', 'CSI', 'LHI', 'NI', 'HI', 'MDI', 'MI', 'CaI'
]);

// Parse RFC-4180 CSV into rows of string arrays (streaming-friendly, handles quoted newlines/commas).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const len = text.length;

  for (let i = 0; i < len; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (i + 1 < len && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// Convert full NSL URI (e.g. https://id.biodiversity.org.au/node/apni/2896311
// or https://id.biodiversity.org.au/taxon/apni/51266660) into a compact,
// collision-free canonical ID (e.g. "apc-n2896311" or "apc-t51266660").
function compactApcId(uri) {
  if (!uri || typeof uri !== 'string') return null;
  const m = uri.trim().match(/\/(node|taxon|instance|name)\/apni\/(\d+)$/i);
  if (!m) return null;
  const prefix = m[1][0].toLowerCase();
  return `apc-${prefix}${m[2]}`;
}

function normalizeRank(rawRank) {
  const r = String(rawRank || '').trim().toUpperCase();
  if (!r || r === '[UNRANKED]' || r === '[N/A]') return null;
  if (r === 'SUBSP.' || r === 'SUBSPECIES') return 'SUBSPECIES';
  if (r === 'VAR.' || r === 'VARIETY') return 'VARIETY';
  if (r === 'SUBVAR.' || r === 'SUBVARIETY') return 'VARIETY';
  if (r === 'F.' || r === 'FORMA' || r === 'FORM') return 'FORM';
  return r;
}

// Parse APC taxonDistribution string like:
//   "WA, NT, SA, Qld (naturalised), NSW (formerly naturalised), Vic (native and naturalised), Tas"
// Returns { states: { WA: 'n', QLD: 'i', VIC: 'ni', ... }, ext: ['LHI', ...] } or null.
// Status codes:
//   'n'  = native
//   'i'  = naturalised / introduced
//   'ni' = native and naturalised
//   'u'  = uncertain / doubtfully naturalised / formerly naturalised / presumed extinct
function parseApcDistribution(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const states = {};
  const ext = [];

  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const match = token.match(/^([A-Za-z]+)(?:\s*\(([^)]+)\))?/);
    if (!match) continue;
    const rawCode = match[1];
    const qualifier = (match[2] || '').toLowerCase();

    const stateCode = APC_STATE_MAP[rawCode];
    if (!stateCode) {
      if (EXTERNAL_TERRITORIES.has(rawCode) && !ext.includes(rawCode)) {
        ext.push(rawCode);
      }
      continue;
    }

    let status = 'n';
    if (!qualifier) {
      status = 'n';
    } else if (qualifier.includes('native') && qualifier.includes('naturalised')) {
      status = 'ni';
    } else if (qualifier.includes('doubtfully') || qualifier.includes('uncertain')) {
      status = 'u';
    } else if (qualifier.includes('naturalised') || qualifier.includes('introduced')) {
      status = 'i';
    } else if (qualifier.includes('native') || qualifier.includes('extinct')) {
      status = 'n';
    }
    states[stateCode] = status;
  }

  if (!Object.keys(states).length && !ext.length) return null;
  const out = {};
  if (Object.keys(states).length) out.states = states;
  if (ext.length) out.ext = ext;
  return out;
}

// Extract higher classification { kingdom, phylum, class, order, family } from APC columns
// and higherClassification pipe-delimited string:
// e.g. "Plantae|Charophyta|Equisetopsida|Magnoliidae|Rosanae|Sapindales|Anacardiaceae|Toxicodendron|radicans"
function extractClassification(rowMap) {
  const out = {};
  const kingdom = rowMap.kingdom?.trim();
  const cls = rowMap.class?.trim();
  const family = rowMap.family?.trim();
  if (kingdom) out.kingdom = kingdom;

  const hc = (rowMap.higherClassification || '')
    .split('|')
    .map(s => s.trim())
    .filter(Boolean);

  // Typical APC higherClassification:
  // [0]=Plantae, [1]=Charophyta (phylum), [2]=Equisetopsida (class), ... , *ales (order), *aceae (family)
  if (hc.length >= 2 && hc[0] === 'Plantae') {
    out.phylum = hc[1];
  }
  if (cls) {
    out.class = cls;
  } else if (hc.length >= 3) {
    out.class = hc[2];
  }
  const orderToken = hc.find(t => /ales$/i.test(t));
  if (orderToken) out.order = orderToken;
  if (family) {
    out.family = family;
  } else {
    const famToken = hc.find(t => /aceae$/i.test(t));
    if (famToken) out.family = famToken;
  }

  return Object.keys(out).length ? out : null;
}

function normalizeLookupName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b(?:ssp\.?|subspecies)\b/gi, 'subsp.')
    .toLowerCase();
}

async function fetchText(url, label) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'ausflora-offline' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`Retrying ${label} (${attempt}/3): ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
    }
  }
}

async function main() {
  console.log('Downloading APC taxonCsv and commonCsv from biodiversity.org.au...');
  const [taxonCsvText, commonCsvText] = await Promise.all([
    fetchText(APC_TAXON_CSV_URL, 'APC taxonCsv'),
    fetchText(APC_COMMON_CSV_URL, 'APC commonCsv')
  ]);

  console.log(
    `Downloaded taxonCsv (${(taxonCsvText.length / 1024 / 1024).toFixed(1)} MB) and commonCsv (${(commonCsvText.length / 1024 / 1024).toFixed(1)} MB).`
  );

  const taxonRows = parseCsv(taxonCsvText);
  const taxonHeader = taxonRows[0];
  const colIdx = Object.fromEntries(taxonHeader.map((h, i) => [h.trim(), i]));

  const get = (row, col) => row[colIdx[col]] || '';

  // Map scientificNameID -> compact accepted taxon ID (for joining commonCsv)
  const acceptedByUri = new Map();
  const sciNameIdToAcceptedId = new Map();
  const taxa = {};
  const synonyms = {}; // normalized synonym name -> accepted compact ID

  // Pass 1: collect all accepted taxa.
  for (let i = 1; i < taxonRows.length; i += 1) {
    const row = taxonRows[i];
    if (row.length < 15) continue;
    const status = get(row, 'taxonomicStatus').trim().toLowerCase();
    if (status !== 'accepted') continue;

    const uri = get(row, 'taxonID').trim();
    const id = compactApcId(uri);
    const canonicalName = get(row, 'canonicalName').trim();
    if (!id || !canonicalName) continue;

    const rank = normalizeRank(get(row, 'taxonRank'));
    const parentUri = get(row, 'parentNameUsageID').trim();
    const parentId = compactApcId(parentUri);
    const dist = parseApcDistribution(get(row, 'taxonDistribution'));
    const cls = extractClassification({
      kingdom: get(row, 'kingdom'),
      class: get(row, 'class'),
      family: get(row, 'family'),
      higherClassification: get(row, 'higherClassification')
    });

    const record = {
      name: canonicalName,
      uri
    };
    const authorship = get(row, 'scientificNameAuthorship').trim();
    if (authorship) record.auth = authorship;
    if (rank) record.rank = rank;
    if (parentId && parentId !== id) record.parentId = parentId;
    if (dist) record.dist = dist;
    if (cls) record.cls = cls;

    taxa[id] = record;
    acceptedByUri.set(uri, id);

    const sciNameId = get(row, 'scientificNameID').trim();
    if (sciNameId) sciNameIdToAcceptedId.set(sciNameId, id);
  }

  // Pass 2: collect synonyms -> accepted taxon IDs.
  let synonymCount = 0;
  for (let i = 1; i < taxonRows.length; i += 1) {
    const row = taxonRows[i];
    if (row.length < 15) continue;
    const status = get(row, 'taxonomicStatus').trim().toLowerCase();
    if (status === 'accepted') continue;

    const acceptedUri = get(row, 'acceptedNameUsageID').trim();
    const acceptedId = acceptedByUri.get(acceptedUri) || compactApcId(acceptedUri);
    if (!acceptedId || !taxa[acceptedId]) continue;

    const canonicalName = get(row, 'canonicalName').trim();
    const sciNameId = get(row, 'scientificNameID').trim();
    if (sciNameId && !sciNameIdToAcceptedId.has(sciNameId)) {
      sciNameIdToAcceptedId.set(sciNameId, acceptedId);
    }

    if (canonicalName) {
      const norm = normalizeLookupName(canonicalName);
      if (norm && !synonyms[norm]) {
        synonyms[norm] = acceptedId;
        synonymCount += 1;
      }
    }
  }

  // Pass 3: attach common names from commonCsv via scientific_name_id.
  const commonRows = parseCsv(commonCsvText);
  const commonHeader = commonRows[0];
  const cIdx = Object.fromEntries(commonHeader.map((h, i) => [h.trim(), i]));
  const commonByTaxon = new Map();

  for (let i = 1; i < commonRows.length; i += 1) {
    const row = commonRows[i];
    if (row.length < 5) continue;
    const commonName = (row[cIdx.common_name] || '').trim();
    const sciNameId = (row[cIdx.scientific_name_id] || '').trim();
    if (!commonName || !sciNameId) continue;

    const acceptedId = sciNameIdToAcceptedId.get(sciNameId);
    if (!acceptedId || !taxa[acceptedId]) continue;

    let set = commonByTaxon.get(acceptedId);
    if (!set) {
      set = new Map();
      commonByTaxon.set(acceptedId, set);
    }
    const key = commonName.toLowerCase();
    if (!set.has(key)) set.set(key, commonName);
  }

  let taxaWithCommon = 0;
  for (const [id, namesMap] of commonByTaxon.entries()) {
    const names = Array.from(namesMap.values());
    if (!names.length) continue;
    taxa[id].vernacular = names[0];
    if (names.length > 1) {
      taxa[id].vernaculars = names.slice(1, 8);
    }
    taxaWithCommon += 1;
  }

  // Deduplicate classifications into a table to keep apc-taxonomy.json compact.
  const classifications = [];
  const clsIndex = new Map();
  for (const record of Object.values(taxa)) {
    if (!record.cls) continue;
    const sig = JSON.stringify(record.cls);
    let idx = clsIndex.get(sig);
    if (idx === undefined) {
      idx = classifications.length;
      classifications.push(record.cls);
      clsIndex.set(sig, idx);
    }
    record.cls = idx;
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'Australian Plant Census (APC) / NSL (CC BY 3.0)',
    stateCodes: STATE_CODES,
    classifications,
    taxa,
    synonyms
  };

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(payload));
  const stat = await fs.stat(outPath);

  const speciesCount = Object.values(taxa).filter(t => t.rank === 'SPECIES').length;
  console.log(
    `Saved ${Object.keys(taxa).length} accepted taxa (${speciesCount} species), ${synonymCount} synonyms, ${taxaWithCommon} taxa with common names to ${outPath} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`
  );
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error fetching APC taxonomy:', error.message);
    process.exit(1);
  });
}

module.exports = {
  parseCsv,
  compactApcId,
  parseApcDistribution,
  normalizeLookupName,
  STATE_CODES
};
