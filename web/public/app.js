import { createNavigatorFromData } from './modules/dichotomous.js';
import {
  findGenusSpecies,
  findInfraspecificTaxa,
  formatEstablishmentNote,
  formatStateDistribution,
  getProseShardId,
  loadSpeciesIndex,
  resolveTaxonClassification,
  STATE_CODES,
  STATE_NAMES,
  taxonUrlFromId
} from './modules/species.js';
import { Glossary } from './modules/glossary.js';
import { createDataStore, createOfflineManager, createRetryableLoader } from './modules/offline.js';
import { bitsetFromCodes, bitsetIntersects, isBitsetEmpty } from './modules/bitset.js';
import {
  createBioregionMap,
  createLocationPickerMap,
  ensureBioregionsLoaded,
  formatLocationAreaLabel,
  formatLocationShortLabel,
  getLocationBioregionCodes,
  getLocationBioregionNames,
  getPrimaryStateForBioregion,
  getStatesForBioregions,
  locationTracker,
  normalizeRadiusKm
} from './modules/bioregions.js';
import { createHistoryTracker, parseRoute, formatRoute } from './modules/router.js';
import { createSearchIndex, searchUnified } from './modules/search.js';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const statusEl = document.querySelector('#status');
const aboutLink = document.querySelector('#about-link');
const historyNavElements = {
  backBtn: document.querySelector('#history-back-btn'),
  forwardBtn: document.querySelector('#history-forward-btn')
};
const historyTracker = createHistoryTracker();
const views = {
  home: document.querySelector('#view-home'),
  key: document.querySelector('#view-dichotomous'),
  taxon: document.querySelector('#view-species'),
  glossary: document.querySelector('#view-glossary'),
  location: document.querySelector('#view-location'),
  about: document.querySelector('#view-about')
};

const locationElements = {
  headerLink: document.querySelector('#location-link'),
  headerLabel: document.querySelector('#location-link-label'),
  banner: document.querySelector('#location-banner'),
  bannerName: document.querySelector('#location-banner-name'),
  summary: document.querySelector('#location-current-summary'),
  coveredRegions: document.querySelector('#location-covered-regions'),
  gpsBtn: document.querySelector('#location-gps-btn'),
  clearBtn: document.querySelector('#location-clear-btn'),
  feedback: document.querySelector('#location-feedback'),
  mapHost: document.querySelector('#location-map-host'),
  radiusSlider: document.querySelector('#location-radius-slider'),
  regionMultiselect: document.querySelector('#location-region-multiselect'),
  regionTrigger: document.querySelector('#location-region-trigger'),
  regionTriggerText: document.querySelector('#location-region-trigger-text'),
  regionPanel: document.querySelector('#location-region-panel'),
  regionFilter: document.querySelector('#location-region-filter'),
  regionClearBtn: document.querySelector('#location-region-clear'),
  regionDoneBtn: document.querySelector('#location-region-done'),
  regionList: document.querySelector('#location-region-list'),
  regionEmpty: document.querySelector('#location-region-empty')
};

const searchElements = {
  shell: document.querySelector('#unified-search-shell'),
  input: document.querySelector('#unified-search'),
  clear: document.querySelector('#unified-search-clear'),
  cancel: document.querySelector('#unified-search-cancel'),
  results: document.querySelector('#unified-search-results')
};

const homeElements = {
  content: document.querySelector('#home-content'),
  startKeyBtn: document.querySelector('#home-start-key-btn'),
  startKeyTitle: document.querySelector('#home-start-key-title'),
  startKeySubtitle: document.querySelector('#home-start-key-subtitle'),
  dichCount: document.querySelector('#home-dich-count'),
  speciesCount: document.querySelector('#home-species-count')
};

const dichElements = {
  header: document.querySelector('#dichotomous-header'),
  options: document.querySelector('#dichotomous-options'),
  result: document.querySelector('#dichotomous-result'),
  bracketed: document.querySelector('#dichotomous-bracketed'),
  modeButtons: document.querySelectorAll('[data-dich-mode]'),
  back: document.querySelector('#dichotomous-back'),
  restart: document.querySelector('#dichotomous-restart')
};

const speciesElements = {
  detail: document.querySelector('#species-detail'),
  rankBadge: document.querySelector('#species-rank-badge')
};

const glossaryElements = {
  detail: document.querySelector('#glossary-detail')
};

const offlineCoreStatusEl = document.querySelector('#offline-core-status');
const offlineControlsEl = document.querySelector('#offline-controls');
const appVersionEl = document.querySelector('#app-version');
const installAppBtn = document.querySelector('#install-app-btn');
let deferredInstallPrompt = null;
let coreControlsHtml = '';

const dataStore = createDataStore();
let activeUpdateCheckPromise = null;
let updateCheckState = { phase: 'idle', message: null };
let appBooted = false;
let dichControlsBound = false;
let statusOwnedByOffline = false;
let descriptionRenderSeq = 0;
let routeRenderSeq = 0;

let unifiedSearchIndex = null;
let dichKeyMetaById = new Map();

let dichNavigator = null;
let globalDichKeys = {};
let dichResult = null;
let resetDichStackOnNextNav = false;
const lastStepByKey = new Map();

let descriptions = {};
let classifications = [];
let taxonIndex = new Map();
let currentSpeciesId = null;
let glossary = null;
const glossaryPopover = document.querySelector('#gloss-popover');

let currentRoute = { view: 'home' };
let previousRoute = null;
let hasInAppHistory = false;
let searchTakeoverOpen = false;
let activeSearchScope = 'all';
let activeSearchIndex = -1;
let searchIgnoreLocationFilter = false;

const READY_MESSAGE = 'Ready to use offline. Add to Home Screen for easy access.';
const READY_INSTALLED_MESSAGE = 'Ready to use offline.';

function isRunningStandalone() {
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
      navigator.standalone === true
  );
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
}

function routesEqual(a, b) {
  return Boolean(a && b && formatRoute(a) === formatRoute(b));
}

function updateVersionBadge(manifest) {
  if (appVersionEl && manifest?.shellHash) {
    appVersionEl.textContent = `v${manifest.shellHash.slice(0, 7)}`;
  }
}

function setStatus(message, { managedByOffline = false } = {}) {
  statusOwnedByOffline = managedByOffline;
  if (statusEl) {
    statusEl.textContent = message || '';
  }
}

function getOfflineStatusMessage() {
  const offline = offlineManager.getState();
  if (offline.status === 'ready') {
    return isRunningStandalone() ? READY_INSTALLED_MESSAGE : READY_MESSAGE;
  }
  if (offline.status === 'unsupported') {
    return 'Keys loaded. Offline caching is unavailable in this browser.';
  }
  if (offline.status === 'offline-incomplete') {
    return 'Offline setup incomplete — reconnect to finish downloading keys for offline use.';
  }
  if (offline.status === 'failed') {
    return 'Offline download was interrupted — retrying automatically when connected…';
  }
  if (Number.isFinite(offline.loadedBytes) && Number.isFinite(offline.totalBytes) && offline.totalBytes > 0) {
    return `Downloading keys for offline use (${formatBytes(offline.loadedBytes)} / ${formatBytes(offline.totalBytes)})…`;
  }
  if (Number.isFinite(offline.cached) && Number.isFinite(offline.total) && offline.total > 0) {
    return `Downloading keys for offline use (${offline.cached}/${offline.total})…`;
  }
  return 'Downloading keys for offline use…';
}

function setOfflineStatus() {
  setStatus(getOfflineStatusMessage(), { managedByOffline: true });
}

function renderOfflineControls() {
  if (!offlineControlsEl) return;
  offlineControlsEl.innerHTML = coreControlsHtml;
}

function setCoreControls(html) {
  coreControlsHtml = html || '';
  renderOfflineControls();
}

function renderOfflineCoreStatus() {
  if (!offlineCoreStatusEl) return;
  const offline = offlineManager.getState();
  if (offline.status === 'ready') {
    if (offline.updating) {
      offlineCoreStatusEl.textContent = 'Downloading app & keys update… The app will reload once finished.';
      setCoreControls('<button type="button" class="secondary" disabled>Updating…</button>');
      return;
    }
    if (updateCheckState.phase === 'checking') {
      offlineCoreStatusEl.textContent = 'Checking for updates…';
      setCoreControls('<button type="button" class="secondary" disabled>Checking…</button>');
      return;
    }
    offlineCoreStatusEl.textContent =
      updateCheckState.phase === 'done' && updateCheckState.message
        ? updateCheckState.message
        : 'Offline keys & taxonomy ready.';
    setCoreControls('<button type="button" class="secondary" data-check-updates="true">Check for updates</button>');
    return;
  }
  if (offline.status === 'unsupported') {
    offlineCoreStatusEl.textContent =
      'Offline caching is unavailable in this browser (e.g. private browsing or an in-app browser). Open in Safari or Chrome to use offline.';
    setCoreControls('');
    return;
  }
  if (offline.status === 'installing' || offline.status === 'checking') {
    const progress =
      Number.isFinite(offline.loadedBytes) && Number.isFinite(offline.totalBytes) && offline.totalBytes > 0
        ? ` (${formatBytes(offline.loadedBytes)} / ${formatBytes(offline.totalBytes)})`
        : (Number.isFinite(offline.cached) && Number.isFinite(offline.total) && offline.total > 0
          ? ` (${offline.cached}/${offline.total})`
          : '');
    offlineCoreStatusEl.textContent = `Downloading keys & taxonomy for offline use${progress}… Keep this app open with reception until finished.`;
    setCoreControls('');
    return;
  }
  offlineCoreStatusEl.textContent =
    offline.status === 'offline-incomplete'
      ? 'Offline keys & taxonomy have not finished downloading yet. Reconnect to finish.'
      : 'Offline download was interrupted before finishing.';
  setCoreControls('<button type="button" class="secondary" data-offline-retry="true">Retry offline download</button>');
}

const offlineManager = createOfflineManager({
  dataStore,
  onStateChange(state) {
    renderOfflineCoreStatus();
    if (appBooted && statusOwnedByOffline) {
      setOfflineStatus();
    }
    if (state.status === 'ready') {
      retryMissingViewData({ retryIfInFlight: true });
    }
  }
});

function initInstallPrompt() {
  if (!installAppBtn) return;

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installAppBtn.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installAppBtn.hidden = true;
    if (appBooted && statusOwnedByOffline) {
      setOfflineStatus();
    }
  });

  installAppBtn.addEventListener('click', async () => {
    const promptEvent = deferredInstallPrompt;
    if (!promptEvent) return;
    deferredInstallPrompt = null;
    installAppBtn.hidden = true;
    try {
      await promptEvent.prompt();
      await promptEvent.userChoice;
    } catch {
      // User dismissed or browser cancelled the install prompt.
    }
  });
}

function formatMeasurement(value) {
  if (!Number.isFinite(value)) return '';
  return Number(value).toLocaleString(undefined, {
    maximumFractionDigits: 2,
    minimumFractionDigits: Number.isInteger(Number(value)) ? 0 : 1
  });
}

// ---------------------------------------------------------------------------
// Data loaders (all backed by Cache Storage via dataStore)
// ---------------------------------------------------------------------------

async function loadGlossary() {
  try {
    const terms = await dataStore.readJson('glossary');
    glossary = new Glossary(terms);
    return terms;
  } catch (error) {
    console.warn('Could not load glossary:', error);
    return [];
  }
}

async function loadCoreData() {
  setStatus('Loading search index…');
  dataStore.loadManifest().then(updateVersionBadge).catch(() => {});
  const [searchIndexBundle, speciesIndexBundle, glossaryTerms] = await Promise.all([
    dataStore.readJson('searchIndex'),
    dataStore.readJson('speciesIndex'),
    loadGlossary()
  ]);

  taxonIndex = loadSpeciesIndex(speciesIndexBundle);
  unifiedSearchIndex = createSearchIndex(searchIndexBundle, taxonIndex, glossaryTerms);
  dichKeyMetaById = unifiedSearchIndex.dichKeyById;

  if (dichNavigator) {
    syncDichNavigatorLocationFilter(dichNavigator);
  }

  renderHomeQuickStart();
  renderUnifiedSearch();
  if (currentRoute.view === 'key' && dichNavigator) {
    renderDichotomousRoute(currentRoute, ++routeRenderSeq);
  }
  setOfflineStatus();
}

const dichLoader = createRetryableLoader(async () => {
  setStatus('Loading dichotomous keys…');
  const bundle = await dataStore.readJson('dichotomous');
  globalDichKeys = bundle.keys || {};
  setOfflineStatus();
});

function ensureDichotomousLoaded({ retryIfInFlight = false } = {}) {
  return dichLoader.run({ retryIfInFlight }).catch(error => {
    console.error(error);
    const msg =
      navigator.onLine === false
        ? 'Offline — dichotomous keys have not finished downloading yet. Reconnect to load.'
        : error.message;
    setStatus(msg);
    throw error;
  });
}

const descriptionsLoader = createRetryableLoader(async () => {
  const bundle = await dataStore.readJson('descriptions');
  descriptions = bundle.taxa || {};
  classifications = Array.isArray(bundle.classifications) ? bundle.classifications : [];
});

function ensureDescriptionsLoaded({ retryIfInFlight = false } = {}) {
  return descriptionsLoader.run({ retryIfInFlight }).catch(error => {
    console.warn('Could not load descriptions:', error);
  });
}

const proseShards = new Map();
const proseShardLoaders = new Map();

async function loadTaxonProse(taxonId) {
  if (!taxonId) return null;
  const shardId = getProseShardId(taxonId);
  if (proseShards.has(shardId)) {
    return proseShards.get(shardId)?.[taxonId] || null;
  }
  let loader = proseShardLoaders.get(shardId);
  if (!loader) {
    loader = createRetryableLoader(async () => {
      const data = await dataStore.readJson(`prose-${shardId}`);
      proseShards.set(shardId, data || {});
    });
    proseShardLoaders.set(shardId, loader);
  }
  try {
    await loader.run();
    return proseShards.get(shardId)?.[taxonId] || null;
  } catch (error) {
    // Gracefully handle builds without prose shards or transient offline errors.
    if (!/Unknown data bundle/i.test(String(error?.message || ''))) {
      console.warn(`Could not load prose shard ${shardId}:`, error);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hash router
// ---------------------------------------------------------------------------

function updateHistoryNavButtons() {
  const { canGoBack, canGoForward } = historyTracker.getState();
  if (historyNavElements.backBtn) {
    historyNavElements.backBtn.disabled = !canGoBack;
  }
  if (historyNavElements.forwardBtn) {
    historyNavElements.forwardBtn.disabled = !canGoForward;
  }
}

function initHistoryNav() {
  historyNavElements.backBtn?.addEventListener('click', () => {
    historyTracker.back();
  });
  historyNavElements.forwardBtn?.addEventListener('click', () => {
    historyTracker.forward();
  });
  window.addEventListener('popstate', () => {
    historyTracker.onNavigate();
    updateHistoryNavButtons();
  });
  window.addEventListener('pageshow', () => {
    if (currentRoute.view !== 'search' && (searchTakeoverOpen || searchElements.input?.value)) {
      clearUnifiedSearch({ focus: false });
      searchElements.input?.blur();
    }
    updateHistoryNavButtons();
  });
  updateHistoryNavButtons();
}

function navigateTo(route, { replace = false } = {}) {
  const nextHash = formatRoute(route);
  const currentHash = window.location.hash || '#/';
  if (replace) {
    historyTracker.replaceUrl(nextHash);
    applyHashChange({ recordHistory: false });
    return;
  }
  if (currentHash === nextHash) {
    renderRoute(parseRoute(nextHash));
    return;
  }
  window.location.hash = nextHash;
}

function setActiveView(viewName) {
  document.body.classList.toggle('is-home', viewName === 'home');
  Object.entries(views).forEach(([name, section]) => {
    if (!section) return;
    section.classList.toggle('visible', name === viewName);
  });
  if (viewName !== 'home' && homeElements.multiDropdown) {
    homeElements.multiDropdown.open = false;
  }
  if (viewName !== 'location') {
    setLocationRegionDropdownOpen(false);
  }
  if (aboutLink) {
    aboutLink.classList.toggle('active', viewName === 'about');
  }
  if (locationElements.headerLink) {
    const isLocation = viewName === 'location';
    locationElements.headerLink.classList.toggle('active', isLocation);
    if (isLocation) {
      locationElements.headerLink.setAttribute('aria-current', 'page');
    } else {
      locationElements.headerLink.removeAttribute('aria-current');
    }
  }
  updateLocationBanner(locationTracker.getLocation(), viewName);
}

function applyHashChange({ recordHistory = true } = {}) {
  if (recordHistory) {
    historyTracker.onNavigate();
    updateHistoryNavButtons();
  }
  hideGlossaryTerm();
  const nextRoute = parseRoute(window.location.hash);
  if (recordHistory && !routesEqual(currentRoute, nextRoute)) {
    previousRoute = currentRoute;
    hasInAppHistory = true;
  }
  currentRoute = nextRoute;
  if (currentRoute.view === 'search') {
    activeSearchScope = currentRoute.scope || 'all';
    searchElements.input.value = currentRoute.query || '';
    searchIgnoreLocationFilter = Boolean(currentRoute.all);
    searchTakeoverOpen = true;
    activeSearchIndex = -1;
    renderUnifiedSearch();
    if (!currentRoute.query) {
      requestAnimationFrame(() => {
        if (currentRoute.view === 'search' && !searchElements.input.value) {
          searchElements.input.focus();
        }
      });
    } else if (document.activeElement === searchElements.input) {
      searchElements.input.blur();
    }
  } else {
    clearUnifiedSearch({ focus: false });
    if (document.activeElement === searchElements.input) {
      searchElements.input.blur();
    }
  }
  renderRoute(currentRoute);
}

async function renderRoute(route) {
  const seq = ++routeRenderSeq;
  setActiveView(route.view);
  if (route.view !== 'key') {
    resetDichStackOnNextNav = false;
  }

  if (route.view === 'home' || route.view === 'search') {
    renderUnifiedSearch();
    return;
  }
  if (route.view === 'about') {
    if (updateCheckState.phase === 'done') {
      updateCheckState = { phase: 'idle', message: null };
    }
    renderOfflineCoreStatus();
    return;
  }
  if (route.view === 'location') {
    await renderLocationRoute(seq);
    return;
  }
  if (route.view === 'key') {
    await renderDichotomousRoute(route, seq);
    return;
  }
  if (route.view === 'taxon') {
    await renderTaxonRoute(route, seq);
    return;
  }
  if (route.view === 'glossary') {
    await renderGlossaryRoute(route, seq);
  }
}

// ---------------------------------------------------------------------------
// Location-derived jurisdiction scoping (KeyBase state flora + Flora of Australia)
// ---------------------------------------------------------------------------

function getActiveJurisdiction(ctx = getActiveBioregionContext()) {
  if (!ctx?.code) return 'AU';
  return getPrimaryStateForBioregion(ctx.code) || 'AU';
}

function getAllowedKeyJurisdictions(bioregionCodes) {
  const states = getStatesForBioregions(bioregionCodes);
  if (!states.length) return null;
  return [...states, 'AU'];
}

function getActiveJurisdictionMeta(ctx = getActiveBioregionContext()) {
  const code = getActiveJurisdiction(ctx);
  const list = unifiedSearchIndex?.jurisdictions || [];
  return list.find(j => j.code === code) || list[0] || {
    code,
    name: code === 'AU' ? 'All Australia' : (STATE_NAMES[code] || code),
    fullName: code === 'AU' ? 'Flora of Australia' : (STATE_NAMES[code] || code),
    rootKeyId: '9837'
  };
}

function getActiveJurisdictionLabel(ctx = getActiveBioregionContext()) {
  const code = getActiveJurisdiction(ctx);
  if (code === 'AU') return 'Australia';
  return STATE_NAMES[code] || code;
}

// ---------------------------------------------------------------------------
// Unified instant search UI & Home quick-start
// ---------------------------------------------------------------------------

function formatTaxonCount(count) {
  if (!Number.isFinite(count)) return '';
  return `${count.toLocaleString()} ${count === 1 ? 'taxon' : 'taxa'}`;
}

function formatKeyCount(count) {
  if (!Number.isFinite(count)) return '';
  return `${count.toLocaleString()} ${count === 1 ? 'key' : 'keys'}`;
}

function getSingleActiveBioregionIndex(ctx = getActiveBioregionContext()) {
  if (!ctx || ctx.codes.length !== 1 || !Array.isArray(taxonIndex?.bioregionCodes)) return -1;
  return taxonIndex.bioregionCodes.indexOf(ctx.codes[0]);
}

function countVisibleDichotomousKeys(filterBitset = null, allowedJurisdictions = null) {
  const keys = unifiedSearchIndex?.dichotomousKeys || [];
  const hasRegion = filterBitset && !isBitsetEmpty(filterBitset);
  const allowedSet = Array.isArray(allowedJurisdictions) && allowedJurisdictions.length
    ? new Set(allowedJurisdictions)
    : null;
  let count = 0;
  for (const entry of keys) {
    if (allowedSet && entry.jur && !allowedSet.has(entry.jur)) continue;
    if (hasRegion && entry.br && !isBitsetEmpty(entry.br) && !bitsetIntersects(entry.br, filterBitset)) continue;
    count += 1;
  }
  return count;
}

function countVisibleTaxa(filterBitset = null) {
  const taxa = unifiedSearchIndex?.taxa || [];
  const hasRegion = filterBitset && !isBitsetEmpty(filterBitset);
  if (!hasRegion) return taxa.length;
  let count = 0;
  for (const entry of taxa) {
    if (!bitsetIntersects(entry.br, filterBitset)) continue;
    count += 1;
  }
  return count;
}

function renderHomeQuickStart() {
  const ctx = getActiveBioregionContext();
  const filterBitset = ctx ? ctx.bitset : null;
  const activeJur = getActiveJurisdiction(ctx);
  const allowedJurs = ctx ? getAllowedKeyJurisdictions(ctx.codes) : null;
  const jurMeta = getActiveJurisdictionMeta(ctx);

  const startKeyId = jurMeta?.rootKeyId || '9837';
  const usingStateRoot = Boolean(activeJur !== 'AU' && jurMeta?.rootKeyId);

  if (homeElements.startKeyBtn) {
    homeElements.startKeyBtn.setAttribute(
      'href',
      formatRoute({ view: 'key', keyId: String(startKeyId) })
    );
  }
  if (homeElements.startKeyTitle) {
    homeElements.startKeyTitle.textContent = usingStateRoot
      ? `Start ${jurMeta.name} key`
      : 'Start identification key';
  }
  if (homeElements.startKeySubtitle) {
    homeElements.startKeySubtitle.textContent = usingStateRoot
      ? (jurMeta.fullName || 'Flora of Australia')
      : 'Flora of Australia: vascular plants';
  }

  if (homeElements.dichCount) {
    const dichCount = unifiedSearchIndex ? countVisibleDichotomousKeys(filterBitset, allowedJurs) : null;
    if (Number.isFinite(dichCount)) {
      homeElements.dichCount.textContent = formatKeyCount(dichCount);
      homeElements.dichCount.hidden = false;
    } else {
      homeElements.dichCount.textContent = '';
      homeElements.dichCount.hidden = true;
    }
  }

  if (homeElements.speciesCount) {
    const speciesCount = unifiedSearchIndex ? countVisibleTaxa(filterBitset) : null;
    if (Number.isFinite(speciesCount)) {
      homeElements.speciesCount.textContent = formatTaxonCount(speciesCount);
      homeElements.speciesCount.hidden = false;
    } else {
      homeElements.speciesCount.textContent = '';
      homeElements.speciesCount.hidden = true;
    }
  }
}

function formatRankBadge(rank) {
  if (!rank) return 'Taxon';
  const normalized = String(rank).toLowerCase();
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function renderSearchGroup(title, itemsHtml, actionHtml = '') {
  return `
    <div class="search-group">
      <div class="search-group-header">
        <span>${escapeHtml(title)}</span>
        ${actionHtml}
      </div>
      <ul class="search-group-list" role="presentation">${itemsHtml}</ul>
    </div>
  `;
}

function updateActiveSearchHighlight() {
  const links = Array.from(searchElements.results.querySelectorAll('.search-result-item'));
  if (!links.length) {
    activeSearchIndex = -1;
    return;
  }
  if (activeSearchIndex >= links.length) activeSearchIndex = 0;
  if (activeSearchIndex < -1) activeSearchIndex = links.length - 1;
  links.forEach((el, idx) => {
    const active = idx === activeSearchIndex;
    el.classList.toggle('is-active', active);
    if (active) el.scrollIntoView({ block: 'nearest' });
  });
}

function syncSearchScopeChrome(isSearching) {
  const scope = isSearching ? activeSearchScope : 'all';
  if (scope === 'keys') {
    searchElements.input.placeholder = 'Search dichotomous keys';
    searchElements.input.setAttribute('aria-label', 'Search dichotomous keys');
  } else if (scope === 'species') {
    searchElements.input.placeholder = 'Search species';
    searchElements.input.setAttribute('aria-label', 'Search species and common names');
  } else {
    searchElements.input.placeholder = 'Search Australian flora';
    searchElements.input.setAttribute('aria-label', 'Search species, common names, keys, or glossary');
  }
}

function renderSearchLocationBannerHtml(userLoc, userAreaLabel, isLocationFiltered) {
  if (!userLoc) return '';
  const pinIcon = `
    <svg class="location-banner-icon" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
      <path d="M10 2a5.5 5.5 0 0 0-5.5 5.5c0 4.05 5.5 10.5 5.5 10.5s5.5-6.45 5.5-10.5A5.5 5.5 0 0 0 10 2Zm0 7.5a2 2 0 1 1 0-4 2 2 0 0 1 0 4Z" fill="currentColor" />
    </svg>
  `;
  if (isLocationFiltered) {
    return `
      <div class="location-banner search-location-banner" role="region" aria-label="Search location filter">
        <div class="location-banner-info">
          ${pinIcon}
          <span>Filtering to <strong>${escapeHtml(userAreaLabel)}</strong></span>
        </div>
        <div class="location-banner-actions">
          <a href="#/location" class="location-banner-change">Change</a>
          <button type="button" class="secondary location-banner-clear" data-search-location-toggle="all">Show all Australia</button>
        </div>
      </div>
    `;
  }
  if (searchIgnoreLocationFilter) {
    return `
      <div class="location-banner search-location-banner is-unfiltered" role="region" aria-label="Search location filter">
        <div class="location-banner-info">
          ${pinIcon}
          <span>Showing all Australia</span>
        </div>
        <div class="location-banner-actions">
          <button type="button" class="secondary location-banner-clear" data-search-location-toggle="region">Filter to ${escapeHtml(userAreaLabel)}</button>
        </div>
      </div>
    `;
  }
  return '';
}

function renderDichKeyListItems(entries, { isMultiRegionSearch, activeRegionIdx }) {
  return entries
    .map(entry => {
      const showScope =
        entry.scope && entry.scope.toLowerCase() !== (entry.title || '').toLowerCase();
      const count = isMultiRegionSearch
        ? null
        : activeRegionIdx >= 0 && Number.isFinite(entry.byRegion?.[activeRegionIdx])
          ? entry.byRegion[activeRegionIdx]
          : entry.taxa;
      const jurBadge = entry.jur
        ? `<span class="result-badge result-badge--jur">${escapeHtml(entry.jur)}</span>`
        : '';
      const countBadge = Number.isFinite(count)
        ? `<span class="result-badge result-badge--dich">${escapeHtml(formatTaxonCount(count))}</span>`
        : '';
      const badges = `${jurBadge}${countBadge}`;
      return `
        <li>
          <a class="search-result-item" role="option" href="${escapeHtml(formatRoute({ view: 'key', keyId: entry.id }))}">
            <span class="search-result-main">
              <span class="search-result-title">${escapeHtml(entry.title)}</span>
              ${showScope ? `<span class="search-result-sub">${escapeHtml(entry.scope)}</span>` : ''}
            </span>
            ${badges ? `<span class="search-result-badges">${badges}</span>` : ''}
          </a>
        </li>
      `;
    })
    .join('');
}

function renderUnifiedSearch() {
  const query = searchElements.input.value;
  const trimmed = query.trim();

  searchElements.clear.hidden = query.length === 0;

  const onSearchRoute = currentRoute.view === 'search';
  const isSearching = onSearchRoute || (trimmed.length >= 2 && searchTakeoverOpen);
  const wasSearching = document.body.classList.contains('is-searching');
  document.body.classList.toggle('is-searching', isSearching);
  if (searchElements.cancel) {
    searchElements.cancel.hidden = !isSearching;
  }
  syncSearchScopeChrome(isSearching);

  if (!isSearching) {
    searchElements.results.hidden = true;
    searchElements.results.innerHTML = '';
    searchElements.input.setAttribute('aria-expanded', 'false');
    activeSearchIndex = -1;
    return;
  }

  if (!wasSearching) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  searchElements.results.hidden = false;
  searchElements.input.setAttribute('aria-expanded', 'true');

  if (!unifiedSearchIndex) {
    searchElements.results.innerHTML = '<p class="search-empty">Loading search index…</p>';
    return;
  }

  const userLoc = locationTracker.getLocation();
  const userAreaLabel = userLoc ? formatLocationAreaLabel(userLoc) : '';
  const activeBioregionCodes =
    userLoc && !searchIgnoreLocationFilter ? getLocationBioregionCodes(userLoc) : [];
  const isLocationFiltered = activeBioregionCodes.length > 0;
  const activeRegionIdx =
    activeBioregionCodes.length === 1 && Array.isArray(taxonIndex?.bioregionCodes)
      ? taxonIndex.bioregionCodes.indexOf(activeBioregionCodes[0])
      : -1;
  const activeFilterBitset = activeBioregionCodes.length
    ? bitsetFromCodes(activeBioregionCodes, unifiedSearchIndex.bioregionIndexByCode)
    : null;
  const allowedKeyJurisdictions = isLocationFiltered
    ? getAllowedKeyJurisdictions(activeBioregionCodes)
    : null;
  const activeJur = isLocationFiltered ? getActiveJurisdiction() : 'AU';

  const locationBannerHtml = renderSearchLocationBannerHtml(userLoc, userAreaLabel, isLocationFiltered);

  if (trimmed.length < 2) {
    const blocks = [];
    if (locationBannerHtml) blocks.push(locationBannerHtml);

    if (activeSearchScope === 'keys' && trimmed.length === 0) {
      const allowedSet = allowedKeyJurisdictions ? new Set(allowedKeyJurisdictions) : null;
      const hasRegion = activeFilterBitset && !isBitsetEmpty(activeFilterBitset);
      const visibleKeys = unifiedSearchIndex.dichotomousKeys.filter(entry => {
        if (allowedSet && entry.jur && !allowedSet.has(entry.jur)) return false;
        if (hasRegion && entry.br && !isBitsetEmpty(entry.br) && !bitsetIntersects(entry.br, activeFilterBitset)) {
          return false;
        }
        return true;
      });
      const BROWSE_LIMIT = 50;
      const shownKeys = visibleKeys.slice(0, BROWSE_LIMIT);
      if (shownKeys.length) {
        const items = renderDichKeyListItems(shownKeys, {
          isMultiRegionSearch: activeBioregionCodes.length > 1,
          activeRegionIdx
        });
        blocks.push(
          renderSearchGroup(`Dichotomous Keys (${visibleKeys.length.toLocaleString()})`, items)
        );
        if (visibleKeys.length > BROWSE_LIMIT) {
          blocks.push(
            `<p class="search-browse-note">Showing ${BROWSE_LIMIT} of ${visibleKeys.length.toLocaleString()} keys — type above to filter by genus, family, common name, or key ID.</p>`
          );
        }
      } else {
        blocks.push('<p class="search-empty">No dichotomous keys available for this selection.</p>');
      }
      searchElements.results.innerHTML = blocks.join('');
      activeSearchIndex = -1;
      return;
    }

    if (activeSearchScope === 'species' && trimmed.length === 0) {
      const visibleCount = countVisibleTaxa(activeFilterBitset);
      const regionNote = isLocationFiltered
        ? ` in ${escapeHtml(userAreaLabel)}`
        : ' in Australia';
      blocks.push(
        `<p class="search-empty">Type a scientific or common name to search ${visibleCount.toLocaleString()} taxa${regionNote} — e.g. <em>Acacia</em>, <em>Eucalyptus</em>, banksia.</p>`
      );
      searchElements.results.innerHTML = blocks.join('');
      activeSearchIndex = -1;
      return;
    }

    const shortHint =
      activeSearchScope === 'keys'
        ? 'Type at least 2 characters to search dichotomous keys.'
        : activeSearchScope === 'species'
          ? 'Type at least 2 characters to search species and common names.'
          : 'Type at least 2 characters to search species, common names, keys, or glossary.';
    blocks.push(`<div class="search-empty">${shortHint}</div>`);
    searchElements.results.innerHTML = blocks.join('');
    activeSearchIndex = -1;
    return;
  }

  const {
    dichotomousKeys,
    taxa,
    glossaryTerms,
    filteredOutDichKeys,
    filteredOutTaxa
  } = searchUnified(unifiedSearchIndex, trimmed, {
    scope: activeSearchScope,
    dichLimit: activeSearchScope === 'keys' ? 50 : 12,
    taxonLimit: activeSearchScope === 'species' ? 50 : 30,
    glossaryLimit: 10,
    bioregionCodes: activeBioregionCodes,
    jurisdictions: allowedKeyJurisdictions
  });

  const groups = [];
  if (locationBannerHtml) {
    groups.push(locationBannerHtml);
  }

  if (dichotomousKeys.length) {
    const items = renderDichKeyListItems(dichotomousKeys, {
      isMultiRegionSearch: activeBioregionCodes.length > 1,
      activeRegionIdx
    });
    groups.push(renderSearchGroup(`Dichotomous Keys (${dichotomousKeys.length})`, items));
  }

  if (taxa.length) {
    const items = taxa
      .map(entry => {
        const subLabel =
          entry.vernacular && entry.matchedVernacular && entry.matchedVernacular !== entry.vernacular
            ? `${entry.vernacular} · ${entry.matchedVernacular}`
            : (entry.vernacular || entry.matchedVernacular || '');
        const hasKey = Boolean(
          (entry.keysByJur && activeJur && entry.keysByJur[activeJur]) ||
          entry.toKey
        );
        return `
          <li>
            <a class="search-result-item" role="option" href="${escapeHtml(formatRoute({ view: 'taxon', taxonId: entry.id }))}">
              <span class="search-result-main">
                <span class="search-result-title scientific_name">${escapeHtml(entry.name)}</span>
                ${subLabel ? `<span class="search-result-sub">${escapeHtml(subLabel)}</span>` : ''}
              </span>
              <span class="search-result-badges">
                ${hasKey ? '<span class="result-badge result-badge--has-key">Has key</span>' : ''}
                <span class="result-badge result-badge--taxon">${escapeHtml(formatRankBadge(entry.rank))}</span>
              </span>
            </a>
          </li>
        `;
      })
      .join('');

    groups.push(renderSearchGroup(`Taxa & Species (${taxa.length})`, items));
  } else if (userLoc && isLocationFiltered && (filteredOutTaxa > 0 || (filteredOutDichKeys > 0 && !dichotomousKeys.length))) {
    let headerLabel;
    let emptyMessage;
    if (filteredOutTaxa > 0 && filteredOutDichKeys > 0 && !dichotomousKeys.length) {
      headerLabel = 'Keys & Taxa (0)';
      emptyMessage = `No keys or taxa in ${escapeHtml(userAreaLabel)} matching “${escapeHtml(trimmed)}” (${filteredOutDichKeys} ${filteredOutDichKeys === 1 ? 'key' : 'keys'}, ${filteredOutTaxa} ${filteredOutTaxa === 1 ? 'taxon' : 'taxa'} in ${escapeHtml(jurLabel)}).`;
    } else if (filteredOutTaxa > 0) {
      headerLabel = 'Taxa & Species (0)';
      emptyMessage = `No taxa in ${escapeHtml(userAreaLabel)} matching “${escapeHtml(trimmed)}” (${filteredOutTaxa} in ${escapeHtml(jurLabel)}).`;
    } else {
      headerLabel = 'Dichotomous Keys (0)';
      emptyMessage = `No dichotomous keys in ${escapeHtml(userAreaLabel)} matching “${escapeHtml(trimmed)}” (${filteredOutDichKeys} in ${escapeHtml(jurLabel)}).`;
    }
    const emptyTaxaNote = `
      <div class="search-group">
        <div class="search-group-header">
          <span>${escapeHtml(headerLabel)}</span>
        </div>
        <p class="search-empty search-empty--filtered">
          ${emptyMessage}
          <button type="button" class="link search-empty-toggle" data-search-location-toggle="all">Show all ${escapeHtml(jurLabel)}</button>
        </p>
      </div>
    `;
    groups.push(emptyTaxaNote);
  }

  if (glossaryTerms.length) {
    const items = glossaryTerms
      .map(
        entry => `
          <li>
            <a class="search-result-item" role="option" href="${escapeHtml(formatRoute({ view: 'glossary', term: entry.name }))}">
              <span class="search-result-main">
                <span class="search-result-title">${escapeHtml(entry.name)}</span>
                ${entry.preview ? `<span class="search-result-sub">${escapeHtml(entry.preview)}</span>` : ''}
              </span>
              <span class="search-result-badges">
                <span class="result-badge result-badge--glossary">Glossary</span>
              </span>
            </a>
          </li>
        `
      )
      .join('');
    groups.push(renderSearchGroup(`Glossary (${glossaryTerms.length})`, items));
  }

  const hasResultGroups = locationBannerHtml ? groups.length > 1 : groups.length > 0;
  if (!hasResultGroups) {
    const noun =
      activeSearchScope === 'keys'
        ? 'dichotomous keys'
        : activeSearchScope === 'species'
          ? 'species or taxa'
          : 'keys, taxa, or glossary terms';
    const emptyHtml = `<p class="search-empty">No ${noun} matching “${escapeHtml(trimmed)}”.</p>`;
    searchElements.results.innerHTML = locationBannerHtml ? `${groups[0]}${emptyHtml}` : emptyHtml;
    activeSearchIndex = -1;
    return;
  }

  searchElements.results.innerHTML = groups.join('');
  activeSearchIndex = -1;
}

function buildSearchRoute(query, { scope = activeSearchScope, all = searchIgnoreLocationFilter } = {}) {
  const normalizedScope = scope === 'keys' || scope === 'species' ? scope : null;
  const trimmed = String(query || '').trim();
  if (normalizedScope) {
    return {
      view: 'search',
      scope: normalizedScope,
      query: trimmed,
      all: Boolean(trimmed && all)
    };
  }
  if (!trimmed) return null;
  return {
    view: 'search',
    query: trimmed,
    all: Boolean(all)
  };
}

function clearUnifiedSearch({ focus = false, keepScope = false } = {}) {
  searchElements.input.value = '';
  activeSearchIndex = -1;
  if (keepScope && (activeSearchScope === 'keys' || activeSearchScope === 'species')) {
    searchTakeoverOpen = true;
    searchIgnoreLocationFilter = false;
    if (currentRoute.view === 'search') {
      const updated = buildSearchRoute('', { scope: activeSearchScope, all: false });
      if (updated) {
        historyTracker.replaceUrl(formatRoute(updated));
        currentRoute = updated;
      }
    }
  } else {
    activeSearchScope = 'all';
    searchTakeoverOpen = false;
    searchIgnoreLocationFilter = false;
  }
  renderUnifiedSearch();
  if (focus) searchElements.input.focus();
}

function exitSearch() {
  searchElements.input.blur();
  if (currentRoute.view === 'search') {
    if (historyTracker.canGoBack()) {
      historyTracker.back();
    } else {
      navigateTo({ view: 'home' }, { replace: true });
    }
    return;
  }
  clearUnifiedSearch({ focus: false });
}

// Commits the final search query as a single history entry right before navigating
// to a chosen result, so Back returns to the search results without per-keystroke clutter.
function commitSearchAndNavigate(targetRoute) {
  if (routesEqual(currentRoute, targetRoute)) {
    clearUnifiedSearch({ focus: false });
    searchElements.input.blur();
    return;
  }
  const trimmed = searchElements.input.value.trim();
  if (trimmed.length >= 2) {
    const searchRoute = buildSearchRoute(trimmed, {
      scope: activeSearchScope,
      all: searchIgnoreLocationFilter
    });
    if (searchRoute) {
      const searchHash = formatRoute(searchRoute);
      if (currentRoute.view === 'search') {
        if (!routesEqual(currentRoute, searchRoute)) {
          historyTracker.replaceUrl(searchHash);
          currentRoute = searchRoute;
        }
      } else {
        historyTracker.pushUrl(searchHash);
        previousRoute = currentRoute;
        currentRoute = searchRoute;
        hasInAppHistory = true;
        updateHistoryNavButtons();
      }
    }
  } else if (currentRoute.view !== 'search') {
    clearUnifiedSearch({ focus: false });
  }
  searchElements.input.blur();
  navigateTo(targetRoute);
}

function initUnifiedSearch() {
  searchElements.input.addEventListener('input', () => {
    if (currentRoute.view === 'search') {
      searchTakeoverOpen = true;
    } else {
      searchTakeoverOpen = searchElements.input.value.trim().length >= 2;
    }
    renderUnifiedSearch();
  });

  searchElements.input.addEventListener('focus', () => {
    if (currentRoute.view === 'search' || searchElements.input.value.trim().length >= 2) {
      searchTakeoverOpen = true;
      renderUnifiedSearch();
    }
  });

  searchElements.input.addEventListener('keydown', event => {
    const links = Array.from(searchElements.results.querySelectorAll('.search-result-item'));
    if (event.key === 'ArrowDown' && links.length) {
      event.preventDefault();
      activeSearchIndex = activeSearchIndex < links.length - 1 ? activeSearchIndex + 1 : 0;
      updateActiveSearchHighlight();
      return;
    }
    if (event.key === 'ArrowUp' && links.length) {
      event.preventDefault();
      activeSearchIndex = activeSearchIndex > 0 ? activeSearchIndex - 1 : links.length - 1;
      updateActiveSearchHighlight();
      return;
    }
    if (event.key === 'Enter' && !searchElements.results.hidden && links.length) {
      event.preventDefault();
      const target = links[activeSearchIndex >= 0 ? activeSearchIndex : 0];
      const href = target?.getAttribute('href');
      if (href) {
        const parsed = parseRoute(href);
        if (parsed.view === 'key') resetDichStackOnNextNav = true;
        commitSearchAndNavigate(parsed);
      }
      return;
    }
    if (event.key === 'Escape') {
      if (searchTakeoverOpen || currentRoute.view === 'search') {
        event.preventDefault();
        exitSearch();
      } else if (searchElements.input.value) {
        event.preventDefault();
        clearUnifiedSearch({ focus: true });
      }
    }
  });

  searchElements.clear.addEventListener('click', () => {
    clearUnifiedSearch({ focus: true, keepScope: currentRoute.view === 'search' });
  });

  searchElements.cancel?.addEventListener('click', () => {
    exitSearch();
  });

  searchElements.results.addEventListener('click', event => {
    const toggleBtn = event.target.closest('[data-search-location-toggle]');
    if (toggleBtn) {
      event.preventDefault();
      event.stopPropagation();
      searchIgnoreLocationFilter = toggleBtn.dataset.searchLocationToggle === 'all';
      if (currentRoute.view === 'search') {
        const trimmed = searchElements.input.value.trim();
        const updatedRoute = buildSearchRoute(trimmed, {
          scope: activeSearchScope,
          all: searchIgnoreLocationFilter
        });
        if (updatedRoute) {
          historyTracker.replaceUrl(formatRoute(updatedRoute));
          currentRoute = updatedRoute;
        }
      }
      renderUnifiedSearch();
      return;
    }
    const changeLink = event.target.closest('.location-banner-change');
    if (changeLink) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      commitSearchAndNavigate({ view: 'location' });
      return;
    }
    const link = event.target.closest('.search-result-item');
    if (link) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      const href = link.getAttribute('href');
      if (href) {
        const parsed = parseRoute(href);
        if (parsed.view === 'key') resetDichStackOnNextNav = true;
        commitSearchAndNavigate(parsed);
      }
    }
  });

  document.addEventListener('click', event => {
    const clearTrigger = event.target.closest('[data-clear-search="true"]');
    if (clearTrigger) {
      clearUnifiedSearch();
    }
  });
}

// ---------------------------------------------------------------------------
// Dichotomous key view
// ---------------------------------------------------------------------------

function itemLabel(item, via) {
  if (!item) return '';
  const name = item.name || '';
  const viaName = via ? ` → ${via.name || ''}` : '';
  const key = item.toKey || via?.toKey;
  return `${name}${viaName}${key ? ` (see key ${key})` : ''}`;
}

async function renderDichotomousRoute(route, seq) {
  const meta = dichKeyMetaById.get(route.keyId);
  if (!dichLoader.isCompleted()) {
    dichElements.header.innerHTML = `<strong>${escapeHtml(meta?.title || `Key ${route.keyId}`)}</strong>`;
    dichElements.options.hidden = false;
    dichElements.bracketed.hidden = true;
    dichElements.options.innerHTML = '<p class="muted">Loading dichotomous key…</p>';
    dichElements.result.classList.remove('visible');
    dichElements.result.innerHTML = '';
  }

  try {
    await ensureDichotomousLoaded();
  } catch {
    if (seq !== routeRenderSeq) return;
    dichElements.options.innerHTML =
      '<p>Could not load dichotomous keys. <button type="button" class="secondary" data-offline-retry="true">Retry</button></p>';
    return;
  }
  if (seq !== routeRenderSeq) return;

  if (!globalDichKeys[route.keyId]) {
    dichNavigator = null;
    dichElements.header.innerHTML = `<strong>Key ${escapeHtml(route.keyId)} not found</strong>`;
    dichElements.options.hidden = false;
    dichElements.bracketed.hidden = true;
    dichElements.options.innerHTML =
      '<p>That key ID is not in the bundled dataset. <a href="#/">Return home</a> or try searching above.</p>';
    dichElements.result.classList.remove('visible');
    dichElements.result.innerHTML = '';
    return;
  }

  const shouldResetStack =
    resetDichStackOnNextNav ||
    Boolean(
      previousRoute &&
        previousRoute.view !== 'key' &&
        dichNavigator &&
        dichNavigator.currentKeyId !== route.keyId
    );
  resetDichStackOnNextNav = false;

  try {
    if (!dichNavigator) {
      dichNavigator = createNavigatorFromData(globalDichKeys, route.keyId);
    } else {
      dichNavigator.navigateToKey(route.keyId, { resetStack: shouldResetStack });
    }
    syncDichNavigatorLocationFilter(dichNavigator);

    if (route.mode !== 'bracketed') {
      const targetLeadId = route.leadId || dichNavigator.rootNodeId;
      const ok = dichNavigator.goToLead(targetLeadId);
      if (!ok) {
        dichNavigator.resetCurrentKey();
      }
      if (dichNavigator.currentNodeId !== dichNavigator.effectiveRootNodeId) {
        lastStepByKey.set(route.keyId, dichNavigator.currentNodeId);
      } else {
        lastStepByKey.delete(route.keyId);
      }
    } else {
      const remembered = lastStepByKey.get(route.keyId);
      if (remembered) {
        dichNavigator.goToLead(remembered);
      } else {
        dichNavigator.resetCurrentKey();
      }
    }
  } catch (error) {
    setStatus(error.message);
    return;
  }

  bindDichotomousControls();
  renderDichotomous(route.mode);
  if (route.mode !== 'bracketed' && previousRoute?.keyId !== route.keyId) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function formatDichotomousDepth(header, mode) {
  if (mode === 'bracketed') {
    return `Depth ${header.depth}`;
  }
  return `Depth ${header.depth} · Step ${header.step}`;
}

function renderDichotomousEmptyLocationNotice(bioregionName) {
  return `
    <div class="location-empty-notice">
      <p>0 taxa remaining in <strong>${escapeHtml(bioregionName)}</strong> (available elsewhere in Australia).</p>
      <button type="button" class="secondary" data-clear-location="true">Clear location</button>
    </div>
  `;
}

function renderDichotomous(mode) {
  if (!dichNavigator) return;
  dichResult = null;
  const header = dichNavigator.getHeader();
  const depthText = formatDichotomousDepth(header, mode);
  dichElements.header.innerHTML = `
    <strong>${escapeHtml(header.keyTitle)}</strong>
    <small class="dich-depth">${escapeHtml(depthText)}</small>
  `;

  dichElements.modeButtons.forEach(button => {
    const isCurrent =
      (button.dataset.dichMode === 'bracketed' && mode === 'bracketed') ||
      (button.dataset.dichMode === 'interactive' && mode !== 'bracketed');
    button.setAttribute('aria-pressed', String(isCurrent));
  });

  dichElements.options.innerHTML = '';
  dichElements.result.classList.remove('visible');
  dichElements.result.innerHTML = '';

  const bracketed = mode === 'bracketed';
  dichElements.options.hidden = bracketed;
  dichElements.bracketed.hidden = !bracketed;
  if (bracketed) {
    renderBracketed();
    return;
  }
  dichElements.bracketed.innerHTML = '';

  const options = dichNavigator.getOptions();
  if (options.length === 0) {
    const ctx = getActiveBioregionContext();
    if (ctx && dichNavigator.getUnfilteredOptionsCount() > 0) {
      dichElements.options.innerHTML = renderDichotomousEmptyLocationNotice(ctx.name);
    } else {
      dichElements.options.innerHTML = '<p>No leads available. Use back or restart.</p>';
    }
    return;
  }

  options.forEach((option, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dich-option';
    button.dataset.index = index;
    const countHtml =
      Number.isFinite(option.taxaCount) && option.taxaCount > 0
        ? `<span class="dich-option-count">${escapeHtml(formatTaxonCount(option.taxaCount))}</span>`
        : '';
    button.innerHTML = `
      <span class="dich-option-body">
        <strong>${index + 1}. ${option.lead.text}</strong>
        ${option.item ? `<span class="dich-option-item">${escapeHtml(itemLabel(option.item, option.via))}</span>` : ''}
      </span>
      ${countHtml}
    `;
    button.addEventListener('click', () => handleDichotomousChoice(index));
    annotateGlossary(button.querySelector('strong'));
    dichElements.options.appendChild(button);
  });
}

const LEAD_MARKS = ['', '′', '″', '‴'];

function renderBracketed() {
  const { couplets, numberByNode, currentNodeId, pathNodeIds } = dichNavigator.getBracketed();
  const onPath = new Set(pathNodeIds);
  const list = dichElements.bracketed;
  list.innerHTML = '';

  if (couplets.length === 0) {
    const ctx = getActiveBioregionContext();
    dichElements.bracketed.hidden = true;
    dichElements.options.hidden = false;
    dichElements.options.innerHTML = ctx
      ? renderDichotomousEmptyLocationNotice(ctx.name)
      : '<p>No leads available in this key.</p>';
    return;
  }

  couplets.forEach(couplet => {
    const li = document.createElement('li');
    li.className = 'couplet';
    li.id = `couplet-${couplet.number}`;
    li.classList.toggle('on-path', onPath.has(couplet.nodeId));
    li.classList.toggle('current', couplet.nodeId === currentNodeId && couplets.length > 1);

    couplet.leads.forEach((lead, index) => {
      const row = document.createElement('div');
      row.className = 'lead';

      const label = document.createElement('span');
      label.className = 'lead-number';
      label.textContent = `${couplet.number}${LEAD_MARKS[index] ?? String.fromCharCode(97 + index)}`;
      if (index === 0 && couplet.parentNumber) {
        const from = document.createElement('button');
        from.type = 'button';
        from.className = 'link from';
        from.dataset.goto = couplet.parentNumber;
        from.setAttribute('aria-label', `Back to couplet ${couplet.parentNumber}`);
        from.textContent = `(${couplet.parentNumber})`;
        label.append(' ', from);
      }

      const text = document.createElement('span');
      text.className = 'lead-text';
      text.innerHTML = lead.text;
      annotateGlossary(text);

      const dest = document.createElement('span');
      dest.className = 'lead-dest';
      if (lead.goto) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'link';
        button.dataset.goto = lead.goto;
        button.textContent = `→ ${lead.goto}`;
        dest.append(button);
      } else if (lead.item) {
        const keyTarget = lead.item.toKey || lead.via?.toKey;
        const labelText = lead.via
          ? `${lead.item.name} → ${lead.via.name}`
          : lead.item.name || '';

        if (keyTarget) {
          const link = document.createElement('a');
          link.className = 'taxon link';
          link.href = formatRoute({ view: 'key', keyId: String(keyTarget), mode: 'bracketed' });
          link.title = `Open key ${keyTarget}`;
          link.textContent = `${labelText} ›`;
          dest.append(link);
        } else {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'taxon link scientific_name';
          button.title = `Show ${labelText}`;
          button.textContent = labelText;
          button.addEventListener('click', () => {
            setCurrentCouplet(couplet.number);
            showResult(lead.item, lead.via, { fromCouplet: couplet.number });
          });
          dest.append(button);
        }
      }

      row.append(label, text, dest);
      li.append(row);
    });
    list.append(li);
  });

  const current = numberByNode.get(currentNodeId);
  if (current > 1) {
    scrollToCouplet(current, { flash: false, smooth: false, markCurrent: true });
  } else {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function setCurrentCouplet(number) {
  const target = document.getElementById(`couplet-${number}`);
  if (!target) return null;
  for (const el of dichElements.bracketed.querySelectorAll('.couplet.current')) {
    if (el !== target) el.classList.remove('current');
  }
  target.classList.add('current');
  return target;
}

function scrollToCouplet(number, { flash = true, smooth = true, markCurrent = true } = {}) {
  const target = markCurrent ? setCurrentCouplet(number) : document.getElementById(`couplet-${number}`);
  if (!target) return;
  target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  if (flash) {
    target.classList.remove('flash');
    void target.offsetWidth;
    target.classList.add('flash');
  }
}

function showResult(item, via = null, { fromCouplet = null } = {}) {
  dichResult = { item, via };
  dichElements.result.classList.add('visible');
  const nextKey = item.toKey || via?.toKey;
  const baseTaxonId = via?.taxonId || item.taxonId;
  const baseEntry = baseTaxonId ? taxonIndex.get(baseTaxonId) : null;
  const keylessGenusSpecies =
    !via && !nextKey && baseEntry?.rank === 'GENUS' ? findGenusSpecies(taxonIndex, baseEntry) : [];
  const soleGenusSpecies = keylessGenusSpecies.length === 1 ? keylessGenusSpecies[0] : null;
  const taxonId = soleGenusSpecies ? soleGenusSpecies.id : baseTaxonId;
  const lines = [];

  if (nextKey) {
    const href = formatRoute({ view: 'key', keyId: String(nextKey) });
    lines.push(
      `<h3><a class="link" href="${escapeHtml(href)}">${escapeHtml(item.name || 'Result')}</a></h3>`
    );
  } else if (taxonId) {
    const href = formatRoute({ view: 'taxon', taxonId });
    lines.push(
      `<h3><a class="link scientific_name" href="${escapeHtml(href)}">${escapeHtml(item.name || 'Result')}</a></h3>`
    );
  } else {
    lines.push(`<h3>${escapeHtml(item.name || 'Result')}</h3>`);
  }

  if (via) {
    lines.push(`<p>Represented here by <strong>${escapeHtml(via.name || '')}</strong>.</p>`);
  } else if (soleGenusSpecies) {
    const soleHref = formatRoute({ view: 'taxon', taxonId: soleGenusSpecies.id });
    lines.push(
      `<p>Represented in Australia by <a class="link scientific_name" href="${escapeHtml(soleHref)}"><strong>${escapeHtml(soleGenusSpecies.name)}</strong></a>.</p>`
    );
  }
  lines.push('<div class="taxon-description"></div>');

  if (keylessGenusSpecies.length > 1) {
    const genusSpeciesHtml = buildGenusSpeciesHtml(baseEntry);
    if (genusSpeciesHtml) lines.push(genusSpeciesHtml);
  }

  if (nextKey) {
    const href = formatRoute({ view: 'key', keyId: String(nextKey) });
    lines.push(
      `<p><a class="btn-link btn-secondary" href="${escapeHtml(href)}">Continue in key ${escapeHtml(nextKey)} →</a></p>`
    );
  }
  if (taxonId) {
    const href = formatRoute({ view: 'taxon', taxonId });
    lines.push(`<p><a href="${escapeHtml(href)}">Open full taxon profile →</a></p>`);
  }
  const itemUrl = item.taxonId ? taxonUrlFromId(item.taxonId, descriptions[item.taxonId]) : item.url;
  const viaUrl = via?.taxonId
    ? taxonUrlFromId(via.taxonId, descriptions[via.taxonId])
    : via?.url || (soleGenusSpecies ? taxonUrlFromId(soleGenusSpecies.id, descriptions[soleGenusSpecies.id]) : null);
  const viaLabel = via?.name || soleGenusSpecies?.name || '';
  if (itemUrl) {
    lines.push(`<p><a href="${escapeHtml(itemUrl)}" target="_blank" rel="noopener">Open APC / NSL entry</a></p>`);
  }
  if (viaUrl) {
    lines.push(
      `<p><a href="${escapeHtml(viaUrl)}" target="_blank" rel="noopener">Open APC / NSL entry for ${escapeHtml(viaLabel)}</a></p>`
    );
  }
  if (fromCouplet != null) {
    lines.push(
      `<p class="result-back-couplet"><button type="button" class="secondary" data-back-to-couplet="${escapeHtml(fromCouplet)}">↑ Back to couplet ${escapeHtml(fromCouplet)}</button></p>`
    );
  }

  dichElements.result.innerHTML = lines.join('');
  fillDescription(dichElements.result.querySelector('.taxon-description'), taxonId);
  dichElements.result.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function handleDichotomousChoice(index) {
  if (!dichNavigator) return;
  const options = dichNavigator.getOptions();
  const chosen = options[index];
  if (!chosen) return;

  const { lead, item, via } = chosen;
  const linkedKeyId = item?.toKey || via?.toKey;
  if (linkedKeyId && globalDichKeys[String(linkedKeyId)]) {
    navigateTo({ view: 'key', keyId: String(linkedKeyId), mode: 'interactive', leadId: null });
    return;
  }
  if (item) {
    showResult(item, via);
    return;
  }

  const leadId = String(dichNavigator.resolveNextLeadId(lead.id));
  navigateTo({ view: 'key', keyId: dichNavigator.currentKeyId, mode: 'interactive', leadId });
}

function bindDichotomousControls() {
  if (dichControlsBound) return;
  dichControlsBound = true;

  dichElements.back.addEventListener('click', () => {
    if (!dichNavigator || currentRoute.view !== 'key') return;
    if (currentRoute.mode === 'bracketed') {
      if (hasInAppHistory) {
        window.history.back();
      } else {
        navigateTo({ view: 'home' });
      }
      return;
    }

    const parentLeadId = dichNavigator.getParentLeadId();
    if (parentLeadId) {
      const isRoot =
        parentLeadId === dichNavigator.rootNodeId ||
        parentLeadId === dichNavigator.effectiveRootNodeId;
      const targetRoute = {
        view: 'key',
        keyId: currentRoute.keyId,
        mode: 'interactive',
        leadId: isRoot ? null : String(parentLeadId)
      };
      if (previousRoute && routesEqual(previousRoute, targetRoute)) {
        window.history.back();
      } else {
        navigateTo(targetRoute);
      }
      return;
    }

    if (hasInAppHistory) {
      window.history.back();
    } else {
      setStatus('Already at the start of this key.');
    }
  });

  dichElements.modeButtons.forEach(button => {
    button.addEventListener('click', () => {
      if (currentRoute.view !== 'key') return;
      const targetMode = button.dataset.dichMode === 'bracketed' ? 'bracketed' : 'interactive';
      if (targetMode === currentRoute.mode) return;
      const leadId =
        targetMode === 'interactive' ? lastStepByKey.get(currentRoute.keyId) || null : null;
      navigateTo(
        { view: 'key', keyId: currentRoute.keyId, mode: targetMode, leadId },
        { replace: true }
      );
    });
  });

  dichElements.bracketed.addEventListener('click', event => {
    const target = event.target.closest('button[data-goto]');
    if (target) {
      scrollToCouplet(target.dataset.goto, { flash: true, smooth: true, markCurrent: true });
    }
  });

  dichElements.result.addEventListener('click', event => {
    const backBtn = event.target.closest('button[data-back-to-couplet]');
    if (backBtn) {
      scrollToCouplet(backBtn.dataset.backToCouplet, { flash: true, smooth: true, markCurrent: true });
    }
  });

  dichElements.restart.addEventListener('click', () => {
    if (currentRoute.view !== 'key') return;
    lastStepByKey.delete(currentRoute.keyId);
    dichResult = null;
    if (currentRoute.leadId) {
      navigateTo({ view: 'key', keyId: currentRoute.keyId, mode: currentRoute.mode, leadId: null });
    } else if (dichNavigator) {
      dichNavigator.resetCurrentKey();
      renderDichotomous(currentRoute.mode);
    }
  });
}

// ---------------------------------------------------------------------------
// Species & taxon cards
// ---------------------------------------------------------------------------

async function attachBioregionMap(container, taxonBioregions, token) {
  if (!container) return;
  const distEl = container.querySelector('.distribution-habitat');
  const hasProseRegions = Boolean(distEl?.querySelector('.region'));
  if (!taxonBioregions && !hasProseRegions) return;

  const data = await ensureBioregionsLoaded(() => dataStore.readResponse('bioregions'));
  if (!data || !container.isConnected || container.dataset.renderToken !== token) return;
  if (container.querySelector('.bioregion-map-card')) return;

  const mapCard = createBioregionMap(data, taxonBioregions, { proseContainer: distEl });
  if (!mapCard) return;

  if (distEl) {
    distEl.classList.add('has-bioregion-map');
    distEl.replaceChildren(mapCard);
  } else {
    const noDescNote = container.querySelector(':scope > p.no-description-note');
    if (noDescNote) {
      noDescNote.remove();
    } else if (
      container.children.length === 1 &&
      container.firstElementChild?.classList.contains('muted')
    ) {
      container.innerHTML = '';
    }

    const section = document.createElement('div');
    section.className = 'distribution-habitat has-bioregion-map';
    section.append(mapCard);

    const anchorEl = container.querySelector('.notes, .species-notes, .classification, .infraspecific-taxa');
    if (anchorEl) anchorEl.before(section);
    else container.append(section);
  }
}

const ESTABLISHMENT_NOTE_RANKS = new Set(['SPECIES', 'SUBSPECIES', 'VARIETY', 'FORM', 'CULTIVAR']);

function attachEstablishmentNote(container, est, rank) {
  if (!container) return;
  if (rank && !ESTABLISHMENT_NOTE_RANKS.has(rank)) return;
  const text = formatEstablishmentNote(est);
  if (!text) return;

  const p = document.createElement('p');
  p.className = 'establishment-note';
  p.textContent = text;

  const existingNotes = container.querySelector('.notes');
  if (existingNotes) {
    existingNotes.prepend(p);
    return;
  }

  const section = document.createElement('div');
  section.className = 'notes';
  section.append(p);

  const anchorEl = container.querySelector('.species-notes, .classification, .infraspecific-taxa');
  if (anchorEl) anchorEl.before(section);
  else container.append(section);
}

function createClassificationSection(items, currentTaxonId) {
  if (!Array.isArray(items) || !items.length) return null;
  const section = document.createElement('div');
  section.className = 'classification';
  const list = document.createElement('dl');
  list.className = 'classification-list';
  list.innerHTML = items
    .map(item => {
      const valueHtml =
        item.id && item.id !== currentTaxonId && taxonIndex.has(item.id)
          ? `<a class="link" href="${escapeHtml(formatRoute({ view: 'taxon', taxonId: item.id }))}">${escapeHtml(item.name)}</a>`
          : escapeHtml(item.name);
      return `<dt>${escapeHtml(item.label)}</dt><dd>${valueHtml}</dd>`;
    })
    .join('');
  section.append(list);
  return section;
}

function createStateDistributionSection(dist) {
  const entries = formatStateDistribution(dist);
  if (!entries.length) return null;
  const section = document.createElement('div');
  section.className = 'state-distribution';
  const heading = document.createElement('h4');
  heading.textContent = 'State & territory status (APC)';
  const list = document.createElement('ul');
  list.className = 'state-dist-list';
  list.innerHTML = entries
    .map(item => {
      const statusClass =
        item.status === 'native'
          ? 'state-dist-chip--native'
          : item.status === 'naturalised'
            ? 'state-dist-chip--naturalised'
            : 'state-dist-chip--other';
      return `<li class="state-dist-chip ${statusClass}" title="${escapeHtml(`${item.name}: ${item.label}`)}"><span class="state-dist-code">${escapeHtml(item.code)}</span> <span class="state-dist-status">${escapeHtml(item.label)}</span></li>`;
    })
    .join('');
  section.append(heading, list);
  return section;
}

async function fillDescription(container, taxonId, { showClassification = false } = {}) {
  if (!container || !taxonId) return;
  const token = String(++descriptionRenderSeq);
  container.dataset.renderToken = token;

  const [, proseHtml] = await Promise.all([
    ensureDescriptionsLoaded(),
    loadTaxonProse(taxonId)
  ]);
  if (!container.isConnected || container.dataset.renderToken !== token) return;

  const entry = taxonIndex.get(taxonId);
  const taxon = descriptions[taxonId];
  const html = proseHtml || taxon?.html || null;
  const classificationItems = showClassification
    ? resolveTaxonClassification(taxon, classifications)
    : [];
  const children = findInfraspecificTaxa(taxonIndex, taxonId);

  const vernaculars = Array.isArray(entry?.vernaculars) && entry.vernaculars.length
    ? entry.vernaculars
    : (entry?.vernacular ? [entry.vernacular] : []);

  const parts = [];
  if (taxon?.auth) {
    parts.push(`<p class="taxon-authorship">${escapeHtml(taxon.auth)}</p>`);
  }
  if (vernaculars.length) {
    parts.push(`<p class="vernacular">${escapeHtml(vernaculars.join(' · '))}</p>`);
  }
  if (html) {
    parts.push(html);
  }
  container.innerHTML = parts.join('');

  if (html) {
    for (const link of container.querySelectorAll('a[data-taxon]')) {
      if (!taxonIndex.has(link.dataset.taxon)) {
        link.removeAttribute('data-taxon');
      } else {
        link.setAttribute('href', formatRoute({ view: 'taxon', taxonId: link.dataset.taxon }));
      }
    }
    annotateGlossary(container);
  }

  attachEstablishmentNote(container, taxon?.dist || taxon?.est || null, entry?.rank);

  const stateDistEl = createStateDistributionSection(taxon?.dist);
  if (stateDistEl) container.append(stateDistEl);

  const classificationEl = createClassificationSection(classificationItems, taxonId);
  if (classificationEl) container.append(classificationEl);

  if (children.length) {
    const section = document.createElement('div');
    section.className = 'infraspecific-taxa';
    const heading = document.createElement('h4');
    heading.textContent = `Infraspecific taxa (${children.length})`;
    const list = document.createElement('ul');
    list.className = 'key-links';
    list.innerHTML = children
      .map(child => {
        const href = formatRoute({ view: 'taxon', taxonId: child.id });
        return `<li><a class="link scientific_name" href="${escapeHtml(href)}">${escapeHtml(child.name)}</a></li>`;
      })
      .join('');
    section.append(heading, list);
    container.appendChild(section);
  }

  attachBioregionMap(container, taxon?.bioregions || null, token);
}

function getKeyTitle(keyId) {
  const id = String(keyId);
  return dichKeyMetaById.get(id)?.title || globalDichKeys[id]?.title || `Key ${id}`;
}

function formatAppearsInKeyLabel(keyId) {
  const meta = dichKeyMetaById.get(String(keyId));
  const title = meta?.title || globalDichKeys[String(keyId)]?.title || `Key ${keyId}`;
  const base = /^key\b/i.test(title) ? title : `Key to ${title}`;
  return meta?.jur ? `${base} (${meta.jur})` : base;
}

function buildGenusSpeciesHtml(entry) {
  if (!entry || entry.rank !== 'GENUS') return '';
  const allSpecies = findGenusSpecies(taxonIndex, entry);
  if (!allSpecies.length) return '';

  const ctx = getActiveBioregionContext();
  const visibleSpecies = ctx
    ? findGenusSpecies(taxonIndex, entry, { bioregionCodes: ctx.codes })
    : allSpecies;

  const heading = ctx
    ? `Species in ${escapeHtml(ctx.name)} (${visibleSpecies.length})`
    : `Species in Australia (${visibleSpecies.length})`;

  if (!visibleSpecies.length && ctx) {
    return `
      <div class="genus-species-section">
        <h4>${heading}</h4>
        <div class="location-empty-notice">
          <p>No species recorded in <strong>${escapeHtml(ctx.name)}</strong> (${allSpecies.length} elsewhere in Australia).</p>
          <button type="button" class="secondary" data-clear-location="true">Clear location</button>
        </div>
      </div>
    `;
  }

  const itemsHtml = visibleSpecies
    .map(sp => {
      const href = formatRoute({ view: 'taxon', taxonId: sp.id });
      const vern = sp.vernacular
        ? ` <span class="genus-species-vernacular">${escapeHtml(sp.vernacular)}</span>`
        : '';
      return `<li><a class="link scientific_name" href="${escapeHtml(href)}">${escapeHtml(sp.name)}</a>${vern}</li>`;
    })
    .join('');

  return `
    <div class="genus-species-section">
      <h4>${heading}</h4>
      <ul class="key-links genus-species-list">${itemsHtml}</ul>
    </div>
  `;
}

function refreshActiveGenusSpecies() {
  if (currentRoute.view !== 'taxon' || !currentSpeciesId) return;
  const entry = taxonIndex.get(currentSpeciesId);
  if (!entry || entry.rank !== 'GENUS') return;
  const existing = speciesElements.detail.querySelector('.genus-species-section');
  const nextHtml = buildGenusSpeciesHtml(entry);
  if (existing) {
    if (nextHtml) {
      existing.outerHTML = nextHtml;
    } else {
      existing.remove();
    }
  } else if (nextHtml) {
    speciesElements.detail.insertAdjacentHTML('beforeend', nextHtml);
  }
}

async function renderTaxonRoute(route, seq) {
  const taxonId = route.taxonId;

  if (!taxonIndex.size && !appBooted) {
    speciesElements.detail.innerHTML = '<p class="muted">Loading taxon profile…</p>';
    await bootData().catch(() => {});
    if (seq !== routeRenderSeq) return;
  }

  const entry = taxonIndex.get(taxonId);
  if (!entry) {
    currentSpeciesId = null;
    if (speciesElements.rankBadge) speciesElements.rankBadge.textContent = 'Taxon';
    speciesElements.detail.innerHTML = `
      <h3>Taxon not found</h3>
      <p class="muted">No bundled taxon matches <code>${escapeHtml(taxonId)}</code>.</p>
      <p><a href="#/">Return home</a> or search above.</p>
    `;
    return;
  }

  currentSpeciesId = taxonId;
  if (speciesElements.rankBadge) {
    speciesElements.rankBadge.textContent = formatRankBadge(entry.rank);
  }
  const detail = speciesElements.detail;

  const activeJur = getActiveJurisdiction();
  const preferredKeyId =
    (entry.keysByJur && activeJur && entry.keysByJur[activeJur]) ||
    entry.toKey;

  const keyLinks = (entry.keys || [])
    .map(keyId => {
      const href = formatRoute({ view: 'key', keyId: String(keyId) });
      return `<li><a class="link" href="${escapeHtml(href)}">${escapeHtml(formatAppearsInKeyLabel(keyId))}</a></li>`;
    })
    .join('');

  const ownKey = preferredKeyId
    ? `<p><a class="btn-link btn-secondary" href="${escapeHtml(formatRoute({ view: 'key', keyId: String(preferredKeyId) }))}">Open key to ${escapeHtml(getKeyTitle(preferredKeyId))} →</a></p>`
    : '';
  const appearsInHeading = (entry.keys || []).length === 1 ? 'Appears in key' : 'Appears in keys';
  const appearsIn = keyLinks
    ? `<h4>${appearsInHeading}</h4><ul class="key-links">${keyLinks}</ul>`
    : '';
  const genusSpecies = buildGenusSpeciesHtml(entry);
  const apcUrl = taxonUrlFromId(taxonId, descriptions[taxonId]);

  detail.innerHTML = `
    <h3 class="scientific_name">${escapeHtml(entry.name)}</h3>
    <div class="taxon-description">
      ${entry.vernacular ? `<p class="vernacular">${escapeHtml(entry.vernacular)}</p>` : ''}
      <p class="muted">Loading taxon details…</p>
    </div>
    ${ownKey}
    ${appearsIn}
    ${apcUrl ? `<p><a href="${escapeHtml(apcUrl)}" target="_blank" rel="noopener">Open APC / NSL entry</a></p>` : ''}
    ${genusSpecies}
  `;
  fillDescription(detail.querySelector('.taxon-description'), taxonId, { showClassification: true });
  window.scrollTo({ top: 0, behavior: 'auto' });
}

// ---------------------------------------------------------------------------
// Glossary popover
// ---------------------------------------------------------------------------

function annotateGlossary(root) {
  glossary?.annotate(root);
}

const RELATIONSHIP_LABELS = {
  'isOpposedTo': 'Opposite',
  'isRelatedTo(cf.)': 'Compare',
  'hasExactSynonym': 'Synonym',
  'hasPartiallyOverlappingSynonym': 'Similar',
  'hasApproximatelyEqualSynonym': 'Similar',
  'hasVariation': 'Variant',
  'isVariationOf': 'Variant of',
  'hasPlural': 'Plural',
  'isPluralOf': 'Singular',
  'hasAbbreviation': 'Abbreviation',
  'isAbbreviationOf': 'Abbreviation of',
  'hasAdjective': 'Adjective',
  'isAdjectiveOf': 'Noun'
};

function linkifyGlossaryDefinition(container, { mode = 'route' } = {}) {
  if (!container || !glossary) return;
  container.querySelectorAll('a.glossary-link').forEach(link => {
    const text = link.textContent.trim();
    const target = glossary.lookup(text);
    if (!target) {
      link.replaceWith(document.createTextNode(text));
      return;
    }
    if (mode === 'popover') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.dataset.gloss = target.name;
      btn.textContent = text;
      link.replaceWith(btn);
    } else {
      link.className = 'link';
      link.href = formatRoute({ view: 'glossary', term: target.name });
    }
  });
}

async function renderGlossaryRoute(route, seq) {
  if (!glossaryElements.detail) return;
  const requested = route.term || '';

  if (!glossary && !appBooted) {
    glossaryElements.detail.innerHTML = '<p class="muted">Loading glossary…</p>';
    await bootData().catch(() => {});
    if (seq !== routeRenderSeq) return;
  }

  const term = glossary?.lookup(requested);
  if (!term) {
    glossaryElements.detail.innerHTML = `
      <h2>Glossary term not found</h2>
      <p class="muted">No glossary entry matches <code>${escapeHtml(requested)}</code>.</p>
      <p><a href="#/">Return home</a> or search above.</p>
    `;
    return;
  }

  const relatedItems = (term.related || [])
    .filter(([, name]) => name !== term.definedBy)
    .map(([type, name]) => {
      const label = RELATIONSHIP_LABELS[type] || 'See';
      const target = glossary.lookup(name);
      const link = target
        ? `<a class="link" href="${escapeHtml(formatRoute({ view: 'glossary', term: target.name }))}">${escapeHtml(name)}</a>`
        : escapeHtml(name);
      return `<li><span>${label}:</span> ${link}</li>`;
    })
    .join('');

  const variantNote = term.definedBy
    ? `<p class="muted">Variant of <a class="link" href="${escapeHtml(formatRoute({ view: 'glossary', term: term.definedBy }))}"><strong>${escapeHtml(term.definedBy)}</strong></a></p>`
    : '';

  glossaryElements.detail.innerHTML = `
    <h2>${escapeHtml(term.name)}</h2>
    ${variantNote}
    <div class="gloss-definition">${term.definition || '<p class="muted">No definition available.</p>'}</div>
    ${relatedItems ? `<h3>Related terms</h3><ul class="gloss-related">${relatedItems}</ul>` : ''}
  `;
  linkifyGlossaryDefinition(glossaryElements.detail.querySelector('.gloss-definition'), {
    mode: 'route'
  });
  window.scrollTo({ top: 0, behavior: 'auto' });
}

let activeGlossaryTrigger = null;

function setActiveGlossaryTrigger(triggerEl) {
  if (activeGlossaryTrigger && activeGlossaryTrigger !== triggerEl) {
    activeGlossaryTrigger.classList.remove('is-active');
  }
  activeGlossaryTrigger = triggerEl && !glossaryPopover.contains(triggerEl) ? triggerEl : null;
  if (activeGlossaryTrigger) {
    activeGlossaryTrigger.classList.add('is-active');
  }
}

function showGlossaryTerm(word, triggerEl = null) {
  const term = glossary?.lookup(word);
  if (!term) return;
  const related = term.related
    .filter(([, name]) => name !== term.definedBy)
    .map(([type, name]) => {
      const label = RELATIONSHIP_LABELS[type] || 'See';
      const link = glossary.lookup(name)
        ? `<button type="button" class="link" data-gloss="${escapeHtml(name)}">${escapeHtml(name)}</button>`
        : escapeHtml(name);
      return `<li><span>${label}:</span> ${link}</li>`;
    })
    .join('');
  glossaryPopover.innerHTML = `
    <button type="button" class="gloss-close" aria-label="Close">×</button>
    <h3>${escapeHtml(term.name)}</h3>
    ${term.definedBy ? `<p class="muted">Variant of <strong>${escapeHtml(term.definedBy)}</strong></p>` : ''}
    <div class="gloss-definition">${term.definition || '<p class="muted">No definition.</p>'}</div>
    ${related ? `<ul class="gloss-related">${related}</ul>` : ''}
  `;
  linkifyGlossaryDefinition(glossaryPopover.querySelector('.gloss-definition'), {
    mode: 'popover'
  });
  setActiveGlossaryTrigger(triggerEl);
  glossaryPopover.scrollTop = 0;
  glossaryPopover.hidden = false;
}

function hideGlossaryTerm() {
  setActiveGlossaryTrigger(null);
  glossaryPopover.hidden = true;
}

// Capture phase so tapping a term inside a lead button shows the definition
// instead of choosing the lead.
function initGlossary() {
  document.addEventListener(
    'click',
    event => {
      const target = event.target instanceof Element ? event.target : event.target?.parentElement;
      const term = target?.closest('[data-gloss]');
      if (term) {
        event.preventDefault();
        event.stopPropagation();
        showGlossaryTerm(term.dataset.gloss, term);
        return;
      }
      if (!glossaryPopover.hidden && (!target || !glossaryPopover.contains(target) || target.closest('.gloss-close'))) {
        hideGlossaryTerm();
      }
    },
    true
  );
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      hideGlossaryTerm();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const target = event.target instanceof Element ? event.target : event.target?.parentElement;
      const term = target?.closest('.gloss[data-gloss]');
      if (term) {
        event.preventDefault();
        showGlossaryTerm(term.dataset.gloss, term);
      }
    }
  });
}

function initSpeciesLinks() {
  document.addEventListener('click', event => {
    const taxonLink = event.target.closest('[data-taxon]');
    if (!taxonLink) return;
    const id = taxonLink.dataset.taxon;
    if (id && taxonIndex.has(id)) {
      event.preventDefault();
      navigateTo({ view: 'taxon', taxonId: id });
    } else if (taxonLink.dataset.fallbackUrl) {
      event.preventDefault();
      window.open(taxonLink.dataset.fallbackUrl, '_blank', 'noopener,noreferrer');
    }
  });
}

// ---------------------------------------------------------------------------
// Manual update check & offline controls
// ---------------------------------------------------------------------------

async function checkForUpdates() {
  if (activeUpdateCheckPromise) return activeUpdateCheckPromise;

  const run = (async () => {
    if (navigator.onLine === false) {
      updateCheckState = {
        phase: 'done',
        message: 'You’re offline — connect to the internet to check for updates.'
      };
      renderOfflineCoreStatus();
      return;
    }

    updateCheckState = { phase: 'checking', message: null };
    renderOfflineCoreStatus();

    const swResult = await offlineManager.checkForUpdate();

    if (swResult.status === 'updated') {
      updateCheckState = {
        phase: 'done',
        message: 'Update downloaded — reloading…'
      };
      renderOfflineCoreStatus();
      return;
    }

    if (swResult.status === 'offline') {
      updateCheckState = {
        phase: 'done',
        message: 'You’re offline — connect to the internet to check for updates.'
      };
      renderOfflineCoreStatus();
      return;
    }

    if (swResult.status === 'unsupported') {
      updateCheckState = { phase: 'idle', message: null };
      renderOfflineCoreStatus();
      return;
    }

    if (swResult.status === 'error') {
      updateCheckState = {
        phase: 'done',
        message: 'Could not check for app updates — check your connection and try again.'
      };
      renderOfflineCoreStatus();
      return;
    }

    updateCheckState = {
      phase: 'done',
      message: 'App & keys are up to date.'
    };
    renderOfflineCoreStatus();
  })();

  activeUpdateCheckPromise = run;
  try {
    return await run;
  } finally {
    if (activeUpdateCheckPromise === run) {
      activeUpdateCheckPromise = null;
    }
  }
}

function initOfflineControls() {
  document.addEventListener('click', event => {
    if (event.target.closest('[data-offline-retry]')) {
      offlineManager.retryNow();
      retryMissingViewData({ retryIfInFlight: true });
      return;
    }
    if (event.target.closest('[data-check-updates]')) {
      checkForUpdates();
    }
  });
}

// ---------------------------------------------------------------------------
// Set my location view & header indicator
// ---------------------------------------------------------------------------

let locationBioregionData = null;
let locationControlsBound = false;
let locationGpsBusy = false;
let pendingLocationRadiusKm = normalizeRadiusKm(locationTracker.getLocation()?.radiusKm || 0);

function getActiveBioregionContext() {
  const loc = locationTracker.getLocation();
  const codes = getLocationBioregionCodes(loc);
  if (!codes.length || !Array.isArray(taxonIndex?.bioregionCodes)) return null;
  const indexByCode = new Map(taxonIndex.bioregionCodes.map((c, idx) => [c, idx]));
  const validCodes = codes.filter(c => indexByCode.has(c));
  const bitset = bitsetFromCodes(validCodes, indexByCode);
  if (isBitsetEmpty(bitset)) return null;
  return {
    code: loc.bioregionCode,
    codes: validCodes,
    names: getLocationBioregionNames(loc),
    name: formatLocationAreaLabel(loc),
    radiusKm: normalizeRadiusKm(loc.radiusKm),
    bitset,
    filterKey: validCodes.slice().sort().join(',')
  };
}

function isTaxonAllowedInBioregion(taxonId, ctx) {
  if (!ctx || !taxonId) return true;
  const entry = taxonIndex.get(taxonId);
  if (!entry || isBitsetEmpty(entry.br)) return true;
  return bitsetIntersects(entry.br, ctx.bitset);
}

function syncDichNavigatorLocationFilter(nav) {
  if (!nav) return;
  const ctx = getActiveBioregionContext();
  if (!ctx) {
    nav.setTaxonFilter(null, null);
    return;
  }
  nav.setTaxonFilter(taxonId => isTaxonAllowedInBioregion(taxonId, ctx), ctx.filterKey);
}

function setLocationFeedback(message, { isError = false } = {}) {
  const el = locationElements.feedback;
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.hidden = true;
    el.classList.remove('is-error');
    return;
  }
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('is-error', isError);
}

function updateLocationBanner(loc, activeView = currentRoute.view) {
  const banner = locationElements.banner;
  const nameEl = locationElements.bannerName;
  if (!banner || !nameEl) return;
  const visible = Boolean(loc && activeView !== 'location');
  if (visible) {
    nameEl.textContent = formatLocationAreaLabel(loc);
    banner.hidden = false;
  } else {
    banner.hidden = true;
    nameEl.textContent = '';
  }
}

function updateLocationHeader(loc) {
  const link = locationElements.headerLink;
  const label = locationElements.headerLabel;
  if (!link || !label) return;
  if (loc) {
    const shortLabel = formatLocationShortLabel(loc);
    const fullLabel = formatLocationAreaLabel(loc);
    label.textContent = shortLabel;
    link.classList.add('is-set');
    const sourceLabel = loc.source === 'gps' ? 'device GPS' : 'map selection';
    link.title = `Your location: ${fullLabel} (via ${sourceLabel}) — click to change`;
    link.setAttribute('aria-label', `Location: ${fullLabel}. Change location`);
  } else {
    label.textContent = 'Set location';
    link.classList.remove('is-set');
    link.title = 'Set your location in Australia';
    link.setAttribute('aria-label', 'Set my location');
  }
}

function renderLocationRadiusControl(radiusKm) {
  const km = normalizeRadiusKm(radiusKm);
  if (locationElements.radiusSlider) {
    locationElements.radiusSlider.value = String(km);
  }
}

function renderLocationStatus(loc) {
  const codes = getLocationBioregionCodes(loc);
  const names = getLocationBioregionNames(loc);
  const radiusKm = loc ? normalizeRadiusKm(loc.radiusKm) : pendingLocationRadiusKm;

  if (locationElements.summary) {
    if (loc) {
      if (codes.length > 1) {
        locationElements.summary.innerHTML =
          `Location set to <strong>${escapeHtml(loc.bioregionName)}</strong> <span class="location-code">(+${codes.length - 1} ${codes.length - 1 === 1 ? 'bioregion' : 'bioregions'})</span>`;
      } else {
        locationElements.summary.innerHTML =
          `Location set to <strong>${escapeHtml(loc.bioregionName)}</strong> <span class="location-code">(${escapeHtml(loc.bioregionCode)})</span>`;
      }
    } else {
      locationElements.summary.textContent = 'No location set.';
    }
  }

  if (locationElements.coveredRegions) {
    if (loc && names.length > 1) {
      locationElements.coveredRegions.textContent = `Bioregions: ${names.join(', ')}`;
      locationElements.coveredRegions.hidden = false;
    } else {
      locationElements.coveredRegions.textContent = '';
      locationElements.coveredRegions.hidden = true;
    }
  }

  renderLocationRadiusControl(radiusKm);

  if (locationElements.clearBtn) {
    locationElements.clearBtn.hidden = !loc;
  }

  if (locationElements.gpsBtn) {
    if (!locationTracker.isSupported()) {
      locationElements.gpsBtn.disabled = true;
      locationElements.gpsBtn.textContent = 'GPS unavailable in this browser';
    } else if (locationGpsBusy) {
      locationElements.gpsBtn.disabled = true;
      locationElements.gpsBtn.textContent = 'Locating…';
    } else {
      locationElements.gpsBtn.disabled = false;
      locationElements.gpsBtn.textContent =
        loc?.source === 'gps' ? 'Update via device GPS' : 'Use my device GPS';
    }
  }

  syncLocationRegionMultiselect(loc);
}

function setLocationRegionDropdownOpen(open, { focusTrigger = false } = {}) {
  const trigger = locationElements.regionTrigger;
  const panel = locationElements.regionPanel;
  if (!trigger || !panel) return;
  const nextOpen = Boolean(open) && !trigger.disabled;
  panel.hidden = !nextOpen;
  trigger.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  if (nextOpen) {
    if (locationElements.regionFilter) {
      locationElements.regionFilter.value = '';
      filterLocationRegionOptions('');
    }
    syncLocationRegionMultiselect(locationTracker.getLocation());
    panel.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  } else if (focusTrigger) {
    trigger.focus();
  }
}

function filterLocationRegionOptions(query) {
  const list = locationElements.regionList;
  if (!list) return;
  const needle = String(query || '').trim().toLowerCase();
  let visibleCount = 0;
  for (const option of list.querySelectorAll('.region-multiselect-option')) {
    const matches = !needle || (option.dataset.search || '').includes(needle);
    option.hidden = !matches;
    if (matches) visibleCount += 1;
  }
  if (locationElements.regionEmpty) {
    locationElements.regionEmpty.hidden = visibleCount > 0;
  }
}

function syncLocationRegionMultiselect(loc) {
  const trigger = locationElements.regionTrigger;
  const triggerText = locationElements.regionTriggerText;
  const list = locationElements.regionList;
  if (!trigger || !triggerText) return;

  const codes = getLocationBioregionCodes(loc);
  const names = getLocationBioregionNames(loc);
  const selectedSet = new Set(codes);

  if (trigger.disabled) {
    triggerText.textContent = 'Loading bioregions…';
    triggerText.classList.add('is-placeholder');
  } else if (!codes.length) {
    triggerText.textContent = 'Choose bioregions…';
    triggerText.classList.add('is-placeholder');
  } else if (codes.length === 1) {
    triggerText.textContent = `${names[0] || codes[0]} (${codes[0]})`;
    triggerText.classList.remove('is-placeholder');
  } else {
    triggerText.textContent = `${names[0] || codes[0]} + ${codes.length - 1} more`;
    triggerText.classList.remove('is-placeholder');
  }

  if (locationElements.regionClearBtn) {
    locationElements.regionClearBtn.hidden = codes.length === 0;
    locationElements.regionClearBtn.textContent = codes.length > 0 ? `Clear (${codes.length})` : 'Clear';
  }

  if (list) {
    for (const option of list.querySelectorAll('.region-multiselect-option')) {
      const code = option.dataset.code || '';
      const isSelected = selectedSet.has(code);
      option.classList.toggle('is-selected', isSelected);
      const checkbox = option.querySelector('input[type="checkbox"]');
      if (checkbox) {
        checkbox.checked = isSelected;
      }
    }
  }
}

function populateLocationRegionSelect(bioregionData) {
  const trigger = locationElements.regionTrigger;
  const list = locationElements.regionList;
  if (!trigger || !list || !bioregionData?.regions?.length) return;
  if (list.dataset.populated === 'true') {
    trigger.disabled = false;
    syncLocationRegionMultiselect(locationTracker.getLocation());
    return;
  }
  const sorted = [...bioregionData.regions].sort((a, b) => a.name.localeCompare(b.name));
  list.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const region of sorted) {
    const label = document.createElement('label');
    label.className = 'region-multiselect-option';
    label.dataset.code = region.code;
    label.dataset.search = `${region.name} ${region.code}`.toLowerCase();

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'region-multiselect-checkbox';
    checkbox.value = region.code;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'region-multiselect-option-name';
    nameSpan.textContent = region.name;

    const codeSpan = document.createElement('span');
    codeSpan.className = 'region-multiselect-option-code';
    codeSpan.textContent = region.code;

    label.append(checkbox, nameSpan, codeSpan);
    frag.append(label);
  }
  list.append(frag);
  list.dataset.populated = 'true';
  trigger.disabled = false;
  syncLocationRegionMultiselect(locationTracker.getLocation());
}

async function renderLocationRoute(seq) {
  setLocationFeedback('');
  renderLocationStatus(locationTracker.getLocation());

  if (!locationBioregionData && locationElements.mapHost && !locationElements.mapHost.querySelector('.location-picker-card')) {
    locationElements.mapHost.innerHTML = '<p class="muted">Loading Australian bioregion map…</p>';
  }

  const data = await ensureBioregionsLoaded(() => dataStore.readResponse('bioregions'));
  if (seq !== routeRenderSeq) return;

  if (!data?.regions?.length || !data?.projection) {
    if (locationElements.mapHost) {
      const msg =
        navigator.onLine === false
          ? 'Offline — bioregion map data has not finished downloading yet. Reconnect to load.'
          : 'Could not load Australian bioregion map data.';
      locationElements.mapHost.innerHTML =
        `<p>${escapeHtml(msg)} <button type="button" class="secondary" data-offline-retry="true">Retry</button></p>`;
    }
    return;
  }

  locationBioregionData = data;
  populateLocationRegionSelect(data);

  if (locationElements.mapHost && !locationElements.mapHost.querySelector('.location-picker-card')) {
    const picker = createLocationPickerMap(data, {
      tracker: locationTracker,
      getRadiusKm: () => pendingLocationRadiusKm,
      onSelect: () => {
        setLocationFeedback('');
      },
      onOutsideClick: () => {
        setLocationFeedback('Tap inside Australia to pick a bioregion.', { isError: true });
      }
    });
    if (picker) {
      locationElements.mapHost.replaceChildren(picker);
    }
  }
  renderLocationStatus(locationTracker.getLocation());
}

function applyLocationRadiusChange(nextKm) {
  pendingLocationRadiusKm = normalizeRadiusKm(nextKm);
  const currentLoc = locationTracker.getLocation();
  if (currentLoc && locationBioregionData) {
    const result = locationTracker.setRadiusKm(pendingLocationRadiusKm, locationBioregionData);
    if (result.ok) {
      setLocationFeedback('');
      return;
    }
  }
  renderLocationRadiusControl(pendingLocationRadiusKm);
  if (!currentLoc && pendingLocationRadiusKm > 0) {
    setLocationFeedback('Tap the map to place your area.');
  } else {
    setLocationFeedback('');
  }
}

function initLocation() {
  if (locationControlsBound) return;
  locationControlsBound = true;

  const initial = locationTracker.getLocation();
  pendingLocationRadiusKm = normalizeRadiusKm(initial?.radiusKm || 0);
  updateLocationHeader(initial);
  updateLocationBanner(initial);
  renderLocationStatus(initial);

  locationTracker.subscribe(loc => {
    pendingLocationRadiusKm = loc ? normalizeRadiusKm(loc.radiusKm) : 0;
    searchIgnoreLocationFilter = false;
    updateLocationHeader(loc);
    updateLocationBanner(loc);
    renderLocationStatus(loc);
    renderHomeQuickStart();
    renderUnifiedSearch();
    refreshActiveGenusSpecies();

    if (dichNavigator) {
      syncDichNavigatorLocationFilter(dichNavigator);
      if (currentRoute.view === 'key') {
        renderDichotomousRoute(currentRoute, ++routeRenderSeq);
      }
    }
  });

  locationElements.radiusSlider?.addEventListener('input', event => {
    applyLocationRadiusChange(event.target.value);
  });

  document.addEventListener('click', event => {
    if (event.target.closest('[data-clear-location]')) {
      locationGpsBusy = false;
      locationTracker.clearLocation();
    }
  });

  locationElements.gpsBtn?.addEventListener('click', async () => {
    if (locationGpsBusy) return;
    locationGpsBusy = true;
    setLocationFeedback('Requesting GPS location from your device…');
    renderLocationStatus(locationTracker.getLocation());

    let data = locationBioregionData;
    if (!data) {
      data = await ensureBioregionsLoaded(() => dataStore.readResponse('bioregions'));
      if (data?.regions?.length) {
        locationBioregionData = data;
        populateLocationRegionSelect(data);
      }
    }

    const result = await locationTracker.requestGpsLocation(data, {
      radiusKm: pendingLocationRadiusKm
    });
    locationGpsBusy = false;
    renderLocationStatus(locationTracker.getLocation());

    if (result.ok) {
      setLocationFeedback('');
    } else if (result.reason === 'superseded') {
      return;
    } else if (result.reason === 'denied') {
      setLocationFeedback(
        'Location permission was denied. You can still tap the map or choose bioregions below.',
        { isError: true }
      );
    } else if (result.reason === 'outside-australia') {
      setLocationFeedback(
        'Your GPS position appears to be outside Australia. Tap the map or choose bioregions instead.',
        { isError: true }
      );
    } else if (result.reason === 'timeout') {
      setLocationFeedback('GPS timed out. Try again or tap the map below.', { isError: true });
    } else if (result.reason === 'unavailable') {
      setLocationFeedback(
        'Could not determine your device location. Tap the map or choose bioregions below.',
        { isError: true }
      );
    } else if (result.reason === 'no-map-data') {
      setLocationFeedback(
        'Bioregion map data is still loading. Try again once offline data is ready.',
        { isError: true }
      );
    } else {
      setLocationFeedback('Could not read device location. Tap the map below instead.', { isError: true });
    }
  });

  locationElements.clearBtn?.addEventListener('click', () => {
    locationGpsBusy = false;
    locationTracker.clearLocation();
    setLocationFeedback('Saved location cleared.');
  });

  locationElements.regionTrigger?.addEventListener('click', () => {
    const isOpen = locationElements.regionPanel && !locationElements.regionPanel.hidden;
    setLocationRegionDropdownOpen(!isOpen);
  });

  locationElements.regionDoneBtn?.addEventListener('click', () => {
    setLocationRegionDropdownOpen(false, { focusTrigger: true });
  });

  locationElements.regionClearBtn?.addEventListener('click', () => {
    locationGpsBusy = false;
    locationTracker.clearLocation();
    setLocationFeedback('');
  });

  locationElements.regionFilter?.addEventListener('input', event => {
    filterLocationRegionOptions(event.target.value);
  });

  locationElements.regionList?.addEventListener('change', event => {
    const checkbox = event.target?.closest?.('input[type="checkbox"]');
    if (!checkbox || !locationBioregionData) return;
    const code = checkbox.value;
    if (!code) return;
    locationGpsBusy = false;
    const currentCodes = getLocationBioregionCodes(locationTracker.getLocation());
    let nextCodes;
    if (checkbox.checked) {
      nextCodes = currentCodes.includes(code) ? currentCodes : [...currentCodes, code];
    } else {
      nextCodes = currentCodes.filter(c => c !== code);
    }
    if (!nextCodes.length) {
      locationTracker.clearLocation();
      setLocationFeedback('');
      return;
    }
    const result = locationTracker.setManualRegions(nextCodes, locationBioregionData);
    if (result.ok) {
      setLocationFeedback('');
    }
  });

  locationElements.regionMultiselect?.addEventListener('keydown', event => {
    if (event.key === 'Escape' && locationElements.regionPanel && !locationElements.regionPanel.hidden) {
      event.preventDefault();
      setLocationRegionDropdownOpen(false, { focusTrigger: true });
    }
  });

  document.addEventListener('click', event => {
    if (
      locationElements.regionPanel &&
      !locationElements.regionPanel.hidden &&
      locationElements.regionMultiselect &&
      !locationElements.regionMultiselect.contains(event.target)
    ) {
      setLocationRegionDropdownOpen(false);
    }
  });
}

// ---------------------------------------------------------------------------
// Boot & offline recovery
// ---------------------------------------------------------------------------

const bootLoader = createRetryableLoader(async () => {
  await loadCoreData();
  appBooted = true;
  setOfflineStatus();
});

function bootData({ retryIfInFlight = false } = {}) {
  return bootLoader.run({ retryIfInFlight }).catch(error => {
    console.error(error);
    const offlineMsg =
      navigator.onLine === false
        ? 'Offline — keys have not finished downloading yet. Reconnect to load automatically.'
        : `Could not load search index (${error.message}).`;
    setStatus(offlineMsg);
  });
}

function retryMissingViewData({ retryIfInFlight = false } = {}) {
  if (!appBooted) {
    bootData({ retryIfInFlight });
  }
  if (currentRoute.view === 'key' && !dichLoader.isCompleted()) {
    renderRoute(currentRoute);
  }
  if (currentRoute.view === 'taxon' && currentSpeciesId && !descriptionsLoader.isCompleted()) {
    renderRoute(currentRoute);
  }
  if (currentRoute.view === 'location' && !locationBioregionData) {
    renderRoute(currentRoute);
  }
}

function init() {
  initHistoryNav();
  initUnifiedSearch();
  initInstallPrompt();
  initLocation();
  initSpeciesLinks();
  initOfflineControls();
  initGlossary();
  offlineManager.start();
  renderOfflineCoreStatus();

  window.addEventListener('hashchange', () => applyHashChange({ recordHistory: true }));
  window.addEventListener('online', () => {
    retryMissingViewData({ retryIfInFlight: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine !== false) {
      retryMissingViewData({ retryIfInFlight: true });
    }
  });

  applyHashChange({ recordHistory: false });
  bootData();
}

init();
