'use strict';
/**
 * track-history.js — historique des positions des navires et avions militaires.
 *
 * Les traînes de military-ships.js / military-aircraft.js ne gardent que quelques
 * points en mémoire. Ce module garde un historique allégé :
 *   - navires : 5 jours, un point au plus toutes les 15 min s'il a bougé,
 *               un point « je suis toujours là » toutes les 2 h s'il est immobile ;
 *   - avions  : 48 h, un point par passage du cron (10 min).
 * Il est enregistré sur le disque Railway (/data/track-history.json) pour survivre
 * aux redémarrages.
 *
 * Deux sorties :
 *   - get(kind, id)  : trajet complet d'une piste (appel direct en ligne) ;
 *   - bulk()         : tous les trajets simplifiés et compressés, que le relais
 *                      dépose sur SharePoint pour les postes hors ligne.
 *
 * Un « trou » est un intervalle entre deux points plus long que GAP (3 h navires,
 * 25 min avions) : le front le dessine en pointillé, on n'invente pas la route.
 */
const fs   = require('fs');
const path = require('path');

const MIN = 60, HOUR = 3600;

const RULES = {
  ship: {
    keepSec:   +(process.env.TRACK_HISTORY_SHIP_HOURS || 120) * HOUR,
    minGapSec: 15 * MIN,     // pas plus d'un point par quart d'heure…
    minMoveKm: 0.3,          // … et seulement s'il a bougé
    beatSec:   2 * HOUR,     // immobile : un point toutes les 2 h
    jumpKm:    15,           // grand déplacement : point immédiat
    maxKmh:    100,          // au-delà : position AIS aberrante, ignorée
    gapSec:    3 * HOUR,
    simplifyDeg: 0.004,      // ~400 m
  },
  aircraft: {
    keepSec:   +(process.env.TRACK_HISTORY_AIR_HOURS || 48) * HOUR,
    minGapSec: 4 * MIN,
    minMoveKm: 0,
    beatSec:   0,
    jumpKm:    Infinity,
    maxKmh:    1500,
    gapSec:    25 * MIN,
    simplifyDeg: 0.01,       // ~1 km
  },
};
const MAX_IDS    = 6000;   // par type
const MAX_POINTS = 2000;   // par piste (garde-fou)
const SAVE_EVERY = 5 * 60 * 1000;

const file = () => path.join(process.env.CACHE_DIR || '/data', 'track-history.json');

// kind → Map(id → [[tSec, lon, lat], …])
const store = { ship: new Map(), aircraft: new Map() };
let dirty = false, timer = null, loaded = false;

const now = () => Math.floor(Date.now() / 1000);
const r5  = v => Math.round(v * 1e5) / 1e5;

function km(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b[2] - a[2]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[2] * rad) * Math.cos(b[2] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Enregistre une position. Renvoie true si le point a été gardé. */
function record(kind, id, lon, lat, tSec = now(), altFt = null) {
  const rule = RULES[kind];
  if (!rule || id == null) return false;
  lon = Number(lon); lat = Number(lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  if (lon === 0 && lat === 0) return false;
  ensureLoaded();
  const map = store[kind];
  const key = String(id);
  let pts = map.get(key);
  const p = [tSec, r5(lon), r5(lat)];
  if (kind === 'aircraft' && Number.isFinite(Number(altFt)) && altFt !== null) p.push(Math.round(Number(altFt)));
  if (!pts) {
    if (map.size >= MAX_IDS) return false;
    map.set(key, [p]); dirty = true; return true;
  }
  const last = pts[pts.length - 1];
  const dt = tSec - last[0];
  if (dt <= 0) return false;
  const d = km(last, p);
  if (d > 20 && d / (dt / HOUR) > rule.maxKmh) return false;          // saut aberrant
  const keep = d >= rule.jumpKm
    || (dt >= rule.minGapSec && d >= rule.minMoveKm)
    || (rule.beatSec && dt >= rule.beatSec);
  if (!keep) return false;
  pts.push(p);
  if (pts.length > MAX_POINTS) pts.splice(0, pts.length - MAX_POINTS);
  dirty = true;
  return true;
}

function prune(t = now()) {
  for (const kind of Object.keys(store)) {
    const limit = t - RULES[kind].keepSec;
    for (const [id, pts] of store[kind]) {
      let i = 0;
      while (i < pts.length && pts[i][0] < limit) i++;
      if (i) { pts.splice(0, i); dirty = true; }
      if (!pts.length) store[kind].delete(id);
    }
  }
}

/** Trajet complet d'une piste. */
function get(kind, id) {
  ensureLoaded();
  const rule = RULES[kind];
  if (!rule) return null;
  prune();
  const pts = store[kind].get(String(id)) || [];
  const gaps = classifyGaps(kind, pts, String(id)).map(g => ({ from: g[0], to: g[1], code: g[2], label: GAP_LABELS[g[2]] }));
  return { kind, id: String(id), gapSec: rule.gapSec, hours: rule.keepSec / HOUR,
           points: pts.map(p => [p[0], p[1], p[2]]), gaps };
}

// ── Simplification (Douglas-Peucker par segment continu) ─────────────────
function dp(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [, x1, y1] = pts[a], [, x2, y2] = pts[b];
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1e-12;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const [, x, y] = pts[i];
      const dist = Math.abs(dy * x - dx * y + x2 * y1 - y2 * x1) / len;
      if (dist > best) { best = dist; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

function simplify(pts, rule) {
  const out = [];
  let seg = [];
  const flush = () => {
    if (!seg.length) return;
    const kept = new Set(dp(seg, rule.simplifyDeg));
    // Un navire immobile se réduit à deux points éloignés dans le temps : on remet
    // des points intermédiaires pour qu'aucun intervalle ne dépasse GAP (sinon faux trou).
    let last = seg[0];
    for (let i = 1; i < seg.length; i++) {
      if (kept.has(seg[i])) { last = seg[i]; continue; }
      const next = seg[i + 1];
      if (next && next[0] - last[0] > rule.gapSec) { kept.add(seg[i]); last = seg[i]; }
    }
    out.push(...seg.filter(p => kept.has(p)));
    seg = [];
  };
  for (const p of pts) {
    if (seg.length && p[0] - seg[seg.length - 1][0] > rule.gapSec) flush();
    seg.push(p);
  }
  flush();
  return out;
}

/**
 * Encodage compact : par piste, un tableau plat d'entiers en différences
 *   [t0, x0, y0, dt1, dx1, dy1, …]  t en minutes depuis `base`, x/y en millièmes de degré (~100 m).
 */
function encode(pts, baseMin) {
  const flat = [];
  let pt = baseMin, px = 0, py = 0;
  for (const [t, lon, lat] of pts) {
    const tm = Math.round(t / 60), x = Math.round(lon * 1000), y = Math.round(lat * 1000);
    if (flat.length && tm === pt && x === px && y === py) continue;
    flat.push(tm - pt, x - px, y - py);
    pt = tm; px = x; py = y;
  }
  return flat;
}

function decode(flat, baseMin) {
  const out = [];
  let t = baseMin, x = 0, y = 0;
  for (let i = 0; i + 2 < flat.length; i += 3) {
    t += flat[i]; x += flat[i + 1]; y += flat[i + 2];
    out.push([t * 60, x / 1000, y / 1000]);
  }
  return out;
}

/** Tous les trajets, simplifiés et compressés (fichier SharePoint pour les postes hors ligne). */
function bulk() {
  ensureLoaded();
  const t = now();
  prune(t);
  const baseMin = Math.floor((t - RULES.ship.keepSec) / 60);
  const out = {
    type: 'ogma-track-history', v: 1,
    generatedAt: new Date(t * 1000).toISOString(),
    base: baseMin,
    gapMin: { ship: RULES.ship.gapSec / 60, aircraft: RULES.aircraft.gapSec / 60 },
    hours:  { ship: RULES.ship.keepSec / HOUR, aircraft: RULES.aircraft.keepSec / HOUR },
    ship: {}, aircraft: {},
    // Trous qualifiés : [débutMin, finMin, code] en minutes depuis `base` (codes : GAP_LABELS)
    gapCodes: GAP_LABELS,
    gaps: { ship: {}, aircraft: {} },
  };
  let n = 0;
  for (const kind of ['ship', 'aircraft']) {
    for (const [id, pts] of store[kind]) {
      if (pts.length < 2) continue;
      out[kind][id] = encode(simplify(pts, RULES[kind]), baseMin);
      const g = classifyGaps(kind, pts, id);
      if (g.length) out.gaps[kind][id] = g.map(x => [Math.round(x[0] / 60) - baseMin, Math.round(x[1] / 60) - baseMin, x[2]]);
      n++;
    }
  }
  out.count = n;
  return out;
}

// ── Qualification des trous ──────────────────────────────────────────────
// Navires : OGMA reçoit le flux AIS de TOUS les bateaux (pas seulement militaires).
//   On note, heure par heure, les cases de 0,5° (~55 km) où au moins un navire a émis.
//   Pour un trou, on suit la ligne droite entre la disparition et la réapparition :
//   si la zone était couverte la plupart des heures, la coupure est suspecte.
// Avions : nos sources ne renvoient que les militaires, la couverture n'est pas
//   mesurable ; on qualifie avec l'altitude avant et après le trou.
// Dans les deux cas, un trou pendant lequel la collecte OGMA elle-même était
// arrêtée (redémarrage, flux coupé) est signalé comme tel.
const GAP_LABELS = {
  0: 'Interruption de cause indéterminée',
  1: 'Coupure AIS probable : d\u2019autres navires étaient reçus dans la zone',
  2: 'Hors couverture probable : peu ou pas de navires reçus dans la zone',
  3: 'Collecte OGMA interrompue pendant cette période',
  4: 'Posé probable : avion bas avant et après',
  5: 'Disparu en vol : transpondeur coupé ou hors couverture',
  6: 'Transpondeur coupé probable : des avions civils étaient captés dans la zone',
  7: 'Hors couverture probable : aucun avion civil capté dans la zone',
};
const COV_H      = 120;          // heures de couverture gardées (5 jours)
const GLOBAL_KEY = -1;           // activité globale du flux AIS
const LOW_FT     = 10000;        // ~3 000 m
const cov = new Map();           // case → { last: heure, bits: Uint8Array(15) }
let covStart = null;             // heure du premier relevé de couverture
const airRuns = [];              // passages réussis du cron avions (secondes)
let airStart = null;
const airVerdicts = new Map();   // icao24 → [[tSec, code, nbCivils], …] (vérification à la disparition)

function cellKey(lat, lon) {
  return Math.floor((lat + 90) * 2) * 1000 + Math.floor((((lon + 180) % 360) + 360) % 360 * 2);
}
function covMark(key, h) {
  let e = cov.get(key);
  if (!e) { e = { last: h, bits: new Uint8Array(15) }; cov.set(key, e); e.bits[(h % COV_H) >> 3] |= 1 << (h % 8); return; }
  if (h === e.last) return;
  if (h > e.last) {
    for (let x = e.last + 1; x < h && x <= e.last + COV_H; x++) e.bits[(x % COV_H) >> 3] &= ~(1 << (x % 8));
    e.last = h;
  } else if (e.last - h >= COV_H) return;
  e.bits[(h % COV_H) >> 3] |= 1 << (h % 8);
}
function covHas(key, h) {
  const e = cov.get(key);
  if (!e || h > e.last || e.last - h >= COV_H) return false;
  return !!(e.bits[(h % COV_H) >> 3] & (1 << (h % 8)));
}

/** Appelé pour CHAQUE position AIS reçue (tous navires) : très léger. */
function noteAis(lon, lat, tSec = now()) {
  const h = Math.floor(tSec / HOUR);
  if (covStart === null) covStart = h;
  covMark(GLOBAL_KEY, h);
  covMark(cellKey(lat, lon), h);
}

/** Appelé à chaque passage réussi du cron des avions militaires. */
function noteAirRun(tSec = now()) {
  if (airStart === null) airStart = tSec;
  airRuns.push(tSec);
  const limit = tSec - RULES.aircraft.keepSec - HOUR;
  while (airRuns.length && airRuns[0] < limit) airRuns.shift();
}

/** Résultat de la vérification « avions civils autour du point de disparition ». */
function noteAirCoverage(id, code, civils, tSec = now()) {
  const k = String(id);
  const list = airVerdicts.get(k) || [];
  list.push([tSec, code, civils]);
  airVerdicts.set(k, list.slice(-10));
  const limit = tSec - RULES.aircraft.keepSec - HOUR;
  for (const [key, l] of airVerdicts) {
    const kept = l.filter(v => v[0] >= limit);
    if (kept.length) airVerdicts.set(key, kept); else airVerdicts.delete(key);
  }
}

function covNear(lat, lon, h) {
  for (let dy = -0.5; dy <= 0.5; dy += 0.5) {
    for (let dx = -0.5; dx <= 0.5; dx += 0.5) {
      const la = lat + dy;
      if (la < -90 || la > 90) continue;
      if (covHas(cellKey(la, lon + dx), h)) return true;
    }
  }
  return false;
}

function classifyShipGap(a, b) {
  const h0 = Math.floor(a[0] / HOUR) + 1, h1 = Math.floor(b[0] / HOUR) - 1;
  if (covStart === null || h0 - 1 < covStart || h1 < h0) return 0;
  let active = 0, covered = 0, total = 0;
  for (let h = h0; h <= h1; h++) {
    total++;
    if (!covHas(GLOBAL_KEY, h)) continue;
    active++;
    const f = Math.min(1, Math.max(0, (h * HOUR + HOUR / 2 - a[0]) / (b[0] - a[0])));
    if (covNear(a[2] + (b[2] - a[2]) * f, a[1] + (b[1] - a[1]) * f, h)) covered++;
  }
  if (active / total < 0.5) return 3;
  const r = covered / active;
  return r >= 0.6 ? 1 : r <= 0.3 ? 2 : 0;
}

function classifyAirGap(a, b, id) {
  if (airStart !== null && a[0] >= airStart) {
    const expected = (b[0] - a[0]) / 600 - 1;
    if (expected >= 2) {
      const done = airRuns.filter(t => t > a[0] && t < b[0]).length;
      if (done / expected < 0.5) return 3;
    }
  }
  const altA = a[3], altB = b[3];
  if (altA != null && altA < LOW_FT && (altB == null || altB < LOW_FT)) return 4;
  // Vérification faite au passage suivant la disparition (avions civils autour)
  const v = (airVerdicts.get(String(id)) || []).find(x => x[0] > a[0] && x[0] <= a[0] + 30 * 60 && x[1]);
  if (v) return v[1];
  if (altA != null && altA >= LOW_FT) return 5;
  return 0;
}

/** Liste des trous d'une piste : [[débutSec, finSec, code], …] */
function classifyGaps(kind, pts, id) {
  const rule = RULES[kind], out = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (b[0] - a[0] <= rule.gapSec) continue;
    out.push([a[0], b[0], kind === 'ship' ? classifyShipGap(a, b) : classifyAirGap(a, b, id)]);
  }
  return out;
}

function saveCoverage() {
  const j = { v: 1, covStart, airStart, airRuns, airVerdicts: [...airVerdicts], cells: [] };
  for (const [k, e] of cov) j.cells.push([k, e.last, Buffer.from(e.bits).toString('base64')]);
  const f = covFile();
  fs.writeFileSync(f + '.tmp', JSON.stringify(j));
  fs.renameSync(f + '.tmp', f);
}
function loadCoverage() {
  try {
    const j = JSON.parse(fs.readFileSync(covFile(), 'utf8'));
    covStart = j.covStart ?? null; airStart = j.airStart ?? null;
    airRuns.length = 0; (j.airRuns || []).forEach(t => airRuns.push(t));
    airVerdicts.clear(); (j.airVerdicts || []).forEach(([k, l]) => airVerdicts.set(k, l));
    for (const [k, last, b64] of j.cells || []) cov.set(k, { last, bits: new Uint8Array(Buffer.from(b64, 'base64')) });
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[track-history] couverture illisible :', e.message);
  }
}
const covFile = () => path.join(process.env.CACHE_DIR || '/data', 'track-coverage.json');

// ── Persistance ──────────────────────────────────────────────────────────
function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const kind of Object.keys(store)) {
      for (const [id, pts] of Object.entries(j[kind] || {})) {
        if (Array.isArray(pts) && pts.length) store[kind].set(id, pts.filter(p => Array.isArray(p) && p.length >= 3));
      }
    }
    prune();
    loadCoverage();
    console.log(`[track-history] chargé : ${store.ship.size} navires, ${store.aircraft.size} avions`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[track-history] lecture impossible :', e.message);
    loadCoverage();
  }
}

function save() {
  try { if (cov.size || airRuns.length || airVerdicts.size) saveCoverage(); } catch (e) { console.warn('[track-history] couverture non enregistrée :', e.message); }
  if (!dirty) return;
  prune();
  const j = { v: 1, savedAt: new Date().toISOString(), ship: {}, aircraft: {} };
  for (const kind of Object.keys(store)) for (const [id, pts] of store[kind]) j[kind][id] = pts;
  try {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', JSON.stringify(j));
    fs.renameSync(f + '.tmp', f);
    dirty = false;
  } catch (e) {
    console.warn('[track-history] écriture impossible :', e.message);
  }
}

function start() {
  ensureLoaded();
  if (timer) return;
  timer = setInterval(save, SAVE_EVERY);
  timer.unref?.();
  process.once('SIGTERM', save);
}

/** Dernier point connu d'une piste (secondes) et début de l'enregistrement, toutes pistes. */
function lastPointSec(kind, id) {
  ensureLoaded();
  const pts = store[kind] && store[kind].get(String(id));
  return pts && pts.length ? pts[pts.length - 1][0] : null;
}
function firstRecordSec() {
  ensureLoaded();
  let first = null;
  for (const kind of Object.keys(store)) for (const p of store[kind].values()) if (p.length && (first === null || p[0][0] < first)) first = p[0][0];
  return first;
}

function stats() {
  let pts = 0;
  for (const kind of Object.keys(store)) for (const p of store[kind].values()) pts += p.length;
  return { ships: store.ship.size, aircraft: store.aircraft.size, points: pts };
}

function _reset() { store.ship.clear(); store.aircraft.clear(); cov.clear(); covStart = null; airRuns.length = 0; airStart = null; airVerdicts.clear(); dirty = false; loaded = true; }

module.exports = { lastPointSec, firstRecordSec, record, noteAis, noteAirRun, noteAirCoverage, classifyGaps, GAP_LABELS, get, bulk, prune, save, start, stats, encode, decode, simplify, RULES, _reset, _load: () => { loaded = false; ensureLoaded(); } };
