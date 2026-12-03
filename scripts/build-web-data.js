#!/usr/bin/env node

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const STATE_CODES = ['WA', 'NT', 'SA', 'QLD', 'NSW', 'ACT', 'VIC', 'TAS'];
const STATE_BIT_BY_CODE = new Map(STATE_CODES.map((code, idx) => [code, 1 << idx]));

const INFRASPECIFIC_RANKS = new Set(['SUBSPECIES', 'VARIETY', 'FORM']);
const INFRASPECIFIC_MARKER = /\b(subsp\.|var\.|f\.)\b/;
const FIGURE_NUM_RE = '\\d+(?:[a-z]+(?:(?:\\s*[,–—-]\\s*|&[nm]dash;)[a-z]+)*)?';

const CLASSIFICATION_KEYS = ['kingdom', 'phylum', 'class', 'order', 'family'];
const GENUS_INHERIT_RANKS = new Set(['SPECIES', 'SUBSPECIES', 'VARIETY', 'FORM', 'SECTION', 'CULTIVAR']);

const JURISDICTION_ORDER = ['AU', 'WA', 'NT', 'SA', 'QLD', 'NSW', 'ACT', 'VIC', 'TAS'];

const KEY_COMMON_ALIASES = {
  acacia: ['Wattle', 'Wattles'],
  asteraceae: ['Daisy', 'Daisies'],
  brassicaceae: ['Brassicas', 'Mustards', 'Cresses'],
  cyperaceae: ['Sedge', 'Sedges'],
  eucalypts: ['Eucalypt', 'Gum', 'Gums', 'Gum trees', 'Eucalyptus'],
  eucalyptus: ['Eucalypt', 'Eucalypts', 'Gum', 'Gums', 'Gum trees'],
  fabaceae: ['Pea', 'Peas', 'Legumes'],
  juncaceae: ['Rush', 'Rushes'],
  poaceae: ['Grass', 'Grasses'],
  orchidaceae: ['Orchid', 'Orchids'],
  ranunculus: ['Buttercup', 'Buttercups'],
  ptilotus: ['Mulla-mulla', 'Feather-heads'],
  banksia: ['Banksias'],
  grevillea: ['Grevilleas', 'Spider-flowers'],
  melaleuca: ['Paperbark', 'Paperbarks', 'Honey-myrtles'],
  leptospermum: ['Tea-tree', 'Tea-trees'],
  callistemon: ['Bottlebrush', 'Bottlebrushes'],
  hibbertia: ['Guinea-flower', 'Guinea-flowers'],
  drosera: ['Sundew', 'Sundews'],
  lomandra: ['Mat-rush', 'Mat-rushes'],
  dianella: ['Flax-lily', 'Flax-lilies']
};

const DATA_BUNDLES = [
  { id: 'bioregions', file: 'bioregions.json' },
  { id: 'glossary', file: 'glossary.json' },
  { id: 'searchIndex', file: 'search-index.json' },
  { id: 'speciesIndex', file: 'species-index.json' },
  { id: 'dichotomous', file: 'dichotomous-keys.json' },
  { id: 'descriptions', file: 'descriptions.json' }
];

const STATIC_SHELL_FILES = [
  'index.html',
  'styles.css',
  'app.js',
  'manifest.json',
  'favicon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png'
];

// --- Multi-word bitset helpers (3 x 32-bit unsigned ints for 89 IBRA7 regions) ---

function wordCountForRegions(count) {
  return Math.max(1, Math.ceil((Number(count) || 0) / 32));
}

function createBitset(wordCount) {
  return new Array(wordCount).fill(0);
}

function setBit(bs, idx) {
  if (idx < 0) return;
  const w = idx >>> 5;
  bs[w] = (bs[w] | (1 << (idx & 31))) >>> 0;
}

function orBitset(target, src) {
  if (!src) return false;
  let changed = false;
  for (let i = 0; i < src.length; i += 1) {
    const prev = target[i] >>> 0;
    const next = (prev | (src[i] >>> 0)) >>> 0;
    if (next !== prev) {
      target[i] = next;
      changed = true;
    }
  }
  return changed;
}

function isBitsetEmpty(bs) {
  if (!bs) return true;
  for (let i = 0; i < bs.length; i += 1) {
    if ((bs[i] >>> 0) !== 0) return false;
  }
  return true;
}

function hasBit(bs, idx) {
  if (!bs || idx < 0) return false;
  const w = idx >>> 5;
  return w < bs.length && (((bs[w] >>> 0) & (1 << (idx & 31))) !== 0);
}

// --- Text & key normalization ---

function stripInaccessibleFigureRefs(html, { glossary = false } = {}) {
  if (!html || typeof html !== 'string') return html;
  let cleaned = html.replace(
    new RegExp(`\\s*\\(\\s*Figures?\\s+${FIGURE_NUM_RE}\\s*\\)`, 'gi'),
    ''
  );
  if (glossary) {
    cleaned = cleaned.replace(
      new RegExp(`\\.?\\s*Figures?\\s+${FIGURE_NUM_RE}\\s*;`, 'gi'),
      ';'
    );
    cleaned = cleaned.replace(
      new RegExp(`\\s*Figures?\\s+${FIGURE_NUM_RE}\\.?(?=\\s*(?:</p>|$))`, 'gi'),
      ''
    );
  }
  return cleaned
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function collectKeyAliases(title, scopeName = null, scopeEntry = null) {
  const seen = new Set();
  const out = [];
  const add = value => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const label of [title, scopeName]) {
    if (!label) continue;
    const aliases = KEY_COMMON_ALIASES[String(label).trim().toLowerCase()];
    if (aliases) aliases.forEach(add);
  }
  if (scopeEntry?.vernacular) add(scopeEntry.vernacular);
  for (const alt of scopeEntry?.vernaculars || []) add(alt);
  return out;
}

function normalizeKeyTitle(title) {
  if (!title || typeof title !== 'string') return title;
  const patterns = [
    /^key\s+to\s+the\s+/i,
    /^key\s+to\s+/i,
    /^key:\s*/i,
    /^key\s+/i
  ];

  let cleaned = title.trim();
  for (const pattern of patterns) {
    if (pattern.test(cleaned)) {
      cleaned = cleaned.replace(pattern, '');
      break;
    }
  }

  const categoryPattern = /^(?:the\s+)?(families|genera|species|subfamilies|subgenera|tribes|subtribes|orders|suborders|sections|subsections)\s+of\s+/i;
  if (categoryPattern.test(cleaned)) {
    cleaned = cleaned.replace(categoryPattern, '');
  }

  const trailingCategoryPattern = /\s+(genera|species|subspecies|varieties)$/i;
  cleaned = cleaned.replace(trailingCategoryPattern, '').trim();

  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : cleaned;
}

function lastEdited(rawKey) {
  const times = [rawKey.timestamp_created, rawKey.timestamp_modified].filter(Boolean).sort();
  return times[times.length - 1] || '';
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function loadJSON(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

async function writeJSON(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data));
}

// --- APC Name + Synonym Resolver ---

function normalizeTaxonLookup(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\*\s*/, '')
    .replace(/\s+/g, ' ')
    .replace(/\b(?:ssp\.|ssp\b|subspecies\b)/gi, 'subsp.')
    .replace(/\b(?:var)\b(?!\.)/gi, 'var.')
    .replace(/\s*\((?:s\.l\.|s\.str\.|sens\.?\s*lat\.?|sens\.?\s*str\.?|agg\.?)\)\s*$/i, '')
    .replace(/\s+(?:s\.l\.|s\.str\.|sens\.?\s*lat\.?|sens\.?\s*str\.?|agg\.?)\s*$/i, '')
    .replace(/[?*]+$/g, '')
    .trim()
    .toLowerCase();
}

function createApcResolver(apcData) {
  const acceptedByName = new Map();
  const synonyms = apcData?.synonyms || {};
  const taxa = apcData?.taxa || {};

  // Rank priority when multiple accepted taxa share a canonical name (e.g. genus vs species):
  // prefer SPECIES > SUBSPECIES/VARIETY/FORM > GENUS > FAMILY > others.
  const rankScore = rank => {
    if (rank === 'SPECIES') return 5;
    if (INFRASPECIFIC_RANKS.has(rank)) return 4;
    if (rank === 'GENUS') return 3;
    if (rank === 'FAMILY') return 2;
    return 1;
  };

  for (const [id, taxon] of Object.entries(taxa)) {
    if (!taxon?.name) continue;
    const norm = normalizeTaxonLookup(taxon.name);
    if (!norm) continue;
    const prevId = acceptedByName.get(norm);
    if (!prevId || rankScore(taxon.rank) > rankScore(taxa[prevId]?.rank)) {
      acceptedByName.set(norm, id);
    }
  }

  function lookupExact(norm) {
    if (!norm) return null;
    if (acceptedByName.has(norm)) return acceptedByName.get(norm);
    if (synonyms[norm]) return synonyms[norm];
    return null;
  }

  function resolve(rawName) {
    if (!rawName || typeof rawName !== 'string') return null;
    const norm = normalizeTaxonLookup(rawName);
    if (!norm) return null;

    // 1. Direct accepted or synonym match
    const direct = lookupExact(norm);
    if (direct) return direct;

    // 2. Hybrid marker normalization ("x " <-> "× ")
    if (norm.includes(' x ')) {
      const hyb = lookupExact(norm.replace(/ x /g, ' × '));
      if (hyb) return hyb;
    } else if (norm.includes('×')) {
      const hyb = lookupExact(norm.replace(/×\s*/g, ''));
      if (hyb) return hyb;
    }

    // 3. Try trinomial without rank marker -> subsp. / var. / f.
    const parts = norm.split(' ');
    if (parts.length === 3 && !INFRASPECIFIC_MARKER.test(norm)) {
      for (const marker of ['subsp.', 'var.', 'f.']) {
        const hit = lookupExact(`${parts[0]} ${parts[1]} ${marker} ${parts[2]}`);
        if (hit) return hit;
      }
    }

    // 4. Strip trailing authorship or parenthetical notes (e.g. "Acacia dealbata Link")
    if (parts.length >= 2) {
      // Check if 4-word infraspecific name has trailing tokens
      if (parts.length > 4 && INFRASPECIFIC_MARKER.test(parts[2])) {
        const hit = lookupExact(parts.slice(0, 4).join(' '));
        if (hit) return hit;
      }
      // Check binomial prefix only when 3rd token looks like an author (not a rank marker or lowercase epithet)
      const rawTokens = rawName.trim().replace(/^\*\s*/, '').split(/\s+/);
      if (
        rawTokens.length >= 3 &&
        !/^(?:subsp\.|ssp\.?|var\.|f\.|sp\.|aff\.|cf\.)$/i.test(rawTokens[2]) &&
        /^[A-Z(]/.test(rawTokens[2])
      ) {
        const hit = lookupExact(`${parts[0]} ${parts[1]}`);
        if (hit) return hit;
      }
    }

    return null;
  }

  return { resolve };
}

function compileDichotomousKey(id, rawKey, resolver = null, jurisdictionCode = null) {
  const title = rawKey.key_title ? normalizeKeyTitle(rawKey.key_title) : `Key ${id}`;
  const scopeRaw = rawKey.taxonomic_scope;
  const scopeName = scopeRaw?.item_name ? normalizeKeyTitle(scopeRaw.item_name) : null;
  const scopeTaxonId = resolver && scopeRaw?.item_name ? resolver.resolve(scopeRaw.item_name) : null;
  const scope =
    scopeName || scopeTaxonId
      ? {
          ...(scopeName ? { name: scopeName } : {}),
          ...(scopeTaxonId ? { taxonId: scopeTaxonId } : {})
        }
      : null;

  const items = (rawKey.items || []).map(item => {
    const name = item.item_name || '';
    const out = {
      id: item.item_id,
      name
    };
    const taxonId = resolver ? resolver.resolve(name) : null;
    if (taxonId) out.taxonId = taxonId;
    else if (item.url) out.url = item.url;
    if (item.to_key) out.toKey = String(item.to_key);
    return out;
  });

  const leads = (rawKey.leads || []).map(lead => {
    const out = {
      id: lead.lead_id,
      parent: lead.parent_id,
      text: lead.lead_text || ''
    };
    if (lead.item) out.item = lead.item;
    return out;
  });

  const compiled = {
    title,
    root: rawKey.first_step?.root_node_id,
    items,
    leads
  };
  if (scope) compiled.scope = scope;
  if (jurisdictionCode) compiled.jur = jurisdictionCode;
  if (rawKey.project?.project_id) compiled.project = String(rawKey.project.project_id);
  return compiled;
}

// Deduplicate searchable keys per (jurisdiction, title) so state keys with the
// same title (e.g. "Acacia" in WA, NSW, VIC, AU) never collide across states.
function buildSearchableKeys(compiledKeys, editedById) {
  const linked = new Set();
  for (const key of Object.values(compiledKeys)) {
    for (const item of key.items || []) {
      if (item.toKey) linked.add(String(item.toKey));
    }
  }

  const byJurTitle = new Map();
  for (const [id, key] of Object.entries(compiledKeys)) {
    const title = key.title || `Key ${id}`;
    const jur = key.jur || 'AU';
    const dedupeKey = `${jur}\x1f${title.toLowerCase()}`;
    const candidate = { id, title, jur, linked: linked.has(id), edited: editedById.get(id) || '' };
    const current = byJurTitle.get(dedupeKey);
    if (
      !current ||
      (candidate.linked && !current.linked) ||
      (candidate.linked === current.linked && candidate.edited > current.edited)
    ) {
      byJurTitle.set(dedupeKey, candidate);
    }
  }

  return [...byJurTitle.values()]
    .map(({ id, title, jur }) => ({ id, title, jur }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.jur.localeCompare(b.jur));
}

function normalizeClassificationEntry(raw, validTaxonIds) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of CLASSIFICATION_KEYS) {
    const value = raw[key];
    if (!value) continue;
    if (typeof value === 'string') {
      const name = value.trim();
      if (name) out[key] = { name };
    } else if (typeof value === 'object' && typeof value.name === 'string') {
      const name = value.name.trim();
      if (!name) continue;
      const id = value.id && validTaxonIds?.has(value.id) ? value.id : null;
      out[key] = id ? { name, id } : { name };
    }
  }
  return Object.keys(out).length ? out : null;
}

function classificationSignature(entry) {
  return CLASSIFICATION_KEYS.map(key => {
    const item = entry?.[key];
    return item ? `${item.name}|${item.id || ''}` : '';
  }).join('\x1f');
}

function stateMaskFromDist(dist) {
  if (!dist?.states) return 0;
  let mask = 0;
  for (const stateCode of Object.keys(dist.states)) {
    const bit = STATE_BIT_BY_CODE.get(stateCode);
    if (bit) mask |= bit;
  }
  return mask;
}

function buildSpeciesIndexAndDescriptions(
  dichotomousKeys,
  apcData,
  alaCountsByTaxon = {},
  bioregionCodes = []
) {
  const wordCount = wordCountForRegions(bioregionCodes.length);
  const codeToIndex = new Map(bioregionCodes.map((code, idx) => [code, idx]));
  const records = new Map();

  function ensureRecord(id, name = '') {
    let entry = records.get(id);
    if (!entry) {
      entry = {
        id,
        name,
        vernacular: null,
        vernaculars: [],
        rank: null,
        parentId: null,
        children: [],
        toKey: null,
        keysByJur: {},
        keys: [],
        br: createBitset(wordCount),
        st: 0
      };
      records.set(id, entry);
    } else if (!entry.name && name) {
      entry.name = name;
    }
    return entry;
  }

  const rawApcTaxa = apcData?.taxa || {};
  const rawClassifications = apcData?.classifications || [];
  const rawClassificationById = new Map();
  const slimDescriptions = {};

  // 1. Seed all accepted APC taxa.
  for (const [id, taxon] of Object.entries(rawApcTaxa)) {
    if (!taxon?.name) continue;
    const entry = ensureRecord(id, taxon.name);
    if (taxon.vernacular) entry.vernacular = taxon.vernacular;
    if (Array.isArray(taxon.vernaculars) && taxon.vernaculars.length) {
      entry.vernaculars = taxon.vernaculars.filter(Boolean);
    }
    if (taxon.rank) entry.rank = taxon.rank;
    if (taxon.parentId) entry.parentId = taxon.parentId;

    const stMask = stateMaskFromDist(taxon.dist);
    if (stMask) entry.st |= stMask;

    const alaCounts = alaCountsByTaxon[id];
    let bioregionObj = null;
    if (alaCounts && typeof alaCounts === 'object') {
      const presentCodes = [];
      for (const [code, count] of Object.entries(alaCounts)) {
        if (count > 0 && codeToIndex.has(code)) {
          setBit(entry.br, codeToIndex.get(code));
          presentCodes.push(code);
        }
      }
      if (presentCodes.length) {
        presentCodes.sort();
        bioregionObj = { p: presentCodes, c: alaCounts };
      }
    }

    const rawCls =
      taxon.classification ||
      (Number.isInteger(taxon.cls) ? rawClassifications[taxon.cls] : null);
    if (rawCls && typeof rawCls === 'object') {
      rawClassificationById.set(id, rawCls);
    }

    const descOut = {};
    if (taxon.auth) descOut.auth = taxon.auth;
    if (taxon.uri) descOut.uri = taxon.uri;
    if (taxon.dist) descOut.dist = taxon.dist;
    if (bioregionObj) descOut.bioregions = bioregionObj;
    if (Object.keys(descOut).length) {
      slimDescriptions[id] = descOut;
    }
  }

  // 2. Link dichotomous keys to APC taxa.
  for (const [keyId, key] of Object.entries(dichotomousKeys)) {
    const jur = key.jur || 'AU';
    const scopeId = key.scope?.taxonId;
    if (scopeId && records.has(scopeId)) {
      const entry = records.get(scopeId);
      if (!entry.toKey || jur === 'AU') {
        entry.toKey = String(keyId);
      }
      if (!entry.keysByJur[jur]) entry.keysByJur[jur] = String(keyId);
    }
    for (const item of key.items || []) {
      if (!item.taxonId || !records.has(item.taxonId)) continue;
      const entry = records.get(item.taxonId);
      if (!entry.keys.includes(keyId)) entry.keys.push(keyId);
      if (item.toKey) {
        if (!entry.toKey || jur === 'AU') entry.toKey = String(item.toKey);
        if (!entry.keysByJur[jur]) entry.keysByJur[jur] = String(item.toKey);
      }
    }
  }

  // 3. Build parentId -> children links for infraspecific taxa.
  const speciesByName = new Map();
  for (const entry of records.values()) {
    if (entry.rank === 'SPECIES' && entry.name) {
      speciesByName.set(entry.name, entry.id);
    }
  }

  for (const entry of records.values()) {
    if (!entry.name) continue;
    const isInfra = entry.rank
      ? INFRASPECIFIC_RANKS.has(entry.rank)
      : INFRASPECIFIC_MARKER.test(entry.name);
    if (!isInfra) continue;

    let parentId = entry.parentId && records.has(entry.parentId) ? entry.parentId : null;
    if (!parentId) {
      const match = entry.name.match(/^(.+?)\s+(?:subsp\.|var\.|f\.)\s+/);
      if (match && speciesByName.has(match[1])) {
        parentId = speciesByName.get(match[1]);
      }
    }
    if (parentId && parentId !== entry.id) {
      entry.parentId = parentId;
      const parent = records.get(parentId);
      if (parent && !parent.children.includes(entry.id)) {
        parent.children.push(entry.id);
      }
    }
  }

  // 4. Propagate IBRA7 bitsets (`br`) and state bitmasks (`st`) upward to ancestors:
  //    infraspecific -> species -> genus -> linked keys -> key scope.
  const genusByName = new Map();
  for (const entry of records.values()) {
    if (entry.rank === 'GENUS' && entry.name) {
      genusByName.set(entry.name, entry.id);
    }
  }

  const keyMeta = Object.values(dichotomousKeys).map(key => {
    const itemsById = new Map((key.items || []).map(item => [item.id, item]));
    const linkThroughPairs = [];
    const leadsByParent = new Map();
    for (const lead of key.leads || []) {
      if (!leadsByParent.has(lead.parent)) leadsByParent.set(lead.parent, []);
      leadsByParent.get(lead.parent).push(lead);
    }
    for (const lead of key.leads || []) {
      if (!lead.item) continue;
      const item = itemsById.get(lead.item);
      if (!item?.taxonId) continue;
      for (const child of leadsByParent.get(lead.id) || []) {
        if (child.text === '[link through]' && child.item) {
          const via = itemsById.get(child.item);
          if (via?.taxonId && via.taxonId !== item.taxonId) {
            linkThroughPairs.push([item.taxonId, via.taxonId]);
          }
        }
      }
    }
    return { key, linkThroughPairs };
  });

  let changed = true;
  for (let iter = 0; changed && iter < 10; iter += 1) {
    changed = false;

    for (const entry of records.values()) {
      const hasBr = !isBitsetEmpty(entry.br);
      const hasSt = entry.st !== 0;
      if (!hasBr && !hasSt) continue;

      if (entry.parentId) {
        const parent = records.get(entry.parentId);
        if (parent) {
          if (hasBr && orBitset(parent.br, entry.br)) changed = true;
          if (hasSt && (parent.st | entry.st) !== parent.st) {
            parent.st |= entry.st;
            changed = true;
          }
        }
      }

      if (entry.name) {
        const firstWord = entry.name.split(/\s+/)[0];
        const genusId = genusByName.get(firstWord);
        if (genusId && genusId !== entry.id) {
          const genus = records.get(genusId);
          if (genus) {
            if (hasBr && orBitset(genus.br, entry.br)) changed = true;
            if (hasSt && (genus.st | entry.st) !== genus.st) {
              genus.st |= entry.st;
              changed = true;
            }
          }
        }
      }
    }

    for (const { key, linkThroughPairs } of keyMeta) {
      for (const [parentTaxonId, viaTaxonId] of linkThroughPairs) {
        const parentEntry = records.get(parentTaxonId);
        const viaEntry = records.get(viaTaxonId);
        if (parentEntry && viaEntry) {
          if (orBitset(parentEntry.br, viaEntry.br)) changed = true;
          if ((parentEntry.st | viaEntry.st) !== parentEntry.st) {
            parentEntry.st |= viaEntry.st;
            changed = true;
          }
        }
      }

      const scopeId = key.scope?.taxonId;
      const scopeEntry = scopeId ? records.get(scopeId) : null;
      if (scopeEntry) {
        for (const item of key.items || []) {
          if (!item.taxonId) continue;
          const itemEntry = records.get(item.taxonId);
          if (!itemEntry) continue;
          if (orBitset(scopeEntry.br, itemEntry.br)) changed = true;
          if ((scopeEntry.st | itemEntry.st) !== scopeEntry.st) {
            scopeEntry.st |= itemEntry.st;
            changed = true;
          }
        }
      }
    }
  }

  for (const entry of records.values()) {
    if (entry.children.length > 1) {
      entry.children.sort((a, b) =>
        (records.get(a)?.name || '').localeCompare(records.get(b)?.name || '')
      );
    }
  }

  // 5. Normalize and deduplicate higher classifications (kingdom..family).
  const classifications = [];
  const classificationIndexBySig = new Map();
  const sortedRecordIds = [...records.keys()].sort();
  for (const id of sortedRecordIds) {
    const entry = records.get(id);
    let rawCls = rawClassificationById.get(id) || null;
    if (!rawCls && entry.parentId) {
      rawCls = rawClassificationById.get(entry.parentId) || null;
    }
    const normalized = normalizeClassificationEntry(rawCls, records);
    if (!normalized) continue;
    const sig = classificationSignature(normalized);
    let clsIdx = classificationIndexBySig.get(sig);
    if (clsIdx === undefined) {
      clsIdx = classifications.length;
      classifications.push(normalized);
      classificationIndexBySig.set(sig, clsIdx);
    }
    if (!slimDescriptions[id]) slimDescriptions[id] = {};
    slimDescriptions[id].cls = clsIdx;
  }

  // 6. Emit compact species-index.json (omit null/empty optional fields).
  const compactIndex = {};
  for (const [id, entry] of records.entries()) {
    const out = { name: entry.name };
    if (entry.vernacular) out.vernacular = entry.vernacular;
    if (entry.vernaculars.length) out.vernaculars = entry.vernaculars;
    if (entry.rank) out.rank = entry.rank;
    if (entry.parentId) out.parentId = entry.parentId;
    if (entry.children.length) out.children = entry.children;
    if (entry.toKey) out.toKey = entry.toKey;
    if (Object.keys(entry.keysByJur).length) out.keysByJur = entry.keysByJur;
    if (entry.keys.length) out.keys = entry.keys;
    if (!isBitsetEmpty(entry.br)) out.br = entry.br;
    if (entry.st) out.st = entry.st;
    compactIndex[id] = out;
  }

  return { speciesIndex: compactIndex, descriptions: slimDescriptions, classifications, bioregionCodes };
}

function escapeHtmlText(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ensureParagraphHtml(html) {
  if (!html) return '';
  const cleaned = stripInaccessibleFigureRefs(String(html)).trim();
  if (!cleaned) return '';
  if (/^<(?:p|ul|ol|div|blockquote)\b/i.test(cleaned)) return cleaned;
  return `<p>${cleaned}</p>`;
}

function formatFoaDescriptionHtml(foa) {
  if (!foa || typeof foa !== 'object') return null;
  const sections = [];

  const desc = ensureParagraphHtml(foa.description);
  if (desc) {
    sections.push(`<div class="description">${desc}</div>`);
  }

  const diag = ensureParagraphHtml(foa.diagnostic);
  if (diag) {
    sections.push(`<div class="diagnostic-features">${diag}</div>`);
  }

  const distParts = [];
  const dist = ensureParagraphHtml(foa.distribution);
  if (dist) distParts.push(dist);
  const habitat = ensureParagraphHtml(foa.habitat);
  if (habitat) distParts.push(habitat);
  const phenology = stripInaccessibleFigureRefs(foa.phenology || '').trim();
  if (phenology) {
    const inner = phenology.replace(/^<p>/i, '').replace(/<\/p>$/i, '').trim();
    if (inner) distParts.push(`<p><strong>Phenology:</strong> ${inner}</p>`);
  }
  if (distParts.length) {
    sections.push(`<div class="distribution-habitat">${distParts.join('')}</div>`);
  }

  const notes = ensureParagraphHtml(foa.notes);
  if (notes) {
    sections.push(`<div class="notes">${notes}</div>`);
  }

  if (!sections.length) return null;

  const sourceSuffix = foa.source ? ` — ${escapeHtmlText(foa.source)}` : '';
  sections.push(`<p class="description-source">Source: Flora of Australia (CC BY 4.0)${sourceSuffix}</p>`);
  return sections.join('');
}

async function hashFile(filePath) {
  const bytes = await fs.readFile(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { sha256, hash: sha256.slice(0, 12), bytes: bytes.byteLength };
}

async function buildManifest(webPublicDir) {
  const modulesDir = path.join(webPublicDir, 'modules');
  const moduleFiles = (await fs.readdir(modulesDir))
    .filter(name => name.endsWith('.js'))
    .sort()
    .map(name => `modules/${name}`);

  const shellRelativeFiles = [
    ...STATIC_SHELL_FILES.slice(0, 3),
    ...moduleFiles,
    ...STATIC_SHELL_FILES.slice(3)
  ];

  const shellEntries = [];
  const shellHasher = crypto.createHash('sha256');
  for (const relPath of shellRelativeFiles) {
    const absPath = path.join(webPublicDir, relPath);
    if (!(await fileExists(absPath))) continue;
    const { sha256 } = await hashFile(absPath);
    shellEntries.push(`./${relPath}`);
    shellHasher.update(`${relPath}:${sha256}\n`);
  }

  const dataEntries = [];
  const dataHasher = crypto.createHash('sha256');
  for (const bundle of DATA_BUNDLES) {
    const relPath = `data/${bundle.file}`;
    const absPath = path.join(webPublicDir, relPath);
    const { sha256, hash, bytes } = await hashFile(absPath);
    dataEntries.push({
      id: bundle.id,
      path: `./${relPath}`,
      url: `./${relPath}?v=${hash}`,
      hash,
      sha256,
      bytes
    });
    dataHasher.update(`${relPath}:${sha256}\n`);
  }

  const proseDir = path.join(webPublicDir, 'data', 'prose');
  if (await fileExists(proseDir)) {
    const shardFiles = (await fs.readdir(proseDir))
      .filter(name => /^\d+\.json$/.test(name))
      .sort();
    for (const fileName of shardFiles) {
      const shardId = fileName.replace(/\.json$/, '');
      const relPath = `data/prose/${fileName}`;
      const absPath = path.join(webPublicDir, relPath);
      const { sha256, hash, bytes } = await hashFile(absPath);
      dataEntries.push({
        id: `prose-${shardId}`,
        path: `./${relPath}`,
        url: `./${relPath}?v=${hash}`,
        hash,
        sha256,
        bytes
      });
      dataHasher.update(`${relPath}:${sha256}\n`);
    }
  }

  const dataHash = dataHasher.digest('hex').slice(0, 12);
  const shellHash = shellHasher.digest('hex').slice(0, 12);

  return {
    shellHash,
    dataHash,
    shell: ['./', ...shellEntries],
    data: dataEntries
  };
}

async function main() {
  const root = process.cwd();
  const dataDir = path.join(root, 'ausflora-data');
  const keybaseDir = path.join(root, 'keybase-data');
  const webDataDir = path.join(root, 'web', 'public', 'data');
  await fs.mkdir(webDataDir, { recursive: true });

  // 1. Load APC taxonomy + ALA counts + IBRA7 bioregions.
  const apcPath = path.join(dataDir, 'apc-taxonomy.json');
  const apcData = (await fileExists(apcPath)) ? await loadJSON(apcPath) : { taxa: {}, synonyms: {}, classifications: [] };
  const resolver = createApcResolver(apcData);

  const alaCountsPath = path.join(dataDir, 'ala-counts.json');
  const alaData = (await fileExists(alaCountsPath)) ? await loadJSON(alaCountsPath) : { taxa: {} };

  const bioregionsPath = path.join(dataDir, 'bioregions.json');
  const bioregionsData = (await fileExists(bioregionsPath))
    ? await loadJSON(bioregionsPath)
    : { regions: [] };
  const { pathToFileURL } = require('url');
  const { computeBioregionNeighbors, IBRA7_STATES } = await import(
    pathToFileURL(path.join(root, 'web', 'public', 'modules', 'bioregions.js')).href
  );
  if (Array.isArray(bioregionsData.regions) && bioregionsData.regions.length) {
    const neighborGraph = computeBioregionNeighbors(bioregionsData.regions);
    bioregionsData.regions = bioregionsData.regions.map(region => ({
      ...region,
      neighbors: neighborGraph.get(region.code) || []
    }));
  }
  const bioregionCodes = (bioregionsData.regions || []).map(r => r.code).filter(Boolean);
  const wordCount = wordCountForRegions(bioregionCodes.length);
  await writeJSON(path.join(webDataDir, 'bioregions.json'), bioregionsData);

  // Build state -> IBRA7 bitset lookup for fallback when a key has no ALA-backed taxa.
  const stateToBioregionMask = new Map();
  const allBioregionsMask = createBitset(wordCount);
  for (let idx = 0; idx < bioregionCodes.length; idx += 1) {
    const code = bioregionCodes[idx];
    setBit(allBioregionsMask, idx);
    for (const st of IBRA7_STATES[code] || []) {
      let m = stateToBioregionMask.get(st);
      if (!m) {
        m = createBitset(wordCount);
        stateToBioregionMask.set(st, m);
      }
      setBit(m, idx);
    }
  }

  // 2. Load KeyBase project index and compile all fetched dichotomous keys.
  const projectsPath = path.join(keybaseDir, 'projects.json');
  const projectsFile = (await fileExists(projectsPath)) ? await loadJSON(projectsPath) : { projects: {} };
  const projectMetaById = new Map();
  const keyIdToJur = new Map();
  for (const [pid, meta] of Object.entries(projectsFile.projects || {})) {
    projectMetaById.set(String(pid), meta);
    for (const kid of meta.keyIds || []) {
      keyIdToJur.set(String(kid), meta.code);
    }
  }

  const dichotomous = {};
  const editedById = new Map();
  let totalItems = 0;
  let resolvedItems = 0;

  if (await fileExists(keybaseDir)) {
    const scrapedKeyIds = (await fs.readdir(keybaseDir))
      .filter(name => /^\d+\.json$/.test(name))
      .map(name => name.replace(/\.json$/, ''))
      .sort((a, b) => Number(a) - Number(b));

    for (const id of scrapedKeyIds) {
      const filePath = path.join(keybaseDir, `${id}.json`);
      const key = await loadJSON(filePath);
      const normalized = key.keybase || key;
      const pid = normalized.project?.project_id ? String(normalized.project.project_id) : null;
      const jur = keyIdToJur.get(id) || (pid && projectMetaById.get(pid)?.code) || 'AU';
      editedById.set(id, lastEdited(normalized));
      const compiled = compileDichotomousKey(id, normalized, resolver, jur);
      // Skip empty stub keys with no leads (e.g. unpublished/placeholder KeyBase entries).
      if (!compiled.leads.length) continue;
      dichotomous[id] = compiled;

      for (const item of compiled.items) {
        if (!item.toKey) {
          totalItems += 1;
          if (item.taxonId) resolvedItems += 1;
        }
      }
    }
  }

  const searchableKeys = buildSearchableKeys(dichotomous, editedById);

  // Authoritative top-level flora root keys per jurisdiction.
  // Projects without a top-level flora key (WA, QLD, NT, ACT) are explicitly null
  // so the UI falls back to Flora of Australia (9837) instead of an arbitrary family/genus.
  const JURISDICTION_ROOT_KEYS = {
    AU: '9837',
    VIC: '1903',
    NSW: '5761',
    SA: '6308',
    TAS: '8500',
    WA: null,
    QLD: null,
    NT: null,
    ACT: null
  };

  // Build ordered jurisdictions summary.
  const jurisdictions = [];
  for (const code of JURISDICTION_ORDER) {
    const meta = [...projectMetaById.values()].find(p => p.code === code);
    if (!meta) continue;
    const jurKeys = searchableKeys.filter(k => k.jur === code);
    let rootKeyId = null;
    if (Object.prototype.hasOwnProperty.call(JURISDICTION_ROOT_KEYS, code)) {
      const pinned = JURISDICTION_ROOT_KEYS[code];
      rootKeyId = pinned && dichotomous[pinned] ? pinned : null;
    } else if (meta.rootKeyId && dichotomous[meta.rootKeyId]) {
      rootKeyId = String(meta.rootKeyId);
    }
    jurisdictions.push({
      code: meta.code,
      name: meta.name,
      fullName: meta.fullName,
      projectId: String(meta.id),
      rootKeyId,
      keyCount: jurKeys.length
    });
  }

  await writeJSON(path.join(webDataDir, 'dichotomous-keys.json'), {
    jurisdictions,
    searchableKeys,
    keys: dichotomous
  });

  // 3. Build species-index.json + descriptions.json.
  const { speciesIndex, descriptions, classifications } = buildSpeciesIndexAndDescriptions(
    dichotomous,
    apcData,
    alaData.taxa || {},
    bioregionCodes
  );

  await writeJSON(path.join(webDataDir, 'species-index.json'), {
    stateCodes: STATE_CODES,
    bioregionCodes,
    taxa: speciesIndex
  });
  await writeJSON(path.join(webDataDir, 'descriptions.json'), {
    ...(apcData.generatedAt ? { generatedAt: apcData.generatedAt } : {}),
    ...(classifications.length ? { classifications } : {}),
    taxa: descriptions
  });

  // 3b. Build sharded Flora of Australia prose bundles (data/prose/00.json..31.json).
  const { getProseShardId, PROSE_SHARD_COUNT } = await import(
    pathToFileURL(path.join(root, 'web', 'public', 'modules', 'species.js')).href
  );
  const foaPath = path.join(dataDir, 'foa-descriptions.json');
  const proseDir = path.join(webDataDir, 'prose');
  let proseCount = 0;
  if (await fileExists(foaPath)) {
    const foaData = await loadJSON(foaPath);
    const foaTaxa = foaData?.taxa || {};
    const shards = new Map();
    for (let i = 0; i < PROSE_SHARD_COUNT; i += 1) {
      shards.set(String(i).padStart(2, '0'), {});
    }
    for (const [taxonId, foa] of Object.entries(foaTaxa)) {
      if (!descriptions[taxonId]) continue;
      const html = formatFoaDescriptionHtml(foa);
      if (!html) continue;
      const shardId = getProseShardId(taxonId, PROSE_SHARD_COUNT);
      shards.get(shardId)[taxonId] = html;
      proseCount += 1;
    }
    if (proseCount > 0) {
      await fs.mkdir(proseDir, { recursive: true });
      for (const [shardId, shardData] of shards.entries()) {
        await writeJSON(path.join(proseDir, `${shardId}.json`), shardData);
      }
    } else if (await fileExists(proseDir)) {
      await fs.rm(proseDir, { recursive: true, force: true });
    }
  } else if (await fileExists(proseDir)) {
    await fs.rm(proseDir, { recursive: true, force: true });
  }
  console.log(`Built ${proseCount} Flora of Australia prose descriptions across ${proseCount > 0 ? PROSE_SHARD_COUNT : 0} shards.`);

  // 4. Compute recursive multi-word IBRA7 bitset + terminal taxon counts per dichotomous key.
  const keyStateMaskCache = new Map();
  function computeDichotomousKeyStateMask(keyId, visiting = new Set()) {
    const id = String(keyId);
    if (keyStateMaskCache.has(id)) return keyStateMaskCache.get(id);
    if (visiting.has(id)) return 0;
    const key = dichotomous[id];
    if (!key) return 0;
    visiting.add(id);
    let stMask = 0;
    for (const item of key.items || []) {
      if (item.toKey && dichotomous[String(item.toKey)]) {
        stMask |= computeDichotomousKeyStateMask(item.toKey, visiting);
      }
      if (item.taxonId && speciesIndex[item.taxonId]?.st) {
        stMask |= speciesIndex[item.taxonId].st;
      }
    }
    visiting.delete(id);
    if (visiting.size === 0) {
      keyStateMaskCache.set(id, stMask);
    }
    return stMask;
  }

  const keyMaskCache = new Map();
  function computeDichotomousKeyMask(keyId, visiting = new Set()) {
    const id = String(keyId);
    if (keyMaskCache.has(id)) return keyMaskCache.get(id);
    if (visiting.has(id)) return createBitset(wordCount);
    const key = dichotomous[id];
    if (!key) return createBitset(wordCount);
    visiting.add(id);
    const mask = createBitset(wordCount);
    for (const item of key.items || []) {
      if (item.toKey && dichotomous[String(item.toKey)]) {
        orBitset(mask, computeDichotomousKeyMask(item.toKey, visiting));
      }
      if (item.taxonId && speciesIndex[item.taxonId]?.br) {
        orBitset(mask, speciesIndex[item.taxonId].br);
      }
    }
    visiting.delete(id);
    // Fallback when no resolved taxa have ALA bioregion counts:
    // 1. Use IBRA7 bioregions of the resolved taxa's APC state distribution.
    // 2. Otherwise fall back to the key's own jurisdiction (or all of Australia for AU).
    if (visiting.size === 0 && isBitsetEmpty(mask)) {
      const stMask = computeDichotomousKeyStateMask(id);
      if (stMask) {
        for (let i = 0; i < STATE_CODES.length; i += 1) {
          if (stMask & (1 << i)) {
            const stBr = stateToBioregionMask.get(STATE_CODES[i]);
            if (stBr) orBitset(mask, stBr);
          }
        }
      }
      if (isBitsetEmpty(mask)) {
        const jurBr = key.jur && key.jur !== 'AU'
          ? stateToBioregionMask.get(key.jur)
          : allBioregionsMask;
        if (jurBr) orBitset(mask, jurBr);
      }
    }
    if (visiting.size === 0) {
      keyMaskCache.set(id, mask);
    }
    return mask;
  }

  const keyTerminalCountCache = new Map();
  function collectDichotomousTerminalTaxa(keyId, visiting = new Set()) {
    const id = String(keyId);
    if (keyTerminalCountCache.has(id)) return keyTerminalCountCache.get(id);
    if (visiting.has(id)) return new Set();
    const key = dichotomous[id];
    if (!key) return new Set();

    visiting.add(id);
    const itemsById = new Map((key.items || []).map(item => [item.id, item]));
    const leadsByParent = new Map();
    for (const lead of key.leads || []) {
      if (!leadsByParent.has(lead.parent)) leadsByParent.set(lead.parent, []);
      leadsByParent.get(lead.parent).push(lead);
    }

    const taxaSet = new Set();
    const seenNodes = new Set();
    const visitNode = nodeId => {
      if (seenNodes.has(nodeId)) return;
      seenNodes.add(nodeId);
      for (const lead of leadsByParent.get(nodeId) || []) {
        if (lead.text === '[link through]') continue;
        if (lead.item) {
          const item = itemsById.get(lead.item);
          if (!item) continue;
          const linkChild = (leadsByParent.get(lead.id) || []).find(
            c => c.text === '[link through]' && c.item
          );
          const via = linkChild ? itemsById.get(linkChild.item) || null : null;
          const targetKey = item.toKey || via?.toKey;
          if (targetKey != null && dichotomous[String(targetKey)]) {
            for (const tKey of collectDichotomousTerminalTaxa(targetKey, visiting)) {
              taxaSet.add(tKey);
            }
          } else {
            const taxonId = via?.taxonId || item.taxonId;
            if (taxonId) {
              taxaSet.add(taxonId);
            } else {
              taxaSet.add(`name:${String(via?.name || item.name || item.id).trim().toLowerCase()}`);
            }
          }
        } else {
          visitNode(lead.id);
        }
      }
    };

    if (key.root) visitNode(key.root);
    visiting.delete(id);
    if (visiting.size === 0) {
      keyTerminalCountCache.set(id, taxaSet);
    }
    return taxaSet;
  }

  // Enrich jurisdictions with species count from APC state bitmask.
  for (const j of jurisdictions) {
    const stateBit = STATE_BIT_BY_CODE.get(j.code) || 0;
    let spCount = 0;
    for (const entry of Object.values(speciesIndex)) {
      if (entry.rank !== 'SPECIES') continue;
      if (!stateBit || (entry.st && (entry.st & stateBit) !== 0)) {
        spCount += 1;
      }
    }
    j.speciesCount = spCount;
  }

  const rootKeyIds = new Set(jurisdictions.map(j => j.rootKeyId).filter(Boolean));
  const searchIndex = {
    stateCodes: STATE_CODES,
    bioregionCodes,
    jurisdictions,
    dichotomousKeys: searchableKeys
      .map(({ id, title, jur }) => {
        const scope = dichotomous[id]?.scope?.name || null;
        const scopeTaxonId = dichotomous[id]?.scope?.taxonId || null;
        const scopeEntry = scopeTaxonId ? speciesIndex[scopeTaxonId] : null;
        const aliases = collectKeyAliases(title, scope, scopeEntry);
        const br = computeDichotomousKeyMask(id);
        const taxaSet = collectDichotomousTerminalTaxa(id);
        const out = scope ? { id, title, scope, jur } : { id, title, jur };
        out.taxa = taxaSet.size;
        if (aliases.length) out.aliases = aliases;
        if (!isBitsetEmpty(br)) out.br = br;
        return out;
      })
      .sort((a, b) => {
        const aRoot = rootKeyIds.has(a.id) ? 0 : 1;
        const bRoot = rootKeyIds.has(b.id) ? 0 : 1;
        if (aRoot !== bRoot) return aRoot - bRoot;
        return a.title.localeCompare(b.title);
      })
  };
  await writeJSON(path.join(webDataDir, 'search-index.json'), searchIndex);

  // 5. Glossary (CC BY 4.0), minified with inaccessible printed figure refs removed.
  const glossaryPath = path.join(dataDir, 'glossary.json');
  if (await fileExists(glossaryPath)) {
    const rawGlossary = await loadJSON(glossaryPath);
    const cleanedGlossary = rawGlossary.map(term =>
      term?.definition
        ? { ...term, definition: stripInaccessibleFigureRefs(term.definition, { glossary: true }) }
        : term
    );
    await writeJSON(path.join(webDataDir, 'glossary.json'), cleanedGlossary);
  } else {
    await writeJSON(path.join(webDataDir, 'glossary.json'), []);
  }

  // 6. Content-addressed manifest for Service Worker and unified offline sync.
  const webPublicDir = path.join(root, 'web', 'public');
  const manifest = await buildManifest(webPublicDir);
  await writeJSON(path.join(webDataDir, 'manifest.json'), manifest);
  await fs.writeFile(
    path.join(webDataDir, 'sw-manifest.js'),
    `self.__AUSFLORA_MANIFEST__ = ${JSON.stringify(manifest, null, 2)};\n`
  );

  const pct = totalItems ? ((resolvedItems / totalItems) * 100).toFixed(1) : '0.0';
  console.log(
    `✅ AusFlora web data bundle generated (shell ${manifest.shellHash}, data ${manifest.dataHash}).`
  );
  console.log(
    `   Keys: ${Object.keys(dichotomous).length} across ${jurisdictions.length} jurisdictions | Terminal items resolved to APC: ${resolvedItems}/${totalItems} (${pct}%)`
  );
  console.log(
    `   Taxa: ${Object.keys(speciesIndex).length} | IBRA7 regions: ${bioregionCodes.length}`
  );
}

module.exports = {
  DATA_BUNDLES,
  STATE_CODES,
  buildManifest,
  createApcResolver,
  compileDichotomousKey,
  buildSearchableKeys,
  buildSpeciesIndexAndDescriptions,
  normalizeKeyTitle,
  normalizeTaxonLookup,
  stripInaccessibleFigureRefs
};

if (require.main === module) {
  main().catch(error => {
    console.error('Error generating web data bundle:', error.message);
    process.exit(1);
  });
}
