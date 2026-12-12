// Hourly price cache for the Guide of Exile app (GitHub Actions, see
// .github/workflows/ninja-cache.yml).
//
// poe.ninja asks desktop apps not to call its API from every player's PC but
// through their own backend that caches the responses. This job is that
// backend: once an hour it fetches the PoE2 economy overviews for the current
// leagues, keeps only the fields the app needs (name, base type, price in
// Exalted Orbs, listings) and writes one small JSON file per league. The
// workflow publishes them on the branch `prices`; the app reads them from
// raw.githubusercontent.com and only falls back to poe.ninja itself when this
// cache is missing or stale.
//
// Usage: node scripts/ninja-cache.mjs <output dir>
// Zero dependencies (Node 24 fetch). Requests are sequential with a pause.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const BASE = 'https://poe.ninja/poe2/api/economy';
const UA = 'GuideOfExile-cache/1.0 (hourly cache for a private PoE2 companion app; contact: github.com/Zenyth-Gaming/guide-of-exile-releases)';
const UNIQUE_TYPES = ['UniqueWeapons', 'UniqueArmours', 'UniqueAccessories', 'UniqueFlasks', 'UniqueCharms', 'UniqueJewels', 'UniqueSanctumRelics', 'UniqueTablets', 'PrecursorTablets'];
const EXCHANGE_TYPES = ['Currency', 'Fragments', 'Abyss', 'UncutGems', 'LineageSupportGems', 'Essences', 'SoulCores', 'Idols', 'Runes', 'Ritual', 'Expedition', 'Delirium', 'Breach', 'Verisium'];
const MAX_LEAGUES = 4; // challenge league, its hardcore version, Standard, Hardcore
const PAUSE_MS = 400;

export const slug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE}/${path}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (res.ok) return res.json();
    if (res.status === 404 || attempt >= 3) throw new Error(`${path}: HTTP ${res.status}`);
    await sleep(5000 * attempt);
  }
}

// Same normalisation as parseNinja in the app (app/prices.mjs). Unique
// overviews may come without `core`; then the rates of the Currency exchange
// overview of the same league are used (both are quoted in the league's
// primary currency).
// `change`: poe.ninja's price trend over its sparkline (about 7 days, in %),
// `cat`: the overview type; both feed the app's market radar.
const trend = l => { const c = (l.sparkline ?? l.sparkLine)?.totalChange; return Number.isFinite(c) ? { change: Math.round(c * 10) / 10 } : {}; };
export function parse(json, kind, fallbackCore = null, type = null) {
  // Exalted Orbs per unit of poe.ninja's primary currency. The primary has
  // changed (divine before 1.0, chaos at launch, exalted since 2026-12-12);
  // with exalted as primary, rates has no exalted entry and the factor is 1.
  const core = json?.core ?? fallbackCore;
  const exPerDiv = core?.primary === 'exalted' ? 1 : core?.rates?.exalted;
  if (!Number.isFinite(exPerDiv) || !Array.isArray(json?.lines)) return [];
  const r = x => Math.round(x * 1000) / 1000;
  if (kind === 'unique') {
    return json.lines.filter(l => typeof l.name === 'string' && typeof l.baseType === 'string' && Number.isFinite(l.primaryValue))
      .map(l => ({ name: l.name, baseType: l.baseType, ex: r(l.primaryValue * exPerDiv), listings: l.listingCount ?? 0, ...(l.corrupted ? { corrupted: true } : {}), ...trend(l), ...(type ? { cat: type } : {}) }));
  }
  const names = new Map([...(json.items ?? []), ...(json.core?.items ?? [])].map(i => [i.id, i.name]));
  return json.lines.filter(l => names.has(l.id) && Number.isFinite(l.primaryValue))
    .map(l => ({ name: names.get(l.id), ex: r(l.primaryValue * exPerDiv), listings: Math.round(l.volumePrimaryValue ?? 0), ...trend(l), ...(type ? { cat: type } : {}) }));
}

async function league(id) {
  const q = t => `league=${encodeURIComponent(id)}&type=${t}`;
  const uniques = [], exchange = [], errors = [];
  let core = null;
  for (const t of EXCHANGE_TYPES) {
    try {
      const json = await get(`exchange/current/overview?${q(t)}`);
      if (t === 'Currency') core = json?.core ?? null;
      exchange.push(...parse(json, 'exchange', null, t));
    } catch (e) { errors.push(e.message); }
    await sleep(PAUSE_MS);
  }
  for (const t of UNIQUE_TYPES) {
    try { uniques.push(...parse(await get(`stash/current/item/overview?${q(t)}`), 'unique', core, t)); } catch (e) { errors.push(e.message); }
    await sleep(PAUSE_MS);
  }
  return { uniques, exchange, errors };
}

const out = process.argv[2] ?? 'prices';
await mkdir(out, { recursive: true });
const leagues = (await get('leagues')).filter(l => typeof l?.id === 'string').slice(0, MAX_LEAGUES);
const index = { format: 1, source: 'poe.ninja', generatedAt: Date.now(), leagues: [] };
for (const l of leagues) {
  const data = await league(l.id);
  if (!data.uniques.length && !data.exchange.length) { console.log(`${l.id}: no data (${data.errors.length} errors), skipped`); continue; }
  const file = `${slug(l.id)}.json`;
  await writeFile(join(out, file), JSON.stringify({ format: 1, league: l.id, name: l.name, fetchedAt: Date.now(), uniques: data.uniques, exchange: data.exchange }));
  index.leagues.push({ id: l.id, name: l.name, file, uniques: data.uniques.length, exchange: data.exchange.length, errors: data.errors.length });
  console.log(`${l.id}: ${data.uniques.length} uniques, ${data.exchange.length} exchange items, ${data.errors.length} errors`);
}
if (!index.leagues.length) { console.error('No league had any data, keeping the previous cache.'); process.exit(1); }
await writeFile(join(out, 'index.json'), JSON.stringify(index, null, 1));
