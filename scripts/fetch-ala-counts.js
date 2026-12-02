#!/usr/bin/env node

// Fetches per-IBRA7-bioregion Plantae species/taxon occurrence counts from the
// Atlas of Living Australia (ALA) Biocache API using the indexed `cl1048` field
// (CC BY 4.0), and saves compact per-taxon IBRA7 count maps into
// ausflora-data/ala-counts.json.
//
// Usage:
//   node scripts/fetch-ala-counts.js

const fs = require('fs').promises;
const path = require('path');

const ALA_FACETS_ENDPOINT = 'https://biocache-ws.ala.org.au/ws/occurrences/facets';
const CONCURRENCY = 4;
const REQUEST_DELAY_MS = 120;

const root = path.resolve(__dirname, '..');
const bioregionsPath = path.join(root, 'ausflora-data', 'bioregions.json');
const apcPath = path.join(root, 'ausflora-data', 'apc-taxonomy.json');
const outPath = path.join(root, 'ausflora-data', 'ala-counts.json');

const INFRASPECIFIC_RANKS = new Set(['SUBSPECIES', 'VARIETY', 'FORM']);

function normalizeTaxonLookupName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b(?:ssp\.?|subspecies)\b/gi, 'subsp.')
    .toLowerCase();
}

async function fetchWithRetry(url, label) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'ausflora-offline' }
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}${body ? `: ${body.slice(0, 160)}` : ''}`);
      }
      return await response.json();
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`Retrying ${label} (${attempt}/3): ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
}

async function fetchRegionFacets(region) {
  const params = new URLSearchParams({
    q: 'kingdom:Plantae',
    fq: `cl1048:"${region.name}"`,
    qualityProfile: 'ALA',
    facets: 'species,taxon_name',
    flimit: '25000'
  });
  const data = await fetchWithRetry(
    `${ALA_FACETS_ENDPOINT}?${params.toString()}`,
    `ALA cl1048 (${region.code} ${region.name})`
  );

  const species = new Map();
  const taxonName = new Map();
  for (const facet of data || []) {
    const target =
      facet.fieldName === 'species'
        ? species
        : facet.fieldName === 'taxon_name'
          ? taxonName
          : null;
    if (!target) continue;
    for (const row of facet.fieldResult || []) {
      const label = typeof row?.label === 'string' ? normalizeTaxonLookupName(row.label) : '';
      const count = Number(row?.count);
      if (label && Number.isInteger(count) && count > 0) {
        target.set(label, (target.get(label) || 0) + count);
      }
    }
  }
  return { species, taxonName };
}

function lookupTaxonCount(taxon, regionFacets) {
  if (!taxon?.name || !regionFacets) return 0;
  const key = normalizeTaxonLookupName(taxon.name);
  if (!key) return 0;
  const isInfra = INFRASPECIFIC_RANKS.has(taxon.rank) || /\b(?:subsp\.|var\.|f\.)\b/.test(key);
  if (isInfra) {
    return regionFacets.taxonName.get(key) || 0;
  }
  return regionFacets.species.get(key) || regionFacets.taxonName.get(key) || 0;
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function runOne() {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx], idx);
      if (REQUEST_DELAY_MS) {
        await new Promise(resolve => setTimeout(resolve, REQUEST_DELAY_MS));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runOne));
  return results;
}

function attachAlaCountsToApc(apcTaxa, regions, facetsByCode) {
  const countsByTaxon = {};
  let taxaMatched = 0;
  let pairsTotal = 0;

  for (const [id, taxon] of Object.entries(apcTaxa || {})) {
    if (!taxon?.name) continue;
    if (
      taxon.rank &&
      taxon.rank !== 'SPECIES' &&
      !INFRASPECIFIC_RANKS.has(taxon.rank)
    ) {
      continue;
    }

    const counts = {};
    for (const region of regions) {
      const c = lookupTaxonCount(taxon, facetsByCode.get(region.code));
      if (c > 0) {
        counts[region.code] = c;
        pairsTotal += 1;
      }
    }
    if (Object.keys(counts).length) {
      countsByTaxon[id] = counts;
      taxaMatched += 1;
    }
  }

  return { countsByTaxon, taxaMatched, pairsTotal };
}

async function main() {
  const bioregionsData = JSON.parse(await fs.readFile(bioregionsPath, 'utf8'));
  const apcData = JSON.parse(await fs.readFile(apcPath, 'utf8'));
  const regions = bioregionsData.regions || [];

  console.log(`Fetching ALA Plantae occurrence facets for ${regions.length} IBRA7 bioregions...`);
  const facetsByCode = new Map();

  await runPool(regions, CONCURRENCY, async (region, idx) => {
    const facets = await fetchRegionFacets(region);
    facetsByCode.set(region.code, facets);
    if ((idx + 1) % 15 === 0 || idx + 1 === regions.length) {
      console.log(
        `  [${idx + 1}/${regions.length}] ${region.code} (${region.name}): ${facets.species.size} species, ${facets.taxonName.size} taxon_name`
      );
    }
  });

  const { countsByTaxon, taxaMatched, pairsTotal } = attachAlaCountsToApc(
    apcData.taxa,
    regions,
    facetsByCode
  );

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'Atlas of Living Australia Biocache cl1048 facets (CC BY 4.0)',
    taxa: countsByTaxon
  };

  await fs.writeFile(outPath, JSON.stringify(payload));
  const stat = await fs.stat(outPath);
  console.log(
    `Saved ALA IBRA7 counts for ${taxaMatched} taxa (${pairsTotal} taxon-bioregion pairs) to ${outPath} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`
  );
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error fetching ALA counts:', error.message);
    process.exit(1);
  });
}

module.exports = {
  normalizeTaxonLookupName,
  lookupTaxonCount,
  attachAlaCountsToApc
};
