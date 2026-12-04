import {
  bitsetFromCodes,
  bitsetIntersects,
  isBitsetEmpty,
  normalizeBitset
} from './bitset.js';

export const STATE_CODES = ['WA', 'NT', 'SA', 'QLD', 'NSW', 'ACT', 'VIC', 'TAS'];
export const STATE_NAMES = {
  WA: 'Western Australia',
  NT: 'Northern Territory',
  SA: 'South Australia',
  QLD: 'Queensland',
  NSW: 'New South Wales',
  ACT: 'Australian Capital Territory',
  VIC: 'Victoria',
  TAS: 'Tasmania'
};
export const EXTERNAL_TERRITORY_NAMES = {
  NI: 'Norfolk Island',
  LHI: 'Lord Howe Island',
  ChI: 'Christmas Island',
  CoI: 'Cocos (Keeling) Islands',
  MDI: 'McDonald Island',
  HI: 'Heard Island',
  MI: 'Macquarie Island',
  AR: 'Ashmore Reef',
  CaI: 'Cartier Island',
  CSI: 'Coral Sea Islands',
  JBT: 'Jervis Bay Territory'
};

export const APC_STATUS_LABELS = {
  native: 'Native',
  naturalised: 'Naturalised',
  native_and_naturalised: 'Native & naturalised',
  uncertain: 'Uncertain origin',
  doubtfully_naturalised: 'Doubtfully naturalised',
  presumed_extinct: 'Presumed extinct',
  formerly_naturalised: 'Formerly naturalised',
  present: 'Present'
};

const COMPACT_APC_STATUS = {
  n: 'native',
  i: 'naturalised',
  ni: 'native_and_naturalised',
  u: 'uncertain'
};

export function normalizeApcStatus(rawStatus) {
  if (!rawStatus) return '';
  const key = String(rawStatus).trim();
  return COMPACT_APC_STATUS[key] || key;
}

export function taxonUrlFromId(taxonId, taxon = null) {
  if (taxon?.uri) return taxon.uri;
  if (!taxonId) return null;
  const match = /^apc-([ntim])(\d+)$/.exec(String(taxonId));
  if (match) {
    const kindMap = { n: 'node', t: 'taxon', i: 'instance', m: 'name' };
    return `https://id.biodiversity.org.au/${kindMap[match[1]]}/apni/${match[2]}`;
  }
  return null;
}

// Hydrates the build-time compiled species-index.json into a Map keyed by canonical APC taxon ID.
export function loadSpeciesIndex(bundle) {
  const taxa = bundle?.taxa || bundle || {};
  const index = new Map();
  index.bioregionCodes = Array.isArray(bundle?.bioregionCodes) ? [...bundle.bioregionCodes] : [];
  index.stateCodes = Array.isArray(bundle?.stateCodes) ? [...bundle.stateCodes] : [...STATE_CODES];
  const wordCount = Math.max(1, Math.ceil(index.bioregionCodes.length / 32));
  for (const [id, raw] of Object.entries(taxa)) {
    if (!raw || typeof raw !== 'object') continue;
    index.set(id, {
      id,
      name: raw.name || '',
      vernacular: raw.vernacular || null,
      vernaculars: Array.isArray(raw.vernaculars) ? raw.vernaculars : [],
      rank: raw.rank || null,
      parentId: raw.parentId || null,
      children: Array.isArray(raw.children) ? raw.children : [],
      hasOwnDesc: Boolean(raw.hasOwnDesc),
      soleChildId: raw.soleChildId || null,
      toKey: raw.toKey ? String(raw.toKey) : null,
      keysByJur: raw.keysByJur && typeof raw.keysByJur === 'object' ? raw.keysByJur : {},
      keys: Array.isArray(raw.keys) ? raw.keys : [],
      br: raw.br ? normalizeBitset(raw.br, wordCount) : null,
      st: Number.isInteger(raw.st) ? raw.st : 0
    });
  }
  return index;
}

// O(k) lookup using build-time compiled parent/child links instead of scanning all taxa.
export function findInfraspecificTaxa(index, taxonId) {
  const entry = index.get(taxonId);
  if (!entry?.children?.length) return [];
  const matches = [];
  for (const childId of entry.children) {
    const child = index.get(childId);
    if (child) matches.push(child);
  }
  return matches;
}

function extractGenusWord(name) {
  return String(name || '')
    .trim()
    .replace(/^×\s*/, '')
    .split(/\s+/)[0]
    .toLowerCase();
}

// Finds all SPECIES entries belonging to a genus (matched by exact genus word),
// optionally filtered by jurisdiction state bit and/or IBRA7 bioregion codes.
export function findGenusSpecies(
  index,
  genusEntryOrName,
  { bioregionCode = null, bioregionCodes = null, jurisdiction = null } = {}
) {
  if (!index || typeof index.values !== 'function') return [];
  const rawName =
    typeof genusEntryOrName === 'string'
      ? genusEntryOrName
      : genusEntryOrName?.rank === 'GENUS'
        ? genusEntryOrName.name
        : '';
  const genusWord = extractGenusWord(rawName);
  if (!genusWord) return [];

  const codes = Array.isArray(bioregionCodes)
    ? bioregionCodes
    : bioregionCode
      ? [bioregionCode]
      : [];
  const allCodes = Array.isArray(index.bioregionCodes) ? index.bioregionCodes : [];
  const filterBitset = codes.length && allCodes.length ? bitsetFromCodes(codes, allCodes) : null;
  const hasRegionFilter = Boolean(filterBitset && !isBitsetEmpty(filterBitset));

  const stateCodes = Array.isArray(index.stateCodes) ? index.stateCodes : STATE_CODES;
  const stateIdx = jurisdiction && jurisdiction !== 'AU' ? stateCodes.indexOf(jurisdiction) : -1;
  const stateBit = stateIdx >= 0 ? 1 << stateIdx : 0;

  const matches = [];
  for (const entry of index.values()) {
    if (entry.rank !== 'SPECIES' || !entry.name) continue;
    if (extractGenusWord(entry.name) !== genusWord) continue;
    if (stateBit && entry.st && (entry.st & stateBit) === 0) continue;
    if (hasRegionFilter && entry.br && !isBitsetEmpty(entry.br) && !bitsetIntersects(entry.br, filterBitset)) {
      continue;
    }
    matches.push(entry);
  }
  matches.sort((a, b) => a.name.localeCompare(b.name));
  return matches;
}

export const CLASSIFICATION_RANKS = [
  { key: 'kingdom', label: 'Kingdom' },
  { key: 'phylum', label: 'Phylum' },
  { key: 'class', label: 'Class' },
  { key: 'order', label: 'Order' },
  { key: 'family', label: 'Family' }
];

export function resolveTaxonClassification(taxon, classifications = []) {
  if (!taxon) return [];
  const raw =
    taxon.classification ||
    (Number.isInteger(taxon.cls) && Array.isArray(classifications) ? classifications[taxon.cls] : null);
  if (!raw || typeof raw !== 'object') return [];
  const items = [];
  for (const { key, label } of CLASSIFICATION_RANKS) {
    const value = raw[key];
    if (!value) continue;
    if (typeof value === 'string') {
      const name = value.trim();
      if (name) items.push({ key, label, name, id: null });
    } else if (typeof value === 'object' && typeof value.name === 'string') {
      const name = value.name.trim();
      if (name) items.push({ key, label, name, id: value.id || null });
    }
  }
  return items;
}

export function formatStateDistribution(dist) {
  if (!dist || typeof dist !== 'object') return [];
  const entries = [];
  if (dist.states && typeof dist.states === 'object') {
    for (const code of STATE_CODES) {
      const status = normalizeApcStatus(dist.states[code]);
      if (!status) continue;
      entries.push({
        code,
        name: STATE_NAMES[code] || code,
        status,
        label: APC_STATUS_LABELS[status] || status.replace(/_/g, ' '),
        external: false
      });
    }
  }
  if (Array.isArray(dist.ext)) {
    for (const code of dist.ext) {
      if (!code) continue;
      entries.push({
        code,
        name: EXTERNAL_TERRITORY_NAMES[code] || code,
        status: 'present',
        label: APC_STATUS_LABELS.present,
        external: true
      });
    }
  } else if (dist.ext && typeof dist.ext === 'object') {
    for (const [code, rawStatus] of Object.entries(dist.ext)) {
      const status = normalizeApcStatus(rawStatus);
      if (!status) continue;
      entries.push({
        code,
        name: EXTERNAL_TERRITORY_NAMES[code] || code,
        status,
        label: APC_STATUS_LABELS[status] || status.replace(/_/g, ' '),
        external: true
      });
    }
  }
  return entries;
}

export function formatEstablishmentNote(distOrEst) {
  if (!distOrEst) return '';
  if (typeof distOrEst === 'object') {
    const statuses = distOrEst.states
      ? Object.values(distOrEst.states).map(normalizeApcStatus).filter(Boolean)
      : [];
    if (statuses.length) {
      const hasNative = statuses.some(s => s === 'native' || s === 'native_and_naturalised');
      const hasNaturalised = statuses.some(
        s => s === 'naturalised' || s === 'native_and_naturalised' || s === 'doubtfully_naturalised'
      );
      const hasExtinct = statuses.every(s => s === 'presumed_extinct');
      if (hasExtinct) return 'Presumed extinct in Australia.';
      if (hasNative && hasNaturalised) return 'Native to Australia (also naturalised in some regions).';
      if (hasNative) return 'Native to Australia.';
      if (hasNaturalised) return 'Naturalised (introduced) in Australia.';
      return 'Occurrence status in Australia uncertain.';
    }
    if (Array.isArray(distOrEst.ext) ? distOrEst.ext.length > 0 : Object.keys(distOrEst.ext || {}).length > 0) {
      return 'Recorded in Australian external territories.';
    }
  }
  return '';
}

export function hasOwnDescription(taxon) {
  return Boolean(taxon?.html && /class="description"/.test(taxon.html));
}

// O(1) resolution using build-time precomputed soleChildId.
export function findSoleInfraspecificProfile(index, taxonId, descriptions = {}) {
  const entry = index.get(taxonId);
  const childId = entry?.soleChildId;
  if (!childId) return null;
  const child = index.get(childId);
  const childTaxon = descriptions[childId];
  if (!child || !childTaxon?.html) return null;
  return { entry: child, taxon: childTaxon };
}

function normalizeSearchText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const PROSE_SHARD_COUNT = 32;

export function getProseShardId(taxonId, shardCount = PROSE_SHARD_COUNT) {
  const str = String(taxonId || '');
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % shardCount;
  return String(idx).padStart(2, '0');
}

export function searchTaxa(index, query, limit = 30) {
  const q = query.trim().toLowerCase().replace(/\b(?:ssp\.|ssp\b|subspecies\b)/g, 'subsp.');
  const qNorm = normalizeSearchText(q);
  if (q.length < 2) return [];
  const scored = [];
  for (const entry of index.values()) {
    const name = entry.name.toLowerCase();
    const commonNames = [entry.vernacular, ...(entry.vernaculars || [])]
      .filter(Boolean)
      .map(normalizeSearchText);
    let score = -1;
    if (name.startsWith(q)) score = 0;
    else if (commonNames.some(v => v.startsWith(qNorm))) score = 1;
    else if (name.includes(q)) score = 2;
    else if (commonNames.some(v => v.includes(qNorm))) score = 3;
    if (score >= 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => a.score - b.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, limit).map(({ entry }) => entry);
}
