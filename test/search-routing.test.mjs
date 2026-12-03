import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  createHistoryTracker,
  parseRoute,
  formatRoute,
  routesEqual
} from '../web/public/modules/router.js';
import { createSearchIndex, searchUnified } from '../web/public/modules/search.js';
import { createNavigatorFromData, listSearchableKeys } from '../web/public/modules/dichotomous.js';
import { loadSpeciesIndex } from '../web/public/modules/species.js';
import { bitsetFromCodes, bitsetIntersects, isBitsetEmpty } from '../web/public/modules/bitset.js';
import {
  getPrimaryStateForBioregion,
  getStatesForBioregions,
  IBRA7_STATES
} from '../web/public/modules/bioregions.js';

const searchIndexRaw = JSON.parse(
  await fs.readFile(new URL('../web/public/data/search-index.json', import.meta.url), 'utf8')
);
const speciesIndexRaw = JSON.parse(
  await fs.readFile(new URL('../web/public/data/species-index.json', import.meta.url), 'utf8')
);
const dichBundle = JSON.parse(
  await fs.readFile(new URL('../web/public/data/dichotomous-keys.json', import.meta.url), 'utf8')
);
const glossaryRaw = JSON.parse(
  await fs.readFile(new URL('../web/public/data/glossary.json', import.meta.url), 'utf8')
);
const taxonIndex = loadSpeciesIndex(speciesIndexRaw);
const searchIndex = createSearchIndex(searchIndexRaw, taxonIndex, glossaryRaw);

test('parseRoute and formatRoute round-trip all supported hash routes', () => {
  const cases = [
    ['', { view: 'home' }, '#/'],
    ['#/', { view: 'home' }, '#/'],
    ['#/key/9837', { view: 'key', keyId: '9837', leadId: null, mode: 'interactive' }, '#/key/9837'],
    [
      '#/key/9837/step/54321',
      { view: 'key', keyId: '9837', leadId: '54321', mode: 'interactive' },
      '#/key/9837/step/54321'
    ],
    [
      '#/key/9837/bracketed',
      { view: 'key', keyId: '9837', leadId: null, mode: 'bracketed' },
      '#/key/9837/bracketed'
    ],
    [
      '#/taxon/123456',
      { view: 'taxon', taxonId: '123456' },
      '#/taxon/123456'
    ],
    [
      '#/glossary/actinomorphic',
      { view: 'glossary', term: 'actinomorphic' },
      '#/glossary/actinomorphic'
    ],
    [
      '#/glossary/juvenile%20leaves',
      { view: 'glossary', term: 'juvenile leaves' },
      '#/glossary/juvenile%20leaves'
    ],
    ['#/about', { view: 'about' }, '#/about'],
    ['#/location', { view: 'location' }, '#/location'],
    ['#/search/Acacia', { view: 'search', query: 'Acacia', all: false }, '#/search/Acacia'],
    ['#/search/sweet%20bursaria/all', { view: 'search', query: 'sweet bursaria', all: true }, '#/search/sweet%20bursaria/all'],
    ['#/keys', { view: 'search', scope: 'keys', query: '', all: false }, '#/keys'],
    ['#/keys/Acacia', { view: 'search', scope: 'keys', query: 'Acacia', all: false }, '#/keys/Acacia'],
    ['#/keys/sweet%20bursaria/all', { view: 'search', scope: 'keys', query: 'sweet bursaria', all: true }, '#/keys/sweet%20bursaria/all'],
    ['#/species', { view: 'search', scope: 'species', query: '', all: false }, '#/species'],
    ['#/species/Acacia', { view: 'search', scope: 'species', query: 'Acacia', all: false }, '#/species/Acacia'],
    ['#/species/sweet%20bursaria/all', { view: 'search', scope: 'species', query: 'sweet bursaria', all: true }, '#/species/sweet%20bursaria/all'],
    ['#/search', { view: 'home' }, '#/'],
    ['#/unknown/path', { view: 'home' }, '#/']
  ];

  for (const [input, expected, canonical] of cases) {
    const parsed = parseRoute(input);
    assert.deepEqual(parsed, expected, `parseRoute(${JSON.stringify(input)})`);
    assert.equal(formatRoute(parsed), canonical, `formatRoute(${JSON.stringify(expected)})`);
    assert.equal(routesEqual(parsed, parseRoute(canonical)), true);
  }

  assert.equal(routesEqual(parseRoute('#/keys/Acacia'), parseRoute('#/species/Acacia')), false);
  assert.equal(routesEqual(parseRoute('#/keys/Acacia'), parseRoute('#/search/Acacia')), false);
  assert.equal(routesEqual(parseRoute('#/key/9837'), parseRoute('#/key/9837/bracketed')), false);
  assert.equal(routesEqual(parseRoute('#/key/9837/step/1'), parseRoute('#/key/9837/step/2')), false);
});

test('bundled search-index.json and species-index.json cover national APC taxa and all 9 KeyBase jurisdictions', () => {
  assert.ok(taxonIndex.size > 30000, `expected >30k APC taxa, got ${taxonIndex.size}`);
  assert.equal(speciesIndexRaw.bioregionCodes.length, 89);
  assert.equal(taxonIndex.bioregionCodes.length, 89);
  assert.equal(Object.keys(dichBundle.jurisdictions).length, 9);

  const expectedDichCount = listSearchableKeys(dichBundle).length;
  assert.equal(searchIndexRaw.dichotomousKeys.length, expectedDichCount);

  const auRoot = searchIndexRaw.dichotomousKeys.find(k => k.id === '9837');
  assert.ok(auRoot, 'Flora of Australia root key 9837 must be in search-index.json');
  assert.equal(auRoot.jur, 'AU');

  const vicRoot = searchIndexRaw.dichotomousKeys.find(k => k.id === '1903');
  assert.ok(vicRoot, 'Flora of Victoria root key 1903 must be in search-index.json');
  assert.equal(vicRoot.jur, 'VIC');
});

test('search-index.json IBRA7 bitsets and DichotomousNavigator filtering work across 89 regions', () => {
  const mddIdx = speciesIndexRaw.bioregionCodes.indexOf('MDD');
  assert.ok(mddIdx >= 0);
  const mddBitset = bitsetFromCodes(['MDD'], taxonIndex.bioregionCodeToIndex);

  const nav = createNavigatorFromData(dichBundle.keys, '9837');
  const totalCount = nav.getKeyTaxaCount('9837');
  assert.ok(totalCount > 5000, 'Flora of Australia root key should span thousands of taxa');

  nav.setTaxonFilter(taxonId => {
    const br = speciesIndexRaw.taxa[taxonId]?.br || null;
    return isBitsetEmpty(br) || bitsetIntersects(br, mddBitset);
  }, 'MDD');
  const mddCount = nav.getKeyTaxaCount('9837');
  assert.ok(mddCount > 0 && mddCount < totalCount, 'MDD filter should narrow Flora of Australia taxa count');

  let positiveCount = 0;
  for (const meta of searchIndexRaw.dichotomousKeys) {
    assert.ok(Number.isInteger(meta.taxa) && meta.taxa >= 0, `${meta.title} (${meta.id}) should have non-negative taxa count`);
    if (meta.taxa > 0) positiveCount += 1;
    if (meta.br !== undefined) {
      assert.ok(Array.isArray(meta.br) && meta.br.length === 3, `${meta.title} (${meta.id}) should carry 3-word IBRA7 bitset`);
    }
  }
  assert.ok(positiveCount / searchIndexRaw.dichotomousKeys.length > 0.95, 'over 95% of keys should have positive taxa counts');
});

test('unified search groups Dichotomous Keys, Taxa, and Glossary and filters cleanly by jurisdiction', () => {
  const acaciaAll = searchUnified(searchIndex, 'Acacia', { dichLimit: 20 });
  assert.ok(acaciaAll.dichotomousKeys.some(k => /acacia/i.test(k.title)));
  assert.equal(acaciaAll.taxa[0]?.name, 'Acacia');

  // Jurisdiction scoping prevents overlapping state keys from colliding.
  const acaciaVic = searchUnified(searchIndex, 'Acacia', { jurisdiction: 'VIC', dichLimit: 20 });
  assert.ok(acaciaVic.dichotomousKeys.length > 0);
  assert.ok(acaciaVic.dichotomousKeys.every(k => k.jur === 'VIC'));

  const acaciaWa = searchUnified(searchIndex, 'Acacia', { jurisdiction: 'WA', dichLimit: 20 });
  assert.ok(acaciaWa.dichotomousKeys.length > 0);
  assert.ok(acaciaWa.dichotomousKeys.every(k => k.jur === 'WA'));

  // Location-derived jurisdiction scoping: Desert Uplands (DEU -> QLD) excludes VIC/TAS/WA/etc. keys.
  assert.deepEqual(getStatesForBioregions(['DEU']), ['QLD']);
  assert.equal(getPrimaryStateForBioregion('DEU'), 'QLD');
  assert.equal(Object.keys(IBRA7_STATES).length, 89);
  const acaciaDeu = searchUnified(searchIndex, 'Acacia', {
    bioregionCodes: ['DEU'],
    jurisdictions: [...getStatesForBioregions(['DEU']), 'AU'],
    dichLimit: 50
  });
  assert.ok(acaciaDeu.dichotomousKeys.length > 0);
  assert.ok(acaciaDeu.dichotomousKeys.every(k => k.jur === 'QLD' || k.jur === 'AU'));

  const wattles = searchUnified(searchIndex, 'wattles');
  assert.ok(wattles.taxa.some(t => /wattle/i.test(t.vernacular || '')));

  const key9837 = searchUnified(searchIndex, '9837');
  assert.equal(key9837.dichotomousKeys[0]?.id, '9837');

  const actinomorphic = searchUnified(searchIndex, 'actinomorphic');
  assert.equal(actinomorphic.glossaryTerms[0]?.name, 'actinomorphic');
  assert.ok(actinomorphic.glossaryTerms[0]?.preview);

  const acaciaKeysOnly = searchUnified(searchIndex, 'Acacia', { scope: 'keys' });
  assert.equal(acaciaKeysOnly.scope, 'keys');
  assert.ok(acaciaKeysOnly.dichotomousKeys.length > 0);
  assert.equal(acaciaKeysOnly.taxa.length, 0);
  assert.equal(acaciaKeysOnly.glossaryTerms.length, 0);

  const acaciaSpeciesOnly = searchUnified(searchIndex, 'Acacia', { scope: 'species' });
  assert.equal(acaciaSpeciesOnly.scope, 'species');
  assert.equal(acaciaSpeciesOnly.taxa[0]?.name, 'Acacia');
  assert.equal(acaciaSpeciesOnly.dichotomousKeys.length, 0);
  assert.equal(acaciaSpeciesOnly.glossaryTerms.length, 0);
});

test('unified search expands common names across punctuation and alternates', () => {
  const redGum = searchUnified(searchIndex, 'river red gum');
  assert.equal(redGum.taxa[0]?.name, 'Eucalyptus camaldulensis');

  const redgumCollapsed = searchUnified(searchIndex, 'redgum');
  assert.ok(redgumCollapsed.taxa.some(t => t.name === 'Eucalyptus camaldulensis'));

  const sweetBursaria = searchUnified(searchIndex, 'sweet bursaria');
  assert.ok(sweetBursaria.taxa.some(t => t.name === 'Bursaria spinosa'));
});

test('loadSpeciesIndex preserves keys, toKey, rank, state bitmask, and IBRA7 bitset', () => {
  assert.ok(taxonIndex.size > 30000);
  assert.equal(speciesIndexRaw.bioregionCodes.length, 89);
  assert.equal(taxonIndex.bioregionCodes.length, 89);
  const acacia = [...taxonIndex.values()].find(t => t.name === 'Acacia' && t.rank === 'GENUS');
  assert.ok(acacia, 'Acacia genus entry should exist');
  assert.ok(acacia.keys.length > 0, 'Acacia genus should record parent keys');
  assert.equal(isBitsetEmpty(acacia.br), false, 'Acacia genus should inherit IBRA7 bitset from its species');
  assert.ok(acacia.st > 0, 'Acacia genus should inherit state bitmask from its species');
});

test('searchUnified filters Taxa and Dichotomous Keys by bioregionCode while keeping glossary unfiltered', () => {
  const allAcacia = searchUnified(searchIndex, 'Acacia', { taxonLimit: 500 });
  const mddAcacia = searchUnified(searchIndex, 'Acacia', { taxonLimit: 500, bioregionCode: 'MDD' });

  assert.equal(mddAcacia.bioregionCode, 'MDD');
  assert.ok(mddAcacia.taxa.some(t => t.name === 'Acacia'));
  assert.ok(mddAcacia.taxa.length > 0 && mddAcacia.taxa.length < allAcacia.taxa.length);
  assert.equal(mddAcacia.taxa.length + mddAcacia.filteredOutTaxa, allAcacia.totalMatchingTaxa);

  // Multi-bioregion area filtering (union of bioregions) returns a superset of each single bioregion.
  const swaAcacia = searchUnified(searchIndex, 'Acacia', { taxonLimit: 500, bioregionCode: 'SWA' });
  const unionAcacia = searchUnified(searchIndex, 'Acacia', {
    taxonLimit: 500,
    bioregionCodes: ['MDD', 'SWA']
  });
  assert.deepEqual(unionAcacia.bioregionCodes, ['MDD', 'SWA']);
  assert.ok(unionAcacia.taxa.length > mddAcacia.taxa.length);
  assert.ok(unionAcacia.taxa.length > swaAcacia.taxa.length);

  // Glossary terms remain unaffected when a bioregion filter is active.
  const mddGlossary = searchUnified(searchIndex, 'actinomorphic', { bioregionCode: 'MDD' });
  assert.equal(mddGlossary.glossaryTerms[0]?.name, 'actinomorphic');
});

test('DichotomousNavigator.goToLead deep-links to any step and reconstructs parent history', () => {
  const nav = createNavigatorFromData(dichBundle.keys, '9837');
  const rootId = nav.currentNodeId;
  const rootOpts = nav.getOptions();
  const firstIdx = rootOpts.findIndex(opt => !opt.item);
  assert.ok(firstIdx >= 0, 'Key 9837 root should have non-terminal leads');
  const step1LeadId = String(rootOpts[firstIdx].lead.id);

  nav.chooseOption(firstIdx);
  const step1Opts = nav.getOptions();
  const secondIdx = step1Opts.findIndex(opt => !opt.item);
  assert.ok(secondIdx >= 0, 'Key 9837 step 1 should have non-terminal leads');
  const step2LeadId = String(step1Opts[secondIdx].lead.id);

  const fresh = createNavigatorFromData(dichBundle.keys, '9837');
  assert.equal(fresh.goToLead(step2LeadId), true);
  assert.equal(String(fresh.currentNodeId), step2LeadId);
  assert.equal(fresh.getHeader().step, 3);
  assert.equal(String(fresh.getParentLeadId()), step1LeadId);
  assert.ok(fresh.getOptions().length > 0);

  assert.equal(fresh.goToLead(step1LeadId), true);
  assert.equal(fresh.getHeader().step, 2);
  assert.equal(fresh.getParentLeadId(), rootId);

  assert.equal(fresh.goToLead('nonexistent-lead'), false);
});

test('DichotomousNavigator.navigateToKey tracks key-stack depth across linked keys, back, restart, and direct jumps', () => {
  const nav = createNavigatorFromData(dichBundle.keys, '1903');
  assert.equal(nav.getHeader().depth, 1);
  assert.equal(nav.getHeader().step, 1);

  const linkedItem = (dichBundle.keys['1903'].items || []).find(
    item => item?.toKey && dichBundle.keys[String(item.toKey)]
  );
  assert.ok(linkedItem, 'Key 1903 should have a linked child key');
  const childKeyId = String(linkedItem.toKey);

  assert.equal(nav.hasLinkedKey(childKeyId), true);
  nav.navigateToKey(childKeyId);
  assert.equal(nav.currentKeyId, childKeyId);
  assert.equal(nav.getHeader().depth, 2);
  assert.equal(nav.getHeader().step, 1);

  const childBranch = nav.getOptions().find(opt => !opt.item);
  assert.ok(childBranch, 'Child key should have a branch option');
  assert.equal(nav.goToLead(String(childBranch.lead.id)), true);
  assert.equal(nav.getHeader().depth, 2);
  assert.equal(nav.getHeader().step, 2);

  nav.resetCurrentKey();
  assert.equal(nav.currentKeyId, childKeyId);
  assert.equal(nav.getHeader().depth, 2);
  assert.equal(nav.getHeader().step, 1);

  nav.navigateToKey('1903');
  assert.equal(nav.currentKeyId, '1903');
  assert.equal(nav.getHeader().depth, 1);

  nav.navigateToKey(childKeyId);
  assert.equal(nav.getHeader().depth, 2);

  nav.navigateToKey(childKeyId, { resetStack: true });
  assert.equal(nav.currentKeyId, childKeyId);
  assert.equal(nav.getHeader().depth, 1);

  const unrelatedKeyId = Object.keys(dichBundle.keys).find(
    id => id !== childKeyId && !nav.hasLinkedKey(id)
  );
  assert.ok(unrelatedKeyId, 'Should find an unrelated key in the dataset');
  nav.navigateToKey(unrelatedKeyId);
  assert.equal(nav.currentKeyId, unrelatedKeyId);
  assert.equal(nav.getHeader().depth, 1);
});

test('createHistoryTracker tracks browser back/forward stack, replaceUrl, branching, and reload persistence', () => {
  function createFakeHistory(initialHref = 'https://example.test/#/') {
    const entries = [{ url: initialHref, state: null }];
    let pos = 0;
    const locationObj = {
      get href() {
        return entries[pos].url;
      }
    };
    const historyObj = {
      get state() {
        return entries[pos].state;
      },
      replaceState(state, _title, url) {
        entries[pos].state = state;
        if (url !== undefined) entries[pos].url = url;
      },
      pushState(state, _title, url) {
        entries.splice(pos + 1);
        entries.push({ url: url ?? entries[pos].url, state });
        pos += 1;
      },
      push(url) {
        entries.splice(pos + 1);
        entries.push({ url, state: null });
        pos += 1;
      },
      back() {
        if (pos > 0) pos -= 1;
      },
      forward() {
        if (pos < entries.length - 1) pos += 1;
      }
    };
    return { historyObj, locationObj, entries, getPos: () => pos };
  }

  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v))
    };
  }

  const storage = createMemoryStorage();
  const fake = createFakeHistory('https://example.test/#/');
  const tracker = createHistoryTracker({
    historyObj: fake.historyObj,
    locationObj: fake.locationObj,
    storage
  });

  assert.deepEqual(tracker.getState(), {
    canGoBack: false,
    canGoForward: false,
    currentIndex: 0,
    minIndex: 0,
    maxIndex: 0
  });
  assert.equal(tracker.back(), false);
  assert.equal(tracker.forward(), false);

  // Navigate forward twice.
  fake.historyObj.push('https://example.test/#/key/1903');
  assert.deepEqual(tracker.onNavigate(), {
    canGoBack: true,
    canGoForward: false,
    currentIndex: 1,
    minIndex: 0,
    maxIndex: 1
  });
  // Idempotent when both popstate and hashchange fire for the same entry.
  assert.equal(tracker.onNavigate().currentIndex, 1);

  // replaceUrl keeps currentIndex and stack bounds intact.
  tracker.replaceUrl('#/key/1903/bracketed');
  assert.equal(fake.locationObj.href, '#/key/1903/bracketed');
  assert.equal(tracker.getState().currentIndex, 1);

  fake.historyObj.push('https://example.test/#/taxon/abc');
  tracker.onNavigate();
  assert.equal(tracker.canGoBack(), true);
  assert.equal(tracker.canGoForward(), false);

  // Go back once -> both Back and Forward are enabled.
  assert.equal(tracker.back(), true);
  assert.deepEqual(tracker.onNavigate(), {
    canGoBack: true,
    canGoForward: true,
    currentIndex: 1,
    minIndex: 0,
    maxIndex: 2
  });

  // Reloading mid-stack restores session bounds from sessionStorage + history.state.
  const reloaded = createHistoryTracker({
    historyObj: fake.historyObj,
    locationObj: fake.locationObj,
    storage
  });
  assert.deepEqual(reloaded.getState(), {
    canGoBack: true,
    canGoForward: true,
    currentIndex: 1,
    minIndex: 0,
    maxIndex: 2
  });

  // Forward returns to index 2, then back to 1, then pushing a new route truncates forward history.
  assert.equal(reloaded.forward(), true);
  assert.equal(reloaded.onNavigate().canGoForward, false);
  assert.equal(reloaded.back(), true);
  assert.equal(reloaded.onNavigate().canGoForward, true);

  fake.historyObj.push('https://example.test/#/location');
  assert.deepEqual(reloaded.onNavigate(), {
    canGoBack: true,
    canGoForward: false,
    currentIndex: 2,
    minIndex: 0,
    maxIndex: 2
  });

  // pushUrl synchronously commits a stamped entry (used to record committed search before result nav).
  assert.deepEqual(reloaded.pushUrl('#/search/Acacia'), {
    canGoBack: true,
    canGoForward: false,
    currentIndex: 3,
    minIndex: 0,
    maxIndex: 3
  });
  assert.equal(fake.locationObj.href, '#/search/Acacia');
  assert.equal(reloaded.back(), true);
  assert.equal(reloaded.onNavigate().currentIndex, 2);
});

test('manifest precaches search-index.json and router/search modules', async () => {
  const manifest = JSON.parse(
    await fs.readFile(new URL('../web/public/data/manifest.json', import.meta.url), 'utf8')
  );
  assert.ok(
    manifest.data.some(entry => entry.id === 'searchIndex' && entry.path === './data/search-index.json'),
    'manifest.data must include searchIndex'
  );
  assert.ok(manifest.shell.includes('./modules/router.js'), 'manifest.shell must include router.js');
  assert.ok(manifest.shell.includes('./modules/search.js'), 'manifest.shell must include search.js');
});

test('jurisdiction root keys are authoritative and no searchable key has empty leads or all-zero bioregion mask', async () => {
  const [dichBundle, searchIndex] = await Promise.all([
    fs.readFile(new URL('../web/public/data/dichotomous-keys.json', import.meta.url), 'utf8').then(JSON.parse),
    fs.readFile(new URL('../web/public/data/search-index.json', import.meta.url), 'utf8').then(JSON.parse)
  ]);

  const byCode = new Map(dichBundle.jurisdictions.map(j => [j.code, j.rootKeyId]));
  assert.equal(byCode.get('AU'), '9837');
  assert.equal(byCode.get('VIC'), '1903');
  assert.equal(byCode.get('NSW'), '5761');
  assert.equal(byCode.get('SA'), '6308');
  assert.equal(byCode.get('TAS'), '8500');
  assert.equal(byCode.get('WA'), null);
  assert.equal(byCode.get('QLD'), null);
  assert.equal(byCode.get('NT'), null);
  assert.equal(byCode.get('ACT'), null);

  const emptyLeadKeys = Object.entries(dichBundle.keys).filter(([, k]) => !k.leads || k.leads.length === 0);
  assert.equal(emptyLeadKeys.length, 0, 'No compiled key should have 0 leads');

  const zeroMaskKeys = searchIndex.dichotomousKeys.filter(k => !k.br || k.br.every(w => w === 0));
  assert.equal(zeroMaskKeys.length, 0, 'Every searchable key should have a non-empty IBRA7 bioregion mask');
});

