#!/usr/bin/env node

// Resumable KeyBase REST API v1 fetcher for Australian vascular flora projects (CC BY 4.0).
//
// Endpoints:
//   GET https://keybase.rbg.vic.gov.au/api/v1/projects_get
//   GET https://keybase.rbg.vic.gov.au/api/v1/project_keys_get/{project_id}
//   GET https://keybase.rbg.vic.gov.au/api/v1/key_get/{key_id}
//
// Usage:
//   node scripts/fetch-keybase.js                       # fetch all 9 Australian projects
//   node scripts/fetch-keybase.js --project 38          # fetch ACT Flora only
//   node scripts/fetch-keybase.js --project 10,38       # fetch VIC + ACT
//   node scripts/fetch-keybase.js --concurrency 8       # adjust concurrency (default 6)
//   node scripts/fetch-keybase.js --refresh             # re-download existing key JSON files

const fs = require('fs').promises;
const path = require('path');

const API_BASE = 'https://keybase.rbg.vic.gov.au/api/v1';

const AUS_PROJECTS = [
  { id: '1', code: 'AU', name: 'All Australia', fullName: 'Flora of Australia: vascular plants' },
  { id: '7', code: 'WA', name: 'Western Australia', fullName: 'Flowering plants of Western Australia' },
  { id: '27', code: 'NT', name: 'Northern Territory', fullName: 'Flora of the Northern Territory' },
  { id: '26', code: 'SA', name: 'South Australia', fullName: 'Flora of South Australia' },
  { id: '6', code: 'QLD', name: 'Queensland', fullName: 'Flowering plants of Queensland' },
  { id: '21', code: 'NSW', name: 'New South Wales', fullName: 'Flora of New South Wales' },
  { id: '38', code: 'ACT', name: 'ACT', fullName: 'ACT Flora' },
  { id: '10', code: 'VIC', name: 'Victoria', fullName: 'Flora of Victoria' },
  { id: '9', code: 'TAS', name: 'Tasmania', fullName: 'Flora of Tasmania' }
];

const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'keybase-data');
const projectsIndexPath = path.join(outDir, 'projects.json');

function parseArgs(argv) {
  const projectIds = [];
  let concurrency = 6;
  let refresh = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--project' || arg === '-p') {
      const val = argv[i + 1] || '';
      i += 1;
      for (const part of val.split(',')) {
        const trimmed = part.trim();
        if (trimmed) projectIds.push(trimmed);
      }
    } else if (arg.startsWith('--project=')) {
      for (const part of arg.slice('--project='.length).split(',')) {
        const trimmed = part.trim();
        if (trimmed) projectIds.push(trimmed);
      }
    } else if (arg === '--concurrency' || arg === '-c') {
      concurrency = Math.max(1, Math.min(16, Number(argv[i + 1]) || 6));
      i += 1;
    } else if (arg === '--refresh') {
      refresh = true;
    }
  }

  return {
    projectIds: projectIds.length ? projectIds : AUS_PROJECTS.map(p => p.id),
    concurrency,
    refresh
  };
}

async function fetchJsonWithRetry(url, label) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'ausflora-offline' }
      });
      if (response.status === 429 || response.status >= 500) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } catch (error) {
      if (attempt >= 4) throw error;
      const delay = 1000 * Math.pow(2, attempt - 1);
      console.warn(`Retrying ${label} (${attempt}/4): ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

async function isValidCachedKey(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Boolean(parsed && parsed.key_id && Array.isArray(parsed.leads));
  } catch {
    return false;
  }
}

async function loadExistingProjectsIndex() {
  try {
    return JSON.parse(await fs.readFile(projectsIndexPath, 'utf8'));
  } catch {
    return { generatedAt: null, projects: {} };
  }
}

// Identify the primary root key for a project:
// prefer top-level keys (parent_id == null) that reach the largest transitive subtree of child keys.
function detectRootKeyId(keyMetaList) {
  if (!Array.isArray(keyMetaList) || !keyMetaList.length) return null;
  const childrenByParent = new Map();
  for (const k of keyMetaList) {
    if (k.parent_id) {
      const pid = String(k.parent_id);
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(String(k.id));
    }
  }
  const subtreeCache = new Map();
  function subtreeSize(id, visiting = new Set()) {
    if (subtreeCache.has(id)) return subtreeCache.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let total = 0;
    for (const cid of childrenByParent.get(id) || []) {
      total += 1 + subtreeSize(cid, visiting);
    }
    visiting.delete(id);
    if (visiting.size === 0) subtreeCache.set(id, total);
    return total;
  }
  const nonEmpty = keyMetaList.filter(k => (Number(k.items_count) || 0) > 0);
  const pool = nonEmpty.length ? nonEmpty : keyMetaList;
  const roots = pool.filter(k => !k.parent_id);
  const candidates = roots.length ? roots : pool;
  candidates.sort((a, b) => {
    const sa = subtreeSize(String(a.id));
    const sb = subtreeSize(String(b.id));
    if (sb !== sa) return sb - sa;
    const ia = Number(a.items_count) || 0;
    const ib = Number(b.items_count) || 0;
    if (ib !== ia) return ib - ia;
    return Number(a.id) - Number(b.id);
  });
  return String(candidates[0].id);
}

async function fetchProject(projectMeta, { concurrency, refresh }) {
  console.log(`\nFetching key list for project ${projectMeta.id} (${projectMeta.code}: ${projectMeta.fullName})...`);
  const list = await fetchJsonWithRetry(
    `${API_BASE}/project_keys_get/${projectMeta.id}`,
    `project_keys_get/${projectMeta.id}`
  );
  if (!Array.isArray(list)) {
    throw new Error(`Unexpected project_keys_get response for project ${projectMeta.id}`);
  }

  const keyIds = list.map(k => String(k.id)).sort((a, b) => Number(a) - Number(b));
  const rootKeyId = detectRootKeyId(list);
  console.log(`  Found ${keyIds.length} keys (root key: ${rootKeyId || 'none'}).`);

  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < keyIds.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const keyId = keyIds[idx];
      const filePath = path.join(outDir, `${keyId}.json`);

      if (!refresh && (await isValidCachedKey(filePath))) {
        skipped += 1;
        continue;
      }

      try {
        const data = await fetchJsonWithRetry(`${API_BASE}/key_get/${keyId}`, `key_get/${keyId}`);
        if (data && data.key_id && Array.isArray(data.leads)) {
          await fs.writeFile(filePath, JSON.stringify(data));
          downloaded += 1;
        } else {
          failed += 1;
        }
      } catch (err) {
        failed += 1;
        console.warn(`  Failed key ${keyId}: ${err.message}`);
      }

      const done = downloaded + skipped + failed;
      if (done % 100 === 0 || done === keyIds.length) {
        console.log(
          `  [${projectMeta.code}] ${done}/${keyIds.length} (downloaded: ${downloaded}, cached: ${skipped}, failed: ${failed})`
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, keyIds.length) }, worker));

  return {
    id: projectMeta.id,
    code: projectMeta.code,
    name: projectMeta.name,
    fullName: projectMeta.fullName,
    rootKeyId,
    keyIds
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await fs.mkdir(outDir, { recursive: true });

  const projectById = new Map(AUS_PROJECTS.map(p => [p.id, p]));
  const existingIndex = await loadExistingProjectsIndex();
  const projects = { ...(existingIndex.projects || {}) };

  for (const pid of args.projectIds) {
    const meta = projectById.get(String(pid)) || {
      id: String(pid),
      code: `P${pid}`,
      name: `Project ${pid}`,
      fullName: `KeyBase Project ${pid}`
    };
    const result = await fetchProject(meta, args);
    projects[meta.id] = result;

    // Persist projects.json after each project so incremental runs stay consistent.
    await fs.writeFile(
      projectsIndexPath,
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        source: 'KeyBase REST API v1 (CC BY 4.0)',
        projects
      }, null, 2)
    );
  }

  console.log(`\nSaved project index to ${projectsIndexPath}`);
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error fetching KeyBase keys:', error.message);
    process.exit(1);
  });
}

module.exports = { AUS_PROJECTS, detectRootKeyId };
