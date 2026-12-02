# AusFlora Offline

Offline Progressive Web App (PWA) for Australian vascular plant identification keys, taxonomy, and IBRA7 bioregion distributions — built exclusively from open CC-BY data sources.

## Phase 1 Scope (National Core + Keys)

- **Taxonomic spine & state/territory distributions**: Australian Plant Census (APC / NSL) — 34,602 accepted vascular taxa, 65k+ synonyms resolved to canonical APC `taxonID`s, common names, higher classification, and per-state/territory native/naturalised status.
- **Dichotomous keys**: 8,346 keys across all 9 Australian vascular flora KeyBase projects (Flora of Australia, WA, NT, SA, QLD, NSW, ACT, VIC, TAS), playable in step-by-step or bracketed mode with inline species result cards (`#dichotomous-result`).
- **State / All-Australia switcher**: Filter keys, starting key trees, and species search by jurisdiction without cross-state key title collisions.
- **IBRA7 bioregions (89 regions) + ALA occurrence density**: National IBRA7 SVG map and location-based key/species filtering using 3×32-bit multi-word bitsets.
- **Botanical glossary**: Interactive inline glossary popovers for botanical terms.

*(Flora of Australia prose descriptions are deferred to Phase 2; photos and VicFlora-only multi-access Lucid keys are excluded in Phase 1.)*

## Data Pipeline & Scripts

Requires Node.js >= 18.

```bash
# Fetch open CC-BY upstream datasets
npm run fetch:apc                        # APC / NSL taxonomy & common names
npm run fetch:bioregions                 # IBRA7 89-region polygons (ALA Spatial cl1048)
npm run fetch:ala                        # ALA Biocache Plantae occurrence counts by IBRA7
npm run fetch:keybase                    # All 9 Australian KeyBase projects (supports --project <id>)

# Compile web bundles into web/public/data/
npm run build:web

# Run unit tests
npm test
```

## Open Data Attributions

- **Dichotomous keys**: [KeyBase](https://keybase.rbg.vic.gov.au/) — Royal Botanic Gardens Victoria and contributing Australian herbaria, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Taxonomic spine & state distributions**: [Australian Plant Census (APC) / National Species List (NSL)](https://biodiversity.org.au/nsl/), licensed under [CC BY 3.0 AU](https://creativecommons.org/licenses/by/3.0/au/).
- **IBRA7 bioregions & occurrence counts**: [Atlas of Living Australia (ALA)](https://www.ala.org.au/) and IBRA7 (Australian Government DCCEEW), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Botanical glossary**: VicFlora Glossary (Royal Botanic Gardens Victoria), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
