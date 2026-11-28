'use strict';
/**
 * copernicus.js — Activations de cartographie d'urgence Copernicus EMS (Rapid Mapping, UE).
 *
 * Une activation signifie qu'un État ou une organisation a demandé à l'Union européenne
 * de cartographier une catastrophe en urgence : c'est un indicateur de gravité.
 * API publique, sans clé : rapidmapping.emergency.copernicus.eu/backend/dashboard-api/
 * Données libres de réutilisation, mention « © Union européenne, Copernicus EMS ».
 *
 * On garde les activations encore ouvertes ou lancées depuis moins de 30 jours.
 * Le champ gdacsId (ex. « EQ1570339 ») donne l'alerte GDACS correspondante
 * (identifiant OGMA « gdacs-EQ-1570339 ») : le front affiche alors un badge dans la fiche.
 *
 * v2 (28/11) — détail de chaque activation (route public-activations/?code=…) : motif de la
 * demande traduit en français (IA, une fois par activation), sous-type, demandeur, zones
 * cartographiées, impacts mesurés (population, routes, bâtiments, surfaces), cartes produites,
 * rapport détaillé. Les postes sans Internet comprennent ainsi l'événement sans ouvrir le site.
 */

const fs   = require('fs');
const path = require('path');

const API        = 'https://rapidmapping.emergency.copernicus.eu/backend/dashboard-api/public-activations-info/';
const DETAIL_API = 'https://rapidmapping.emergency.copernicus.eu/backend/dashboard-api/public-activations/';
const MAX_DETAILS_PER_RUN = 15;
const VIEWER     = 'https://rapidmapping.emergency.copernicus.eu/';
const CACHE_DIR  = process.env.CACHE_DIR || '/data';
const CACHE_FILE = path.join(CACHE_DIR, 'copernicus.json');
const RECENT_DAYS = 30;
const PAGE = 60;

// Catégories Copernicus → types GDACS utilisés par les pictogrammes du calque Crises
const CATEGORY_TYPE = { Flood: 'FL', Earthquake: 'EQ', Wildfire: 'WF', Storm: 'TC', 'Volcanic activity': 'VO', Drought: 'DR' };
const CATEGORY_FR = { Flood: 'Inondation', Earthquake: 'Séisme', Wildfire: 'Feu de forêt', Storm: 'Tempête',
  'Volcanic activity': 'Volcan', Drought: 'Sécheresse', Landslide: 'Glissement de terrain', 'Industrial accident': 'Accident industriel',
  'Humanitarian': 'Crise humanitaire', 'Mass movement': 'Mouvement de terrain', Other: 'Autre' };

let cache = { activations: [], lastUpdate: null, status: 'initializing' };
let isFetching = false;

// « POINT (lon lat) » → [lat, lon]
function parsePoint(wkt) {
  const m = String(wkt || '').match(/POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i);
  return m ? [Number(m[2]), Number(m[1])] : null;
}

// « EQ1570339 » → « gdacs-EQ-1570339 » (identifiant des alertes GDACS d'OGMA)
function gdacsRef(id) {
  const m = String(id || '').trim().toUpperCase().match(/^([A-Z]{2})\s*-?\s*(\d+)$/);
  return m ? `gdacs-${m[1]}-${m[2]}` : null;
}

const utc = s => (s ? new Date(String(s) + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')).toISOString() : null);

function normalize(a) {
  if (!a || !a.code) return null;
  const pt = parsePoint(a.centroid);
  return {
    id: 'cems-' + a.code,
    code: String(a.code),
    name: String(a.name || a.code).slice(0, 160),
    category: a.category || '',
    categoryFr: CATEGORY_FR[a.category] || a.category || '',
    type: CATEGORY_TYPE[a.category] || null,
    countries: Array.isArray(a.countries) ? a.countries.slice(0, 5) : [],
    lat: pt ? Math.round(pt[0] * 1000) / 1000 : null,
    lon: pt ? Math.round(pt[1] * 1000) / 1000 : null,
    eventTime: utc(a.eventTime),
    activationTime: utc(a.activationTime),
    closed: a.closed === true,
    gdacsRef: gdacsRef(a.gdacsId),
    products: Number(a.n_products) || 0,
    lastUpdate: a.lastUpdate || null,
    url: VIEWER + encodeURIComponent(a.code),
  };
}

function select(items, now = Date.now()) {
  const limit = now - RECENT_DAYS * 86400000;
  return (items || []).map(normalize).filter(a => a && (!a.closed || (a.activationTime && Date.parse(a.activationTime) >= limit)))
    .sort((x, y) => String(y.activationTime || '').localeCompare(String(x.activationTime || '')));
}

// ── Détail d'une activation ──────────────────────────────────────────────────
const SUB_FR = { Landslide: 'glissement de terrain', Mudflow: 'coulée de boue', Rockfall: 'chute de blocs', Subsidence: 'affaissement',
  'Riverine flood': 'crue de rivière', 'Flash flood': 'crue soudaine', 'Coastal flood': 'submersion marine', 'Urban flood': 'inondation urbaine',
  'Forest fire, wild fire': 'feu de forêt', 'Wildfire': 'feu de forêt', 'Tropical cyclone': 'cyclone tropical', 'Extra-tropical cyclone': 'tempête',
  'Storm': 'tempête', 'Earthquake': 'séisme', 'Tsunami': 'tsunami', 'Volcanic eruption': 'éruption volcanique', 'Explosion': 'explosion',
  'Industrial accident': 'accident industriel', 'Oil spill': 'marée noire', 'Drought': 'sécheresse', 'Snow avalanche': 'avalanche' };
const PRODUCT_FR = { FEP: 'première estimation', DEL: 'délimitation de la zone touchée', GRA: 'évaluation des dégâts', REF: 'carte de référence' };
// Statistiques des cartes → libellé français (les autres catégories, comme « Land use », sont ignorées)
const IMPACTS = [
  [/estimated population|population/i, 'Population touchée (estimation)', 'habitants'],
  [/built.?up|building|settlement/i, 'Bâtiments touchés', null],
  [/transportation|road|rail/i, 'Réseau de transport touché', null],
  [/facilit|infrastructure|utilit/i, 'Équipements et réseaux touchés', null],
  [/mudflow|debris/i, 'Coulée de boue', null],
  [/flood/i, 'Zone inondée', null],
  [/burnt|burned|fire/i, 'Surface brûlée', null],
  [/landslide|mass movement/i, 'Zone de glissement', null],
  [/maximum of all extents|total extent/i, 'Emprise totale de l’événement', null],
];
const UNIT_FR = { ha: 'ha', km: 'km', '': '', 'No.': '', 'no.': '', 'Nr': '' };

function extractDetail(r) {
  const [actCountry, actOrg] = String(r.activator || '').split('|').map(x => x.trim());
  const products = {}, impacts = {}, sensors = new Set();
  let lastImage = null;
  (r.aois || []).forEach(aoi => (aoi.products || []).forEach(p => {
    products[p.type] = (products[p.type] || 0) + 1;
    (p.images || []).forEach(im => { if (im.sensorName) sensors.add(im.sensorName); if (im.acquisitionTime && (!lastImage || im.acquisitionTime > lastImage)) lastImage = im.acquisitionTime; });
    Object.entries(p.stats || {}).forEach(([top, subs]) => {
      const name = String(top).replace(/\*+/g, '').trim();
      const rule = IMPACTS.find(([re]) => re.test(name));
      if (!rule || /land use/i.test(name)) return;
      Object.values(subs || {}).forEach(v => {
        const n = Number(v && v.affected);
        if (!Number.isFinite(n) || n <= 0) return;
        const unit = rule[2] || (v.unit in UNIT_FR ? UNIT_FR[v.unit] : String(v.unit || ''));
        const key = rule[1] + '|' + unit;
        // Plusieurs versions d'une même carte (suivi) : on garde la valeur la plus haute par zone, puis on additionne les zones
        impacts[key] = impacts[key] || { label: rule[1], unit, byAoi: {} };
        const k = String(aoi.number) + '|' + String(name) + '|' + JSON.stringify(v.unit);
        impacts[key].byAoi[k] = Math.max(impacts[key].byAoi[k] || 0, n);
      });
    });
  }));
  const order = IMPACTS.map(x => x[1]);
  const impactList = Object.values(impacts)
    .map(i => ({ label: i.label, unit: i.unit, value: Math.round(Object.values(i.byAoi).reduce((a, b) => a + b, 0) * 10) / 10 }))
    // Libellés précisés selon l'unité (surface bâtie en ha, réseaux en km)
    .map(i => (i.label === 'Bâtiments touchés' && i.unit === 'ha' ? { ...i, label: 'Zones bâties touchées' }
      : i.label === 'Équipements et réseaux touchés' && i.unit === 'km' ? { ...i, label: 'Réseaux touchés (longueur)' } : i))
    .sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label)).slice(0, 6);
  return {
    reason: String(r.reason || '').slice(0, 1500),
    subCategory: r.subCategory || '',
    subCategoryFr: SUB_FR[r.subCategory] || r.subCategory || '',
    activatorCountry: actCountry || '',
    activatorOrg: (actOrg || '').slice(0, 160),
    aois: (r.aois || []).map(a => a.name).filter(Boolean).slice(0, 8),
    nAois: (r.aois || []).length,
    products: Object.entries(products).map(([t, n]) => ({ type: t, label: PRODUCT_FR[t] || t, count: n })),
    impacts: impactList,
    sensors: [...sensors].slice(0, 4),
    lastImage: lastImage ? utc(lastImage) : null,
    reportLink: r.reportLink || null,
    charterUrl: r.charterUrl || null,
  };
}

// Motif traduit en français (2 phrases, factuel) — une seule fois par activation
let aiClient;
function getAi() {
  if (aiClient !== undefined) return aiClient;
  const key = (process.env.DEEPSEEK_API_KEY || '').trim().replace(/^=+/, '') || ((process.env.ANTHROPIC_API_KEY || '').trim() ? 'anthropic' : '');
  try { aiClient = key ? require('./ai-cost-control').createDeepSeekClient(require('openai'), key, 'copernicus') : null; } catch { aiClient = null; }
  return aiClient;
}
async function translateReason(text, ai = getAi()) {
  if (!text || !ai) return null;
  const c = await ai.chat.completions.create({
    model: 'deepseek-v4-flash', temperature: 0, max_tokens: 400,
    messages: [
      { role: 'system', content: 'Tu traduis pour des analystes militaires français. Réponds uniquement par le texte demandé.' },
      { role: 'user', content: 'Résume en français, en 2 phrases au plus (60 mots maximum), ton factuel, ce qui s’est passé et pourquoi la cartographie a été demandée. Garde les dates, lieux et chiffres.\n\n' + text },
    ],
  }, { timeout: 30000 });
  const out = String(c && c.choices && c.choices[0] && c.choices[0].message && c.choices[0].message.content || '').trim();
  return out ? out.slice(0, 600) : null;
}

async function enrich(activations, prev, fetchImpl, ai) {
  const details = {};
  let fetched = 0;
  for (const a of activations) {
    const old = prev && prev[a.code];
    if (old && old.lastUpdate === a.lastUpdate) { details[a.code] = old; continue; }
    if (fetched >= MAX_DETAILS_PER_RUN) { if (old) details[a.code] = old; continue; }
    fetched++;
    try {
      const res = await fetchImpl(DETAIL_API + '?code=' + encodeURIComponent(a.code), { headers: { 'User-Agent': 'OGMA/1.0 (veille OSINT)', Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      const r = (j.results || [])[0];
      if (!r) continue;
      const d = extractDetail(r);
      // Traduction réutilisée si le motif n'a pas changé
      d.reasonFr = old && old.reason === d.reason && old.reasonFr ? old.reasonFr : null;
      if (!d.reasonFr && d.reason) { try { d.reasonFr = await translateReason(d.reason, ai); } catch (e) { console.warn('[copernicus] traduction', a.code, e.message); } }
      d.lastUpdate = a.lastUpdate;
      details[a.code] = d;
    } catch (err) {
      console.warn('[copernicus] détail', a.code, err.message);
      if (old) details[a.code] = old;
    }
  }
  activations.forEach(a => { const d = details[a.code]; if (d) { const { lastUpdate, ...rest } = d; a.detail = rest; } });
  return { details, fetched };
}

function saveToDisk() {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); }
  catch (err) { console.warn('[copernicus] save failed:', err.message); }
}
try {
  const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  if (raw && raw.lastUpdate && Array.isArray(raw.activations)) cache = { ...raw, status: 'cached' };
} catch (_) {}

async function fetchCopernicus(fetchImpl = fetch, now = Date.now(), ai = getAi()) {
  if (isFetching) return cache;
  isFetching = true;
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetchImpl(`${API}?limit=${PAGE}`, { headers: { 'User-Agent': 'OGMA/1.0 (veille OSINT)', Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const activations = select(Array.isArray(j) ? j : j.results, now);
    const { details, fetched } = await enrich(activations, cache.details, fetchImpl, ai);
    cache = { activations, details, lastUpdate: new Date().toISOString(), status: 'ok' };
    if (fetched) console.log(`[copernicus] détail de ${fetched} activation(s) mis à jour`);
    saveToDisk();
    console.log(`[copernicus] ${activations.length} activations (${activations.filter(a => !a.closed).length} ouvertes, ${activations.filter(a => a.gdacsRef).length} liées à GDACS)`);
  } catch (err) {
    console.warn('[copernicus] fetch failed:', err.message);
    cache = { ...cache, status: cache.activations.length ? 'stale' : 'error' };
  } finally { clearTimeout(t); isFetching = false; }
  return cache;
}

// Instantané : les activations portent leur détail (a.detail) ; la table interne « details » reste sur le serveur
function getCache() { const { details, ...pub } = cache; return pub; }

module.exports = { fetchCopernicus, getCache, _normalize: normalize, _select: select, _gdacsRef: gdacsRef, _parsePoint: parsePoint, _extractDetail: extractDetail };
