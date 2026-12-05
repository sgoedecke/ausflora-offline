import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  ringToPath,
  polygonsToPath,
  projectCoords,
  unprojectPoint,
  pointInRing,
  pointInRegion,
  findRegionAtPoint,
  findRegionInteriorPoint,
  kmToSvgRadius,
  circleIntersectsRegion,
  findRegionsInCircle,
  formatLocationAreaLabel,
  formatLocationShortLabel,
  normalizeTaxonBioregions,
  DENSITY_BUCKETS,
  getDensityLevel,
  computeBioregionNeighbors,
  findNeighborRegions,
  LOCATION_STORAGE_KEY,
  LocationTracker,
  createBioregionMap,
  createLocationPickerMap
} from '../web/public/modules/bioregions.js';
import {
  bitsetFromCodes,
  createBitset,
  setBit,
  hasBit,
  bitsetIntersects,
  isBitsetEmpty,
  orBitset
} from '../web/public/modules/bitset.js';

const bioregionsData = JSON.parse(await fs.readFile(new URL('../ausflora-data/bioregions.json', import.meta.url), 'utf8'));

test('bundled bioregions.json has all 89 Australian IBRA7 bioregions with valid geometry', () => {
  assert.equal(bioregionsData.regions.length, 89);
  assert.ok(bioregionsData.projection.width > 0);
  assert.ok(bioregionsData.projection.height > 0);

  const codes = new Set(bioregionsData.regions.map(r => r.code));
  assert.equal(codes.size, 89);
  for (const expected of ['SCP', 'SYB', 'SWA', 'MAC', 'SEQ', 'SEH', 'MDD', 'AUA', 'CYP', 'TSE']) {
    assert.ok(codes.has(expected), `expected IBRA7 bioregion ${expected}`);
  }
  // 87 mainland + Tasmania regions have projected SVG polygons; 2 distant offshore
  // territories (PSI, SAI) lie outside the mainland+Tasmania bbox.
  let mappedCount = 0;
  for (const region of bioregionsData.regions) {
    assert.ok(region.name.length > 0);
    assert.ok(Array.isArray(region.polygons), `${region.code} has polygons array`);
    if (region.polygons.length > 0) {
      mappedCount += 1;
      assert.ok(polygonsToPath(region.polygons).startsWith('M'), `${region.code} converts to SVG path`);
    }
  }
  assert.equal(mappedCount, 87);
});

test('multi-word bitset supports all 89 IBRA7 bioregion indices without 32-bit overflow', () => {
  const codeToIndex = new Map(bioregionsData.regions.map((r, i) => [r.code, i]));
  const lowCode = bioregionsData.regions[0].code;
  const midCode = bioregionsData.regions[45].code;
  const highCode = bioregionsData.regions[88].code;

  const bs = bitsetFromCodes([lowCode, midCode, highCode], codeToIndex);
  assert.equal(bs.length, 3);
  assert.equal(isBitsetEmpty(bs), false);
  assert.equal(hasBit(bs, 0), true);
  assert.equal(hasBit(bs, 45), true);
  assert.equal(hasBit(bs, 88), true);
  assert.equal(hasBit(bs, 31), false);
  assert.equal(hasBit(bs, 64), false);

  const other = createBitset();
  setBit(other, 88);
  assert.equal(bitsetIntersects(bs, other), true);

  const lowOnly = createBitset();
  setBit(lowOnly, 0);
  setBit(lowOnly, 45);
  assert.equal(bitsetIntersects(lowOnly, other), false);

  const combined = createBitset();
  orBitset(combined, lowOnly);
  orBitset(combined, other);
  assert.equal(hasBit(combined, 0), true);
  assert.equal(hasBit(combined, 45), true);
  assert.equal(hasBit(combined, 88), true);
});

test('ringToPath formats flat coordinate arrays into closed SVG paths', () => {
  assert.equal(ringToPath([0, 0, 10, 0, 10, 10]), 'M0 0L10 0L10 10Z');
  assert.equal(ringToPath([0, 0, 10, 0]), '');
});

test('pointInRing and pointInRegion handle outer rings and holes', () => {
  const outer = [0, 0, 100, 0, 100, 100, 0, 100];
  const hole = [30, 30, 70, 30, 70, 70, 30, 70];
  const region = { code: 'Test', name: 'Test', polygons: [[outer, hole]] };

  assert.equal(pointInRing(15, 15, outer), true);
  assert.equal(pointInRing(150, 15, outer), false);
  assert.equal(pointInRegion(15, 15, region), true);
  assert.equal(pointInRegion(50, 50, region), false);
});

test('projectCoords and findRegionAtPoint locate real Australian places and reject overseas coords', () => {
  const { projection, regions } = bioregionsData;

  const places = [
    { lat: -37.8136, lon: 144.9631, expected: 'SCP' },
    { lat: -33.8688, lon: 151.2093, expected: 'SYB' },
    { lat: -31.9505, lon: 115.8605, expected: 'SWA' },
    { lat: -23.698, lon: 133.8807, expected: 'MAC' },
    { lat: -27.4698, lon: 153.0251, expected: 'SEQ' },
    { lat: -35.2809, lon: 149.13, expected: 'SEH' }
  ];

  for (const place of places) {
    const pt = projectCoords(place.lat, place.lon, projection);
    assert.ok(pt, `expected projected point for ${place.expected}`);
    const region = findRegionAtPoint(pt.x, pt.y, regions);
    assert.equal(region?.code, place.expected);
  }

  const outside = [
    { name: 'Auckland', lat: -36.8485, lon: 174.7633 },
    { name: 'London', lat: 51.5072, lon: -0.1276 },
    { name: 'Indian Ocean', lat: -30.0, lon: 100.0 }
  ];
  for (const loc of outside) {
    const pt = projectCoords(loc.lat, loc.lon, projection);
    const region = pt ? findRegionAtPoint(pt.x, pt.y, regions) : null;
    assert.equal(region, null, `${loc.name} should not match an Australian bioregion`);
  }
});

test('normalizeTaxonBioregions supports national { p, c } payloads and fallback codes', () => {
  const withPresent = normalizeTaxonBioregions({ p: ['SCP', 'SYB'], c: { SCP: 120, SYB: 5 } });
  assert.equal(withPresent.statusByCode.get('SCP'), 'present');
  assert.equal(withPresent.statusByCode.get('SYB'), 'present');
  assert.equal(withPresent.counts.total, 2);
  assert.equal(withPresent.hasDensityData, true);
  assert.equal(withPresent.recordsByCode.get('SCP'), 120);

  const fallback = normalizeTaxonBioregions(null, ['SWA', 'MAC', 'SWA']);
  assert.equal(fallback.statusByCode.get('SWA'), 'present');
  assert.equal(fallback.statusByCode.get('MAC'), 'present');
  assert.deepEqual(fallback.counts, { native: 0, introduced: 0, uncertain: 0, present: 2, total: 2 });

  const empty = normalizeTaxonBioregions(null, []);
  assert.equal(empty.counts.total, 0);
});

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    _map: map
  };
}

test('unprojectPoint inverts projectCoords and findRegionInteriorPoint lands inside all 89 bioregions', () => {
  const { projection, regions } = bioregionsData;

  const sample = { lat: -37.8136, lon: 144.9631 };
  const projected = projectCoords(sample.lat, sample.lon, projection);
  const unprojected = unprojectPoint(projected.x, projected.y, projection);
  assert.ok(Math.abs(unprojected.lat - sample.lat) < 1e-6);
  assert.ok(Math.abs(unprojected.lon - sample.lon) < 1e-6);
  assert.equal(unprojectPoint(-500, -500, projection), null);

  let verifiedCount = 0;
  for (const region of regions) {
    if (!region.polygons.length) continue;
    const pt = findRegionInteriorPoint(region);
    assert.ok(pt, `expected interior point for ${region.code}`);
    assert.equal(pointInRegion(pt.x, pt.y, region), true, `interior point must fall inside ${region.code}`);
    const coords = unprojectPoint(pt.x, pt.y, projection);
    assert.ok(coords, `interior point for ${region.code} must unproject within Australia bounds`);
    verifiedCount += 1;
  }
  assert.equal(verifiedCount, 87);
});

test('LocationTracker persists manual selections, never auto-prompts GPS, handles explicit GPS opt-in, and clears cleanly', async () => {
  const storage = createMemoryStorage();
  let geoCalls = 0;
  const fakeNav = {
    geolocation: {
      getCurrentPosition(success) {
        geoCalls += 1;
        success({ coords: { latitude: -37.8136, longitude: 144.9631 } });
      }
    }
  };

  // Creating a tracker and reading/subscribing never triggers geolocation.
  const tracker = new LocationTracker({ storage, navigatorObj: fakeNav, windowObj: null });
  assert.equal(tracker.getLocation(), null);
  assert.equal(geoCalls, 0);

  const updates = [];
  let firstAlive = true;
  tracker.subscribe(loc => updates.push(loc), () => firstAlive);
  assert.equal(tracker.listeners.size, 1);

  // Manual point click inside Alice Springs (MacDonnell Ranges).
  const alicePt = projectCoords(-23.698, 133.8807, bioregionsData.projection);
  const manualRes = tracker.setManualPoint(alicePt.x, alicePt.y, bioregionsData);
  assert.equal(manualRes.ok, true);
  assert.equal(manualRes.location.source, 'manual');
  assert.equal(manualRes.location.bioregionCode, 'MAC');
  assert.equal(manualRes.location.bioregionName, 'MacDonnell Ranges');
  assert.equal(geoCalls, 0);
  assert.equal(updates.length, 1);

  // Persists across reload into a fresh LocationTracker instance.
  const reloaded = new LocationTracker({ storage, navigatorObj: fakeNav, windowObj: null });
  assert.equal(reloaded.getLocation()?.bioregionCode, 'MAC');
  assert.equal(reloaded.getLocation()?.source, 'manual');
  assert.ok(Math.abs(reloaded.coords.lat - -23.698) < 1e-4);

  // Clicking outside Australia leaves saved location untouched.
  const outsideRes = tracker.setManualPoint(5, 5, bioregionsData);
  assert.equal(outsideRes.ok, false);
  assert.equal(outsideRes.reason, 'outside-australia');
  assert.equal(tracker.getLocation()?.bioregionCode, 'MAC');

  // Manual region dropdown selection works for any IBRA7 region.
  const regionRes = tracker.setManualRegion('AUA', bioregionsData);
  assert.equal(regionRes.ok, true);
  assert.equal(regionRes.location.bioregionCode, 'AUA');
  assert.equal(regionRes.location.bioregionName, 'Australian Alps');

  // Detached listener is pruned on next subscribe.
  firstAlive = false;
  tracker.subscribe(() => {}, () => true);
  assert.equal(tracker.listeners.size, 1);

  // Explicit GPS opt-in invokes geolocation and saves GPS location.
  const gpsRes = await tracker.requestGpsLocation(bioregionsData);
  assert.equal(geoCalls, 1);
  assert.equal(gpsRes.ok, true);
  assert.equal(gpsRes.location.source, 'gps');
  assert.equal(gpsRes.location.bioregionCode, 'SCP');

  // Explicit GPS outside Australia returns outside-australia without clobbering saved location.
  const outsideTracker = new LocationTracker({
    storage,
    navigatorObj: {
      geolocation: {
        getCurrentPosition(success) {
          success({ coords: { latitude: -36.8485, longitude: 174.7633 } });
        }
      }
    },
    windowObj: null
  });
  const nzRes = await outsideTracker.requestGpsLocation(bioregionsData);
  assert.equal(nzRes.ok, false);
  assert.equal(nzRes.reason, 'outside-australia');
  assert.equal(outsideTracker.getLocation()?.bioregionCode, 'SCP');

  // Permission denial returns reason='denied' cleanly.
  const deniedTracker = new LocationTracker({
    storage: createMemoryStorage(),
    navigatorObj: {
      geolocation: {
        getCurrentPosition(_success, error) {
          error({ code: 1 });
        }
      }
    },
    windowObj: null
  });
  const deniedRes = await deniedTracker.requestGpsLocation(bioregionsData);
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.reason, 'denied');

  // Race guard: manual selection or clear while GPS is pending supersedes the stale GPS fix.
  let resolveSlowGps;
  const raceTracker = new LocationTracker({
    storage: createMemoryStorage(),
    navigatorObj: {
      geolocation: {
        getCurrentPosition(success) {
          resolveSlowGps = () => success({ coords: { latitude: -37.8136, longitude: 144.9631 } });
        }
      }
    },
    windowObj: null
  });
  const pendingGps = raceTracker.requestGpsLocation(bioregionsData);
  raceTracker.setManualRegion('AUA', bioregionsData);
  resolveSlowGps();
  const raceResult = await pendingGps;
  assert.equal(raceResult.ok, false);
  assert.equal(raceResult.reason, 'superseded');
  assert.equal(raceTracker.getLocation()?.bioregionCode, 'AUA');

  // Clearing removes both memory and localStorage state.
  tracker.clearLocation();
  assert.equal(tracker.getLocation(), null);
  assert.equal(tracker.coords, null);
  assert.equal(storage.getItem(LOCATION_STORAGE_KEY), null);

  // Malformed localStorage payload is safely ignored.
  storage.setItem(LOCATION_STORAGE_KEY, '{bad json');
  const corruptTracker = new LocationTracker({ storage, navigatorObj: null, windowObj: null });
  assert.equal(corruptTracker.getLocation(), null);
});

test('circle area selection finds intersecting bioregions and persists radius + multi-bioregion set', () => {
  const { projection } = bioregionsData;
  const melbournePt = projectCoords(-37.8136, 144.9631, projection);
  assert.ok(melbournePt);
  assert.ok(kmToSvgRadius(100, projection) > 5);

  const pinRegions = findRegionsInCircle(melbournePt.x, melbournePt.y, 0, bioregionsData);
  assert.deepEqual(
    pinRegions.map(r => r.code),
    ['SCP']
  );

  const areaRegions = findRegionsInCircle(melbournePt.x, melbournePt.y, 150, bioregionsData);
  const areaCodes = areaRegions.map(r => r.code);
  assert.equal(areaCodes[0], 'SCP', 'center bioregion should appear first');
  assert.ok(areaCodes.length >= 3, `expected >= 3 bioregions within 150 km of Melbourne, got ${areaCodes.join(', ')}`);
  assert.ok(areaCodes.includes('VIM'));
  assert.ok(areaCodes.includes('SEH'));

  const outer = [0, 0, 100, 0, 100, 100, 0, 100];
  const hole = [30, 30, 70, 30, 70, 70, 30, 70];
  const holed = { code: 'H', name: 'Holed', polygons: [[outer, hole]] };
  assert.equal(circleIntersectsRegion(50, 50, 10, holed), false);
  assert.equal(circleIntersectsRegion(50, 50, 22, holed), true);

  const storage = createMemoryStorage();
  const tracker = new LocationTracker({ storage, navigatorObj: null, windowObj: null });
  const pinRes = tracker.setManualPoint(melbournePt.x, melbournePt.y, bioregionsData);
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.location.radiusKm, 0);
  assert.deepEqual(pinRes.location.bioregionCodes, ['SCP']);

  const radiusRes = tracker.setRadiusKm(150, bioregionsData);
  assert.equal(radiusRes.ok, true);
  assert.equal(radiusRes.location.radiusKm, 150);
  assert.deepEqual(radiusRes.location.bioregionCodes, areaCodes);
  assert.match(formatLocationAreaLabel(radiusRes.location), /^150 km around South East Coastal Plain \(\d+ bioregions\)$/);
  assert.equal(formatLocationShortLabel(radiusRes.location), `South East Coastal Plain +${areaCodes.length - 1}`);

  const reloaded = new LocationTracker({ storage, navigatorObj: null, windowObj: null });
  assert.equal(reloaded.getLocation()?.radiusKm, 150);
  assert.deepEqual(reloaded.getLocation()?.bioregionCodes, areaCodes);

  const singleRes = reloaded.setManualRegion('SYB', bioregionsData);
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.location.radiusKm, 0);
  assert.deepEqual(singleRes.location.bioregionCodes, ['SYB']);
});

test('LocationTracker.setManualRegions supports multi-select bioregions, offshore regions, persistence, and clearing', () => {
  const storage = createMemoryStorage();
  const tracker = new LocationTracker({ storage, navigatorObj: null, windowObj: null });

  const multiRes = tracker.setManualRegions(['SYB', 'AUA', 'SYB', 'UNKNOWN', 'SCP'], bioregionsData);
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.location.source, 'manual');
  assert.equal(multiRes.location.radiusKm, 0);
  assert.equal(multiRes.location.bioregionCode, 'SYB');
  assert.equal(multiRes.location.bioregionName, 'Sydney Basin');
  assert.deepEqual(multiRes.location.bioregionCodes, ['SYB', 'AUA', 'SCP']);
  assert.deepEqual(multiRes.location.bioregionNames, [
    'Sydney Basin',
    'Australian Alps',
    'South East Coastal Plain'
  ]);
  assert.equal(formatLocationAreaLabel(multiRes.location), 'Sydney Basin + 2 more');
  assert.equal(formatLocationShortLabel(multiRes.location), 'Sydney Basin +2');

  // Persists multi-region manual selection across reload.
  const reloaded = new LocationTracker({ storage, navigatorObj: null, windowObj: null });
  assert.deepEqual(reloaded.getLocation()?.bioregionCodes, ['SYB', 'AUA', 'SCP']);
  assert.equal(reloaded.getLocation()?.radiusKm, 0);

  // Removing primary region promotes the next remaining region.
  const narrowedRes = reloaded.setManualRegions(['AUA', 'SCP'], bioregionsData);
  assert.equal(narrowedRes.ok, true);
  assert.equal(narrowedRes.location.bioregionCode, 'AUA');
  assert.deepEqual(narrowedRes.location.bioregionCodes, ['AUA', 'SCP']);

  // Offshore bioregion without mainland polygons (PSI) still saves cleanly with null coords.
  const offshoreRes = reloaded.setManualRegions(['PSI'], bioregionsData);
  assert.equal(offshoreRes.ok, true);
  assert.equal(offshoreRes.location.bioregionCode, 'PSI');
  assert.equal(offshoreRes.location.lat, null);
  assert.equal(offshoreRes.location.lon, null);
  assert.equal(reloaded.coords, null);

  const reloadedOffshore = new LocationTracker({ storage, navigatorObj: null, windowObj: null });
  assert.deepEqual(reloadedOffshore.getLocation()?.bioregionCodes, ['PSI']);

  // Unknown-only input fails without clobbering existing selection.
  const invalidRes = reloadedOffshore.setManualRegions(['NOPE'], bioregionsData);
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.reason, 'unknown-region');
  assert.deepEqual(reloadedOffshore.getLocation()?.bioregionCodes, ['PSI']);

  // Empty array clears saved location.
  const clearedRes = reloadedOffshore.setManualRegions([], bioregionsData);
  assert.equal(clearedRes.ok, true);
  assert.equal(clearedRes.location, null);
  assert.equal(reloadedOffshore.getLocation(), null);
  assert.equal(storage.getItem(LOCATION_STORAGE_KEY), null);
});

test('getDensityLevel maps 0 records to level 0 and positive counts to 5 absolute log buckets', () => {
  assert.equal(DENSITY_BUCKETS.length, 5);
  assert.equal(getDensityLevel(0), 0);
  assert.equal(getDensityLevel(-1), 0);
  assert.equal(getDensityLevel(null), 0);
  assert.equal(getDensityLevel(1), 1);
  assert.equal(getDensityLevel(4), 1);
  assert.equal(getDensityLevel(5), 2);
  assert.equal(getDensityLevel(19), 2);
  assert.equal(getDensityLevel(20), 3);
  assert.equal(getDensityLevel(99), 3);
  assert.equal(getDensityLevel(100), 4);
  assert.equal(getDensityLevel(499), 4);
  assert.equal(getDensityLevel(500), 5);
  assert.equal(getDensityLevel(12000), 5);
});

test('normalizeTaxonBioregions extracts ALA record counts only for recorded bioregions', () => {
  const withCounts = normalizeTaxonBioregions({
    p: ['MDD', 'SCP', 'SYB'],
    c: { MDD: 367, SCP: 5, SYB: 0, SWA: 99 }
  });
  assert.equal(withCounts.hasDensityData, true);
  assert.equal(withCounts.recordsByCode.get('MDD'), 367);
  assert.equal(withCounts.recordsByCode.get('SCP'), 5);
  assert.equal(withCounts.recordsByCode.has('SYB'), false);

  const withoutCounts = normalizeTaxonBioregions({ p: ['MDD'] });
  assert.equal(withoutCounts.hasDensityData, false);
  assert.equal(withoutCounts.recordsByCode.size, 0);
});

test('computeBioregionNeighbors and findNeighborRegions identify bordering Australian bioregions', () => {
  const { regions } = bioregionsData;
  const graph = computeBioregionNeighbors(regions);
  assert.equal(graph.size, 89);

  // Adjacency must be symmetric.
  for (const [code, nbrs] of graph.entries()) {
    for (const nbr of nbrs) {
      assert.ok(graph.get(nbr).includes(code), `adjacency must be symmetric for ${code} <-> ${nbr}`);
    }
  }

  // Spot-check well-known mainland borders.
  assert.ok(graph.get('SCP').includes('SEH'));
  assert.ok(graph.get('SCP').includes('SEC'));
  assert.ok(graph.get('AUA').includes('SEH'));

  // findNeighborRegions excludes all home codes and returns sorted region objects.
  const neighbors = findNeighborRegions(['SCP', 'SEH'], regions);
  const nbrCodes = neighbors.map(r => r.code);
  assert.ok(!nbrCodes.includes('SCP'));
  assert.ok(!nbrCodes.includes('SEH'));
  assert.ok(nbrCodes.includes('SEC'));
  assert.ok(nbrCodes.includes('AUA'));
});

test('createBioregionMap renders zero-record regions as absent/density-0 and omits native/introduced UI', () => {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.attributes = new Map();
      this.children = [];
      this.dataset = {};
      this.className = '';
      this.hidden = false;
      this.textContent = '';
      this.isConnected = false;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    append(...nodes) {
      for (const node of nodes) this.children.push(node);
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    addEventListener() {}
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const child of this.children) {
        if (child instanceof FakeNode) child.findAll(pred, out);
      }
      return out;
    }
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: text => ({ textContent: String(text) })
  };

  try {
    const tracker = new LocationTracker({ storage: createMemoryStorage(), navigatorObj: null, windowObj: null });

    const card = createBioregionMap(
      bioregionsData,
      { p: ['MDD', 'VIM', 'SCP'], c: { MDD: 367, VIM: 3 } },
      { tracker }
    );
    assert.ok(card);
    assert.equal(card.dataset.mode, undefined, 'no mode dataset on map card');
    assert.equal(
      card.findAll(n => n.className.includes('bioregion-mode')).length,
      0,
      'mode toggle should be removed'
    );
    assert.equal(
      card.findAll(n => n.className.includes('bioregion-legend-status')).length,
      0,
      'native/introduced legend items should be removed'
    );
    assert.equal(card.findAll(n => n.className === 'bioregion-scale').length, 1, 'compact density scale legend rendered');
    assert.equal(
      card.findAll(n => n.className === 'bioregion-scale-bar')[0].children.length,
      6,
      'density ramp bar has 6 segments (0 plus 5 positive buckets)'
    );

    const shapes = new Map(
      card
        .findAll(n => n.className === 'bioregion-shape')
        .map(el => [el.getAttribute('data-code'), el])
    );

    // Positive-record regions shade by density level.
    assert.equal(shapes.get('MDD').getAttribute('data-status'), 'present');
    assert.equal(shapes.get('MDD').getAttribute('data-density'), '4');
    assert.equal(shapes.get('VIM').getAttribute('data-status'), 'present');
    assert.equal(shapes.get('VIM').getAttribute('data-density'), '1');

    // Recorded with 0 ALA records -> density 0 & absent.
    assert.equal(shapes.get('SCP').getAttribute('data-status'), 'absent');
    assert.equal(shapes.get('SCP').getAttribute('data-density'), '0');
    assert.equal(shapes.get('SCP').getAttribute('data-records'), '0');
    assert.match(shapes.get('SCP').children[0].textContent, /No records in ALA/);

    // Absent region -> density 0 & absent.
    assert.equal(shapes.get('SYB').getAttribute('data-status'), 'absent');
    assert.equal(shapes.get('SYB').getAttribute('data-density'), '0');
    assert.equal(shapes.get('SYB').getAttribute('data-records'), '0');

    // No shape anywhere exposes native/introduced/uncertain in attributes or titles.
    for (const shape of shapes.values()) {
      const status = shape.getAttribute('data-status');
      assert.ok(status === 'present' || status === 'absent', `unexpected status ${status}`);
      const title = shape.children[0]?.textContent || '';
      assert.doesNotMatch(title, /\b(Native|Introduced|Uncertain)\b/i);
    }

    // Taxon without any ALA density data falls back cleanly to present/absent.
    const noAlaCard = createBioregionMap(
      bioregionsData,
      { p: ['MDD', 'VIM', 'SWA'] },
      { tracker }
    );
    const noAlaShapes = new Map(
      noAlaCard
        .findAll(n => n.className === 'bioregion-shape')
        .map(el => [el.getAttribute('data-code'), el])
    );
    assert.equal(noAlaShapes.get('MDD').getAttribute('data-status'), 'present');
    assert.equal(noAlaShapes.get('VIM').getAttribute('data-status'), 'present');
    assert.equal(noAlaShapes.get('SWA').getAttribute('data-status'), 'present');
    assert.equal(noAlaShapes.get('SYB').getAttribute('data-status'), 'absent');
    assert.equal(noAlaShapes.get('MDD').getAttribute('data-density'), null);
    assert.match(noAlaShapes.get('VIM').children[0].textContent, /Recorded$/);
    assert.match(noAlaShapes.get('SYB').children[0].textContent, /Not recorded$/);
    assert.equal(noAlaCard.findAll(n => n.className === 'bioregion-scale').length, 0);
    assert.equal(noAlaCard.findAll(n => n.className.includes('bioregion-swatch--present')).length, 1);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('createLocationPickerMap highlights all manually selected bioregions and hides lone pin dot for multi-select', async () => {
  class FakeClassList {
    constructor(node) {
      this.node = node;
      this.set = new Set();
    }
    syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _write() {
      this.node.className = Array.from(this.set).join(' ');
    }
    add(...tokens) {
      for (const t of tokens) this.set.add(t);
      this._write();
    }
    remove(...tokens) {
      for (const t of tokens) this.set.delete(t);
      this._write();
    }
    contains(token) {
      return this.set.has(token);
    }
  }

  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.attributes = new Map();
      this.children = [];
      this.dataset = {};
      this.className = '';
      this.classList = new FakeClassList(this);
      this.hidden = false;
      this.textContent = '';
      this.isConnected = true;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'class') {
        this.className = String(v);
        this.classList.syncFromString(v);
      }
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    append(...nodes) {
      for (const node of nodes) {
        const idx = this.children.indexOf(node);
        if (idx >= 0) this.children.splice(idx, 1);
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    addEventListener() {}
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const child of this.children) {
        if (child instanceof FakeNode) child.findAll(pred, out);
      }
      return out;
    }
  }

  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: text => ({ textContent: String(text) })
  };

  try {
    const tracker = new LocationTracker({ storage: createMemoryStorage(), navigatorObj: null, windowObj: null });
    const card = createLocationPickerMap(bioregionsData, { tracker });
    assert.ok(card);
    await Promise.resolve();

    // Single manual selection highlights that bioregion and shows the pin dot.
    tracker.setManualRegions(['SYB'], bioregionsData);
    let selected = card.findAll(n => n.classList.contains('is-selected')).map(n => n.getAttribute('data-code'));
    let userLayer = card.findAll(n => n.classList.contains('bioregion-user-layer'))[0];
    assert.deepEqual(selected, ['SYB']);
    assert.equal(userLayer.hasAttribute('hidden'), false);

    // Multi-select highlights all selected bioregions and hides the single pin dot.
    tracker.setManualRegions(['SYB', 'SCP', 'AUA'], bioregionsData);
    selected = card.findAll(n => n.classList.contains('is-selected')).map(n => n.getAttribute('data-code')).sort();
    assert.deepEqual(selected, ['AUA', 'SCP', 'SYB']);
    assert.equal(userLayer.hasAttribute('hidden'), true);

    // Clearing unhighlights all bioregions.
    tracker.clearLocation();
    selected = card.findAll(n => n.classList.contains('is-selected'));
    assert.equal(selected.length, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

test('generated offline manifest includes bioregions module and geometry bundle', async () => {
  const manifest = JSON.parse(
    await fs.readFile(new URL('../web/public/data/manifest.json', import.meta.url), 'utf8')
  );
  assert.ok(manifest.shell.includes('./modules/bioregions.js'));
  assert.ok(manifest.data.some(entry => entry.id === 'bioregions' && entry.path === './data/bioregions.json'));
});
