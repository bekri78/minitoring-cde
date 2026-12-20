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
function record(kind, id, lon, lat, tSec = now()) {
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
  return { kind, id: String(id), gapSec: rule.gapSec, hours: rule.keepSec / HOUR, points: pts.slice() };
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
  };
  let n = 0;
  for (const kind of ['ship', 'aircraft']) {
    for (const [id, pts] of store[kind]) {
      if (pts.length < 2) continue;
      out[kind][id] = encode(simplify(pts, RULES[kind]), baseMin);
      n++;
    }
  }
  out.count = n;
  return out;
}

// ── Persistance ──────────────────────────────────────────────────────────
function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    for (const kind of Object.keys(store)) {
      for (const [id, pts] of Object.entries(j[kind] || {})) {
        if (Array.isArray(pts) && pts.length) store[kind].set(id, pts.filter(p => Array.isArray(p) && p.length === 3));
      }
    }
    prune();
    console.log(`[track-history] chargé : ${store.ship.size} navires, ${store.aircraft.size} avions`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[track-history] lecture impossible :', e.message);
  }
}

function save() {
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

function stats() {
  let pts = 0;
  for (const kind of Object.keys(store)) for (const p of store[kind].values()) pts += p.length;
  return { ships: store.ship.size, aircraft: store.aircraft.size, points: pts };
}

function _reset() { store.ship.clear(); store.aircraft.clear(); dirty = false; loaded = true; }

module.exports = { record, get, bulk, prune, save, start, stats, encode, decode, simplify, RULES, _reset, _load: () => { loaded = false; ensureLoaded(); } };
