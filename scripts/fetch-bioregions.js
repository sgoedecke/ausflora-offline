#!/usr/bin/env node

// Fetches Australia's 89 IBRA7 bioregion polygons from ALA Spatial (cl1048, CC BY 4.0),
// Douglas-Peucker simplifies them, and projects continental Australia + Tasmania into a
// compact national SVG payload at ausflora-data/bioregions.json.
//
// External island bioregions far outside continental Australia + Tasmania
// (Subantarctic Islands, Pacific Subtropical Islands, Indian Tropical Islands)
// are retained in `regions` with empty polygons so all 89 IBRA7 regions remain
// selectable and countable without squashing the national map viewport.
//
// Usage:
//   node scripts/fetch-bioregions.js

const fs = require('fs').promises;
const path = require('path');

const FIELD_ENDPOINT = 'https://spatial.ala.org.au/ws/field/cl1048';
const SHAPE_ENDPOINT = 'https://spatial.ala.org.au/ws/shape/geojson';
const CONCURRENCY = 5;
const REQUEST_DELAY_MS = 100;
const SIMPLIFY_TOLERANCE_DEG = 0.08;
const MIN_RING_AREA_SQ_DEG = 0.015;

// Continental Australia + Tasmania bounding envelope for SVG map viewport.
const MAINLAND_BOUNDS = {
  minLon: 111.0,
  maxLon: 156.0,
  minLat: -45.0,
  maxLat: -9.0
};

// Official IBRA7 3-letter codes by ALA cl1048 region name.
const IBRA7_CODES = {
  'Arnhem Coast': 'ARC',
  'Arnhem Plateau': 'ARP',
  'Australian Alps': 'AUA',
  'Avon Wheatbelt': 'AVW',
  'Ben Lomond': 'BEL',
  'Brigalow Belt North': 'BBN',
  'Brigalow Belt South': 'BBS',
  'Broken Hill Complex': 'BHC',
  'Burt Plain': 'BRT',
  'Cape York Peninsula': 'CYP',
  'Carnarvon': 'CAR',
  'Central Arnhem': 'CEA',
  'Central Kimberley': 'CEK',
  'Central Mackay Coast': 'CMC',
  'Central Ranges': 'CER',
  'Channel Country': 'CHC',
  'Cobar Peneplain': 'COP',
  'Coolgardie': 'COO',
  'Coral Sea': 'COR',
  'Daly Basin': 'DAB',
  'Dampierland': 'DAL',
  'Darling Riverine Plains': 'DRP',
  'Darwin Coastal': 'DAC',
  'Davenport Murchison Ranges': 'DMR',
  'Desert Uplands': 'DEU',
  'Einasleigh Uplands': 'EIU',
  'Esperance Plains': 'ESP',
  'Eyre Yorke Block': 'EYB',
  'Finke': 'FIN',
  'Flinders Lofty Block': 'FLB',
  'Furneaux': 'FUR',
  'Gascoyne': 'GAS',
  'Gawler': 'GAW',
  'Geraldton Sandplains': 'GES',
  'Gibson Desert': 'GID',
  'Great Sandy Desert': 'GSD',
  'Great Victoria Desert': 'GVD',
  'Gulf Coastal': 'GUC',
  'Gulf Fall and Uplands': 'GFU',
  'Gulf Plains': 'GUP',
  'Hampton': 'HAM',
  'Indian Tropical Islands': 'ITI',
  'Jarrah Forest': 'JAF',
  'Kanmantoo': 'KAN',
  'King': 'KIN',
  'Little Sandy Desert': 'LSD',
  'MacDonnell Ranges': 'MAC',
  'Mallee': 'MAL',
  'Mitchell Grass Downs': 'MGD',
  'Mount Isa Inlier': 'MII',
  'Mulga Lands': 'MUL',
  'Murchison': 'MUR',
  'Murray Darling Depression': 'MDD',
  'Nandewar': 'NAN',
  'Naracoorte Coastal Plain': 'NCP',
  'New England Tablelands': 'NET',
  'Northern Kimberley': 'NOK',
  'NSW North Coast': 'NNC',
  'NSW South Western Slopes': 'NSS',
  'Nullarbor': 'NUL',
  'Ord Victoria Plain': 'OVP',
  'Pacific Subtropical Islands': 'PSI',
  'Pilbara': 'PIL',
  'Pine Creek': 'PCK',
  'Riverina': 'RIV',
  'Simpson Strzelecki Dunefields': 'SSD',
  'South East Coastal Plain': 'SCP',
  'South East Corner': 'SEC',
  'South Eastern Highlands': 'SEH',
  'South Eastern Queensland': 'SEQ',
  'Stony Plains': 'STP',
  'Sturt Plateau': 'STU',
  'Subantarctic Islands': 'SAI',
  'Swan Coastal Plain': 'SWA',
  'Sydney Basin': 'SYB',
  'Tanami': 'TAN',
  'Tasmanian Central Highlands': 'TCH',
  'Tasmanian Northern Midlands': 'TNM',
  'Tasmanian Northern Slopes': 'TNS',
  'Tasmanian South East': 'TSE',
  'Tasmanian Southern Ranges': 'TSR',
  'Tasmanian West': 'TWE',
  'Tiwi Cobourg': 'TIW',
  'Victoria Bonaparte': 'VIB',
  'Victorian Midlands': 'VIM',
  'Victorian Volcanic Plain': 'VVP',
  'Warren': 'WAR',
  'Wet Tropics': 'WET',
  'Yalgoo': 'YAL'
};

const root = path.resolve(__dirname, '..');
const outPath = path.join(root, 'ausflora-data', 'bioregions.json');

async function fetchJsonWithRetry(url, label) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'ausflora-offline' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`Retrying ${label} (${attempt}/3): ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
}

function perpDistSq(p, a, b) {
  let dx = b[0] - a[0];
  let dy = b[1] - a[1];
  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      a = b;
    } else if (t > 0) {
      dx = p[0] - (a[0] + dx * t);
      dy = p[1] - (a[1] + dy * t);
      return dx * dx + dy * dy;
    }
  }
  dx = p[0] - a[0];
  dy = p[1] - a[1];
  return dx * dx + dy * dy;
}

function simplifyDP(pts, sqTol) {
  if (pts.length <= 2) return pts;
  let maxSq = 0;
  let idx = 0;
  const last = pts.length - 1;
  for (let i = 1; i < last; i += 1) {
    const d = perpDistSq(pts[i], pts[0], pts[last]);
    if (d > maxSq) {
      maxSq = d;
      idx = i;
    }
  }
  if (maxSq > sqTol) {
    const left = simplifyDP(pts.slice(0, idx + 1), sqTol);
    const right = simplifyDP(pts.slice(idx), sqTol);
    return left.slice(0, -1).concat(right);
  }
  return [pts[0], pts[last]];
}

function ringAreaSqDeg(ring) {
  let area = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(area) / 2;
}

function ringInMainlandBounds(ring) {
  if (!Array.isArray(ring) || !ring.length) return false;
  let sumLon = 0;
  let sumLat = 0;
  for (const [lon, lat] of ring) {
    sumLon += lon;
    sumLat += lat;
  }
  const cLon = sumLon / ring.length;
  const cLat = sumLat / ring.length;
  return (
    cLon >= MAINLAND_BOUNDS.minLon &&
    cLon <= MAINLAND_BOUNDS.maxLon &&
    cLat >= MAINLAND_BOUNDS.minLat &&
    cLat <= MAINLAND_BOUNDS.maxLat
  );
}

function simplifyRing(ring, tol, minArea = MIN_RING_AREA_SQ_DEG) {
  if (!Array.isArray(ring) || ring.length < 4) return null;
  if (ringAreaSqDeg(ring) < minArea) return null;
  const open = ring.slice(0, -1);
  const half = Math.floor(open.length / 2);
  const sqTol = tol * tol;
  const first = simplifyDP(open.slice(0, half + 1), sqTol);
  const second = simplifyDP(open.slice(half).concat([open[0]]), sqTol);
  const merged = first.slice(0, -1).concat(second.slice(0, -1));
  if (merged.length < 3) return null;
  return merged;
}

function extractMainlandPolygons(geometry) {
  if (!geometry) return [];
  const rawPolygons =
    geometry.type === 'Polygon'
      ? [geometry.coordinates]
      : geometry.type === 'MultiPolygon'
        ? geometry.coordinates || []
        : [];
  const polygons = [];
  for (const poly of rawPolygons) {
    if (!poly?.[0] || !ringInMainlandBounds(poly[0])) continue;
    const outer = simplifyRing(poly[0], SIMPLIFY_TOLERANCE_DEG);
    if (!outer) continue;
    const holes = [];
    for (let h = 1; h < poly.length; h += 1) {
      const hole = simplifyRing(poly[h], SIMPLIFY_TOLERANCE_DEG);
      if (hole) holes.push(hole);
    }
    polygons.push([outer, ...holes]);
  }
  if (!polygons.length && rawPolygons.length) {
    let bestRing = null;
    let bestArea = 0;
    for (const poly of rawPolygons) {
      if (!poly?.[0] || !ringInMainlandBounds(poly[0])) continue;
      const area = ringAreaSqDeg(poly[0]);
      if (area > bestArea) {
        bestArea = area;
        bestRing = poly[0];
      }
    }
    if (bestRing) {
      const outer = simplifyRing(bestRing, SIMPLIFY_TOLERANCE_DEG * 0.5, 0);
      if (outer) polygons.push([outer]);
    }
  }
  return polygons;
}

function deriveCode(name, usedCodes) {
  const mapped = IBRA7_CODES[name];
  if (mapped && !usedCodes.has(mapped)) {
    usedCodes.add(mapped);
    return mapped;
  }
  const letters = String(name || 'UNK').replace(/[^A-Za-z]/g, '').toUpperCase();
  let candidate = letters.slice(0, 3).padEnd(3, 'X');
  let suffix = 1;
  while (usedCodes.has(candidate)) {
    candidate = `${letters.slice(0, 2)}${suffix}`;
    suffix += 1;
  }
  usedCodes.add(candidate);
  return candidate;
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

async function main() {
  console.log('Fetching IBRA7 region list from ALA Spatial (cl1048)...');
  const field = await fetchJsonWithRetry(FIELD_ENDPOINT, 'ALA cl1048 field');
  const objects = (field.objects || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  console.log(`Found ${objects.length} IBRA7 regions. Downloading GeoJSON shapes...`);

  const usedCodes = new Set();
  const rawRegions = await runPool(objects, CONCURRENCY, async (obj, idx) => {
    const code = deriveCode(obj.name, usedCodes);
    const geojson = await fetchJsonWithRetry(`${SHAPE_ENDPOINT}/${obj.pid}`, `GeoJSON ${obj.name}`);
    const geometry = geojson?.geometry || geojson;
    const polygons = extractMainlandPolygons(geometry);
    if ((idx + 1) % 15 === 0 || idx + 1 === objects.length) {
      console.log(`  [${idx + 1}/${objects.length}] ${code} ${obj.name} (${polygons.length} polygons)`);
    }
    return {
      code,
      name: obj.name,
      pid: String(obj.pid),
      polygons
    };
  });

  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const region of rawRegions) {
    for (const poly of region.polygons) {
      for (const ring of poly) {
        for (const [lon, lat] of ring) {
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
      }
    }
  }

  const pad = 12;
  const width = 600;
  const midLat = (minLat + maxLat) / 2;
  const cosLat = Math.cos((midLat * Math.PI) / 180);
  const spanX = (maxLon - minLon) * cosLat;
  const spanY = maxLat - minLat;
  const scale = (width - pad * 2) / spanX;
  const height = Math.round(spanY * scale + pad * 2);

  const projectPoint = ([lon, lat]) => [
    Math.round(((lon - minLon) * cosLat * scale + pad) * 10) / 10,
    Math.round(((maxLat - lat) * scale + pad) * 10) / 10
  ];

  const regions = rawRegions
    .map(region => ({
      code: region.code,
      name: region.name,
      polygons: region.polygons.map(poly =>
        poly.map(ring => {
          const flat = [];
          for (const pt of ring) {
            const [x, y] = projectPoint(pt);
            flat.push(x, y);
          }
          return flat;
        })
      )
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'IBRA7 Regions via ALA Spatial cl1048 (CC BY 4.0)',
    projection: {
      width,
      height,
      pad,
      minLon: Math.round(minLon * 10000) / 10000,
      maxLon: Math.round(maxLon * 10000) / 10000,
      minLat: Math.round(minLat * 10000) / 10000,
      maxLat: Math.round(maxLat * 10000) / 10000,
      cosLat: Math.round(cosLat * 1000000) / 1000000,
      scale: Math.round(scale * 10000) / 10000
    },
    regions
  };

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(payload));
  const stat = await fs.stat(outPath);
  const plotted = regions.filter(r => r.polygons.length > 0).length;
  console.log(
    `Saved ${regions.length} IBRA7 bioregions (${plotted} plotted on national SVG ${width}x${height}) to ${outPath} (${(stat.size / 1024).toFixed(1)} KB)`
  );
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error fetching IBRA7 bioregions:', error.message);
    process.exit(1);
  });
}

module.exports = { IBRA7_CODES, deriveCode };
