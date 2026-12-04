import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Glossary } from '../web/public/modules/glossary.js';
import {
  findGenusSpecies,
  findInfraspecificTaxa,
  formatEstablishmentNote,
  formatStateDistribution,
  getProseShardId,
  loadSpeciesIndex,
  PROSE_SHARD_COUNT,
  resolveTaxonClassification,
  searchTaxa,
  taxonUrlFromId
} from '../web/public/modules/species.js';
import { isBitsetEmpty } from '../web/public/modules/bitset.js';

const require = createRequire(import.meta.url);
const {
  buildSpeciesIndexAndDescriptions,
  compileDichotomousKey,
  createApcResolver,
  stripInaccessibleFigureRefs
} = require('../scripts/build-web-data.js');

const glossary = new Glossary([
  { name: 'lobe', definition: '<p>a part of an organ.</p>', related: [] },
  { name: 'bulblet', definition: '<p>a small bulb.</p>', related: [] },
  { name: 'bulbel', definition: null, related: [['isVariationOf', 'bulblet']] },
  { name: 'flower', definition: '<p>reproductive structure.</p>', related: [] },
  { name: 'doubly toothed', definition: '<p>teeth on teeth.</p>', related: [] }
]);

test('glossary lookup resolves plurals and case', () => {
  assert.equal(glossary.lookup('Lobes').name, 'lobe');
  assert.equal(glossary.lookup('lobe').name, 'lobe');
  assert.equal(glossary.lookup('stem'), null);
});

test('glossary lookup borrows definitions from related terms', () => {
  const term = glossary.lookup('bulbel');
  assert.equal(term.definition, '<p>a small bulb.</p>');
  assert.equal(term.definedBy, 'bulblet');
});

test('glossary pattern skips stop terms but matches multi-word terms', () => {
  const matches = 'Flower lobes doubly  toothed'.match(glossary.pattern);
  assert.deepEqual(matches, ['lobes', 'doubly  toothed']);
});

test('glossary annotate makes profile terms interactive buttons while avoiding nested buttons inside lead buttons', () => {
  const created = [];
  const makeTextNode = (value, parent) => ({
    nodeValue: value,
    parentElement: parent,
    replacedWith: null,
    replaceWith(frag) {
      this.replacedWith = frag;
    }
  });

  const paragraph = { closest: () => null };
  const leadButton = { closest: sel => (sel === 'button' ? leadButton : null) };
  const textNodes = [
    makeTextNode('Leaf lobes are present.', paragraph),
    makeTextNode('Leaf lobes on lead.', leadButton)
  ];

  const prevDocument = globalThis.document;
  const prevNodeFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
  globalThis.document = {
    createTreeWalker(_root, _whatToShow, filter) {
      let i = -1;
      return {
        currentNode: null,
        nextNode() {
          while (++i < textNodes.length) {
            if (filter.acceptNode(textNodes[i]) === 1) {
              this.currentNode = textNodes[i];
              return true;
            }
          }
          return false;
        }
      };
    },
    createDocumentFragment() {
      const children = [];
      return {
        children,
        append(...items) {
          children.push(...items);
        }
      };
    },
    createElement(tag) {
      const attrs = {};
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        textContent: '',
        attrs,
        setAttribute(k, v) {
          attrs[k] = v;
        }
      };
      created.push(el);
      return el;
    }
  };

  try {
    glossary.annotate({});
  } finally {
    globalThis.document = prevDocument;
    globalThis.NodeFilter = prevNodeFilter;
  }

  assert.equal(created.length, 2);
  const [profileSpan, buttonSpan] = created;
  assert.equal(profileSpan.className, 'gloss');
  assert.equal(profileSpan.dataset.gloss, 'lobes');
  assert.equal(profileSpan.attrs.role, 'button');
  assert.equal(profileSpan.tabIndex, 0);

  assert.equal(buttonSpan.className, 'gloss');
  assert.equal(buttonSpan.dataset.gloss, 'lobes');
  assert.equal(buttonSpan.attrs.role, undefined);
  assert.equal(buttonSpan.tabIndex, undefined);
});

test('createApcResolver resolves exact names, synonym names, and infraspecific shorthand', () => {
  const apcData = {
    taxa: {
      '101': { id: '101', name: 'Eucalyptus camaldulensis', rank: 'SPECIES' },
      '102': { id: '102', name: 'Microsorum pustulatum subsp. pustulatum', rank: 'SUBSPECIES' }
    },
    synonyms: {
      'eucalyptus rostrata': '101'
    }
  };
  const resolver = createApcResolver(apcData);
  assert.equal(resolver.resolve('Eucalyptus camaldulensis'), '101');
  assert.equal(resolver.resolve('Eucalyptus rostrata'), '101');
  assert.equal(resolver.resolve('Microsorum pustulatum ssp. pustulatum'), '102');
  assert.equal(resolver.resolve('Unknown taxon'), null);
});

test('species search matches scientific and common names directly from species-index', () => {
  const id = 'apc-t1001';
  const apcData = {
    taxa: {
      [id]: {
        id,
        name: 'Ranunculus amplus',
        rank: 'SPECIES',
        vernacular: 'Lacy River Buttercup',
        states: { VIC: 'native' },
        stateMask: 1 << 6,
        est: 'native'
      }
    },
    synonyms: {}
  };
  const resolver = createApcResolver(apcData);
  const compiledKeys = {
    1: compileDichotomousKey(
      '1',
      {
        key_id: '1',
        key_title: 'Ranunculus',
        first_step: { root_node_id: 1 },
        items: [{ item_id: 1, item_name: 'Ranunculus amplus', url: null }],
        leads: []
      },
      resolver,
      'VIC',
      10
    )
  };
  const { speciesIndex } = buildSpeciesIndexAndDescriptions(compiledKeys, apcData, {}, []);
  const index = loadSpeciesIndex({ taxa: speciesIndex, bioregionCodes: [] });

  assert.equal(searchTaxa(index, 'ranun')[0].name, 'Ranunculus amplus');
  assert.equal(searchTaxa(index, 'buttercup')[0].name, 'Ranunculus amplus');
  assert.deepEqual(index.get(id).keys, ['1']);
  assert.equal(taxonUrlFromId(id), 'https://id.biodiversity.org.au/taxon/apni/1001');
});

test('compiled species-index precomputes subspecies, taxonomic scopes, and parent/child links', () => {
  const speciesId = '1111';
  const subspId = '2222';
  const genusId = '3333';
  const apcData = {
    taxa: {
      [genusId]: { id: genusId, name: 'Microsorum', rank: 'GENUS', vernacular: null },
      [speciesId]: { id: speciesId, name: 'Microsorum pustulatum', rank: 'SPECIES', vernacular: 'Kangaroo Fern' },
      [subspId]: {
        id: subspId,
        name: 'Microsorum pustulatum subsp. pustulatum',
        rank: 'SUBSPECIES',
        vernacular: 'Kangaroo Fern'
      }
    },
    synonyms: {}
  };
  const resolver = createApcResolver(apcData);
  const compiledKeys = {
    10: compileDichotomousKey(
      '10',
      {
        key_id: '10',
        key_title: 'Microsorum',
        first_step: { root_node_id: 1 },
        taxonomic_scope: { item_name: 'Microsorum', url: null },
        items: [{ item_id: 1, item_name: 'microsorum pustulatum', url: null }],
        leads: []
      },
      resolver,
      'AU',
      1
    )
  };

  const { speciesIndex } = buildSpeciesIndexAndDescriptions(compiledKeys, apcData, {}, []);
  const index = loadSpeciesIndex({ taxa: speciesIndex, bioregionCodes: [] });

  assert.equal(index.get(genusId).toKey, '10');
  assert.equal(index.get(speciesId).name, 'Microsorum pustulatum');
  assert.equal(index.get(subspId).name, 'Microsorum pustulatum subsp. pustulatum');
  assert.equal(index.get(subspId).parentId, speciesId);
  assert.deepEqual(index.get(speciesId).children, [subspId]);
  assert.deepEqual(index.get(subspId).keys, []);

  assert.equal(searchTaxa(index, 'microsorum pustulatum ssp')[0].id, subspId);
  assert.equal(searchTaxa(index, 'microsorum pustulatum subspecies')[0].id, subspId);

  assert.deepEqual(
    findInfraspecificTaxa(index, speciesId).map(entry => entry.id),
    [subspId]
  );
  assert.deepEqual(findInfraspecificTaxa(index, genusId), []);
  assert.deepEqual(findInfraspecificTaxa(index, subspId), []);
});

test('findGenusSpecies returns sorted species for a genus nationally and filtered by IBRA7 bioregion', () => {
  const speciesIndexData = JSON.parse(fs.readFileSync(new URL('../web/public/data/species-index.json', import.meta.url), 'utf8'));
  const index = loadSpeciesIndex(speciesIndexData);

  const acaciaGenus = [...index.values()].find(e => e.rank === 'GENUS' && e.name === 'Acacia');
  assert.ok(acaciaGenus);
  const allAcacia = findGenusSpecies(index, acaciaGenus);
  const mddAcacia = findGenusSpecies(index, acaciaGenus, { bioregionCode: 'MDD' });
  assert.ok(allAcacia.length > 900, `expected >900 Australian Acacia species, got ${allAcacia.length}`);
  assert.ok(mddAcacia.length > 0 && mddAcacia.length < allAcacia.length);
  assert.ok(
    allAcacia.every((sp, i) => i === 0 || allAcacia[i - 1].name.localeCompare(sp.name) <= 0),
    'species should be sorted alphabetically'
  );
  assert.equal(isBitsetEmpty(acaciaGenus.br), false);

  // Non-genus entries return an empty list.
  assert.deepEqual(findGenusSpecies(index, allAcacia[0]), []);
});

test('compiled JSON bundles are minified, have no multi-keys or photos, and strip duplicated metadata', () => {
  for (const rel of [
    '../web/public/data/dichotomous-keys.json',
    '../web/public/data/species-index.json',
    '../web/public/data/descriptions.json',
    '../web/public/data/glossary.json',
    '../web/public/data/bioregions.json'
  ]) {
    const raw = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(!raw.includes('\n  '), `${rel} should be minified without pretty indentation`);
  }

  const dichData = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/dichotomous-keys.json', import.meta.url), 'utf8')
  );
  assert.ok(Array.isArray(dichData.searchableKeys) && dichData.searchableKeys.length > 8000);
  const sampleKey = dichData.keys['9837'];
  assert.ok(sampleKey, 'Flora of Australia root key 9837 must exist');
  assert.equal(sampleKey.jur, 'AU');
  assert.equal('source' in sampleKey, false);
  assert.equal('breadcrumbs' in sampleKey, false);

  const descData = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/descriptions.json', import.meta.url), 'utf8')
  );
  assert.ok(Array.isArray(descData.classifications) && descData.classifications.length > 100);
});

test('getProseShardId deterministically maps taxon IDs into valid two-digit shard IDs and manifest registers shards', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) {
    const id = `5120${String(i).padStart(4, '0')}`;
    const shard = getProseShardId(id);
    assert.match(shard, /^\d{2}$/);
    const num = Number(shard);
    assert.ok(num >= 0 && num < PROSE_SHARD_COUNT);
    assert.equal(getProseShardId(id), shard);
    seen.add(shard);
  }
  assert.equal(seen.size, PROSE_SHARD_COUNT, '500 IDs should distribute across all prose shards');

  const manifest = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/manifest.json', import.meta.url), 'utf8')
  );
  const proseEntries = manifest.data.filter(entry => entry.id.startsWith('prose-'));
  if (proseEntries.length > 0) {
    assert.equal(proseEntries.length, PROSE_SHARD_COUNT);
    const sampleShard = JSON.parse(
      fs.readFileSync(new URL(`../web/public/${proseEntries[0].path.replace(/^\.\//, '')}`, import.meta.url), 'utf8')
    );
    const firstTaxonId = Object.keys(sampleShard)[0];
    if (firstTaxonId) {
      assert.equal(getProseShardId(firstTaxonId), proseEntries[0].id.replace(/^prose-/, ''));
      assert.ok(sampleShard[firstTaxonId].includes('Flora of Australia'));
    }
  }
});

test('stripInaccessibleFigureRefs removes printed figure refs from glossary without mangling citations', () => {
  assert.equal(
    stripInaccessibleFigureRefs('<p>rough with stiff, bristly hairs. Figure 219a.</p>', { glossary: true }),
    '<p>rough with stiff, bristly hairs.</p>'
  );
  assert.equal(
    stripInaccessibleFigureRefs('<p>either branched (Figure 218ff) or unbranched.</p>', { glossary: true }),
    '<p>either branched or unbranched.</p>'
  );

  const bundledGlossary = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/glossary.json', import.meta.url), 'utf8')
  );
  const remaining = bundledGlossary.filter(
    term => term.definition && /\bfig(?:ure|s)?\.?\s*\d/i.test(term.definition)
  );
  assert.deepEqual(remaining, [], 'bundled glossary should have no remaining printed Figure references');
});

test('app version badge is derived dynamically from the generated SW manifest', () => {
  const html = fs.readFileSync(new URL('../web/public/index.html', import.meta.url), 'utf8');
  const sw = fs.readFileSync(new URL('../web/public/service-worker.js', import.meta.url), 'utf8');
  const manifest = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/manifest.json', import.meta.url), 'utf8')
  );
  const swManifestSrc = fs.readFileSync(new URL('../web/public/data/sw-manifest.js', import.meta.url), 'utf8');

  assert.match(html, /id="app-version"[^>]*class="app-version"/);
  assert.match(sw, /importScripts\('\.\/data\/sw-manifest\.js'\)/);
  assert.match(sw, /ausflora-shell-\$\{MANIFEST\.shellHash\}/);
  assert.ok(/^[a-f0-9]{12}$/.test(manifest.shellHash));
  assert.ok(swManifestSrc.includes(manifest.shellHash));
});

test('formatStateDistribution and formatEstablishmentNote format APC national establishment status', () => {
  assert.equal(formatEstablishmentNote({ states: { VIC: 'native', NSW: 'native' } }), 'Native to Australia.');
  assert.equal(
    formatEstablishmentNote({ states: { WA: 'native', VIC: 'naturalised' } }),
    'Native to Australia (also naturalised in some regions).'
  );
  assert.equal(
    formatEstablishmentNote({ states: { VIC: 'naturalised' } }),
    'Naturalised (introduced) in Australia.'
  );
  assert.equal(
    formatEstablishmentNote({ states: { TAS: 'presumed_extinct' } }),
    'Presumed extinct in Australia.'
  );
  assert.equal(formatEstablishmentNote(null), '');

  const dist = formatStateDistribution({ states: { VIC: 'native', WA: 'naturalised', NSW: 'native' } });
  assert.deepEqual(
    dist.map(d => [d.code, d.status]),
    [
      ['WA', 'naturalised'],
      ['NSW', 'native'],
      ['VIC', 'native']
    ]
  );

  // Compact APC status codes emitted by fetch-apc.js ('n', 'i', 'ni', 'u') and ext arrays
  assert.equal(formatEstablishmentNote({ states: { WA: 'n', NT: 'n' } }), 'Native to Australia.');
  assert.equal(formatEstablishmentNote({ states: { VIC: 'i' } }), 'Naturalised (introduced) in Australia.');
  assert.equal(
    formatEstablishmentNote({ states: { NSW: 'ni' } }),
    'Native to Australia (also naturalised in some regions).'
  );
  assert.equal(formatEstablishmentNote({ states: { SA: 'u' } }), 'Occurrence status in Australia uncertain.');
  assert.equal(
    formatEstablishmentNote({ ext: ['LHI', 'NI'] }),
    'Recorded in Australian external territories.'
  );

  const compactDist = formatStateDistribution({ states: { WA: 'n', VIC: 'i', NSW: 'ni' }, ext: ['LHI'] });
  assert.deepEqual(
    compactDist.map(d => [d.code, d.status, d.label]),
    [
      ['WA', 'native', 'Native'],
      ['NSW', 'native_and_naturalised', 'Native & naturalised'],
      ['VIC', 'naturalised', 'Naturalised'],
      ['LHI', 'present', 'Present']
    ]
  );

  // Verify against real bundled descriptions.json entry (Melastoma affine)
  const bundledDescData = JSON.parse(
    fs.readFileSync(new URL('../web/public/data/descriptions.json', import.meta.url), 'utf8')
  );
  const melastoma = bundledDescData.taxa['apc-n7512892'];
  assert.ok(melastoma?.dist);
  assert.equal(formatEstablishmentNote(melastoma.dist), 'Native to Australia.');
  assert.ok(formatStateDistribution(melastoma.dist).every(d => d.status === 'native' && d.label === 'Native'));

  // Verify bundled Eucalyptus camaldulensis has national classification and state distribution.
  const speciesIndexData = JSON.parse(fs.readFileSync(new URL('../web/public/data/species-index.json', import.meta.url), 'utf8'));
  const descData = JSON.parse(fs.readFileSync(new URL('../web/public/data/descriptions.json', import.meta.url), 'utf8'));
  const index = loadSpeciesIndex(speciesIndexData);
  const redGum = [...index.values()].find(t => t.name === 'Eucalyptus camaldulensis' && t.rank === 'SPECIES');
  assert.ok(redGum);
  const profile = descData.taxa[redGum.id];
  assert.ok(profile?.dist?.states && Object.keys(profile.dist.states).length >= 5);
  const cls = resolveTaxonClassification(profile, descData.classifications);
  assert.equal(cls.find(c => c.key === 'family')?.name, 'Myrtaceae');
});
