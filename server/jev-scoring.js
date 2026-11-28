'use strict';
/**
 * jev-scoring.js — Score expliqué Jev (TypeSafe) rattaché aux événements GDELT.
 *
 * Haiku reste le filtre (garder / écarter, traduction, note). Jev complète :
 * pour chaque événement gardé, il donne un score 0-100 détaillé en 5 critères,
 * des probabilités de pertinence, et repère les analyses / tribunes (étiquette ANALYSE).
 * Questions, seuils et poids : jev-shadow.js (validés par les essais du 27/11).
 *
 * Champ ajouté à l'événement (compact, car il part dans l'instantané SharePoint) :
 *   e.jev = {
 *     v: 2, score: 0-100, raw: score brut,
 *     d: 'keep' | 'analysis' | 'uncertain' | 'discard',   // avis de Jev (indicatif)
 *     cat: catégorie Jev,
 *     p: [pertinence, acteur armé/étatique, fait réel, portée internationale],  // 0-1
 *     c: [[niveau 0-4, points, confiance 0-1] × 10]  // ordre : CRITERIA (v: 2)
 *   }
 *   e.analysis = true  si Jev y voit une analyse / tribune plutôt qu'un fait.
 *
 * Sans clé TYPESAFE_API_KEY, ou JEV_SCORING=off, ou en cas d'erreur : les
 * événements passent sans champ jev (aucun blocage du flux).
 * Garde-fous : cache 3 jours par id, JEV_MAX_PER_RUN (400), JEV_DAILY_USD (0,40 $/jour).
 */

const fs = require('fs');
const path = require('path');
const jev = require('./jev-shadow');
const { persistentCache } = require('./ai-cost-control');

// Ordre de e.jev.c (v: 2). Ne pas réordonner : le front (ogma-jev.js) lit par position.
const CRITERIA = ['military_intensity', 'casualties', 'weapons', 'targets', 'escalation', 'novelty', 'extent',
  'strategic_sensitivity', 'international_involvement', 'french_european_interests'];
const P_KEYS = ['security_relevant', 'armed_or_state_actor', 'real_event', 'international_scope'];
const MAX_PER_RUN = Number(process.env.JEV_MAX_PER_RUN || 400);
const DAILY_USD = Number(process.env.JEV_DAILY_USD || 0.40);   // GDELT + Google News, 10 critères : ≈ 0,15-0,25 $/jour attendus
const CONCURRENCY = Number(process.env.JEV_CONCURRENCY || 4);
const PRICE_PER_MTOK = 0.042;

let cache = null;
const getCache = () => (cache = cache || persistentCache('jev-score-v3', { ttl: 3 * 86400000, max: 20000 }));

// ── Budget journalier (persistant sur le volume) ──
const spendFile = () => path.join(process.env.CACHE_DIR || '/data', 'jev-spend.json');
const utcDay = () => new Date().toISOString().slice(0, 10);
let spend = null;
function getSpend() {
  if (!spend) { try { spend = JSON.parse(fs.readFileSync(spendFile(), 'utf8')); } catch { spend = null; } }
  if (!spend || spend.day !== utcDay()) spend = { day: utcDay(), usd: 0, calls: 0 };
  return spend;
}
function addSpend(tokens) {
  const s = getSpend();
  s.usd += tokens * PRICE_PER_MTOK / 1e6; s.calls++;
  try { fs.mkdirSync(path.dirname(spendFile()), { recursive: true }); fs.writeFileSync(spendFile(), JSON.stringify(s)); } catch { /* journal seul */ }
}

function enabled() {
  return Boolean((process.env.TYPESAFE_API_KEY || '').trim()) && String(process.env.JEV_SCORING || '').toLowerCase() !== 'off';
}

const r2 = v => (typeof v === 'number' ? Math.round(v * 100) / 100 : null);

// Réponse Jev → champ compact
function compact(decided, model) {
  return {
    v: 2,
    m: model || jev.MODEL,
    score: decided.score,
    raw: decided.scoreRaw,
    d: decided.decision,
    cat: decided.category,
    p: P_KEYS.map(k => r2(decided.p[k])),
    c: CRITERIA.map(k => {
      const x = decided.parts[k];
      return x ? [x.level, x.points, r2(x.confidence)] : null;
    }),
  };
}

function apply(e, j) {
  if (!j) return e;
  e.jev = j;
  if (j.d === 'analysis') e.analysis = true;
  return e;
}

/**
 * Ajoute e.jev aux événements (modifie et renvoie le tableau). N'échoue jamais.
 */
async function attach(events, fetchImpl = fetch) {
  if (!Array.isArray(events) || !events.length || !enabled()) return events;
  const c = getCache();
  const todo = [];
  let hits = 0;
  for (const e of events) {
    const id = e && e.id != null ? String(e.id) : '';
    if (!id) continue;
    const cached = c.get(id);
    if (cached) { apply(e, cached); hits++; } else todo.push(e);
  }
  const batch = todo.slice(0, MAX_PER_RUN);
  let done = 0, errors = 0, stopped = false;
  for (let i = 0; i < batch.length; i += CONCURRENCY) {
    if (getSpend().usd >= DAILY_USD) { stopped = true; break; }
    await Promise.all(batch.slice(i, i + CONCURRENCY).map(async e => {
      try {
        const r = await jev.callJev(jev.buildState(e), fetchImpl);
        addSpend(Number(r.usage && r.usage.input_tokens) || 0);
        const j = compact(jev.decide(r.answers || {}), r.model);
        c.set(String(e.id), j);
        apply(e, j);
        done++;
      } catch (err) {
        errors++;
        if (errors <= 3) console.warn('[jev-score] appel échoué :', String(err.message || err).slice(0, 160));
      }
    }));
  }
  const s = getSpend();
  console.log(`[jev-score] ${done} notés, ${hits} en cache, ${todo.length - batch.length} reportés, ${errors} erreurs` +
    (stopped ? ' — plafond journalier atteint' : '') + ` · ${s.usd.toFixed(4)} $ aujourd'hui`);
  return events;
}

// ── Retrait du bruit (décision du 28/11) ─────────────────────────────────────
// Retiré : avis Jev « discard » (pertinence < 0,3). Jamais retiré : sans score Jev
// (panne, plafond), « à vérifier », analyses, et les articles du thème spatial (calque
// Spatial d'OGMA). JEV_DROP=off désactive. Chaque retrait est listé pour contrôle
// (3 derniers jours) : GET /api/admin/jev-dropped.
const droppedFile = () => path.join(process.env.CACHE_DIR || '/data', 'jev-dropped.json');
let dropped = null;
function getDropped() {
  if (!dropped) { try { dropped = JSON.parse(fs.readFileSync(droppedFile(), 'utf8')); } catch { dropped = {}; } }
  const keep = new Set([0, 1, 2].map(d => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10)));
  Object.keys(dropped).forEach(d => { if (!keep.has(d)) delete dropped[d]; });
  return dropped;
}
let dropTimer = null;
function noteDropped(e, flow) {
  const day = utcDay(), d = getDropped();
  const list = (d[day] = d[day] || []);
  const id = String(e.id);
  if (list.some(x => x.id === id)) return false;
  list.push({ id, flow, at: Date.now(), title: e.titleFr || e.title || '', source: e.source || e.domain || '',
    url: e.url || null, p: e.jev.p[0], score: e.jev.score });
  if (!dropTimer) dropTimer = setTimeout(() => { dropTimer = null;
    try { fs.writeFileSync(droppedFile(), JSON.stringify(getDropped())); } catch { /* journal seul */ } }, 1000);
  if (dropTimer.unref) dropTimer.unref();
  return true;
}
function isNoise(e) {
  if (String(process.env.JEV_DROP || '').toLowerCase() === 'off') return false;
  if (!e || !e.jev || e.jev.d !== 'discard') return false;
  // Thème spatial de Google News (« spatial ») : calque Spatial d'OGMA, jamais retiré
  if (String(e.id || '').startsWith('gnews-') && (e.domain === 'spatial' || e.domain === 'space')) return false;
  return true;
}
/** Retire le bruit d'une liste (ne modifie pas la liste d'origine) ; flow = 'gdelt' | 'news'. */
function dropNoise(events, flow) {
  if (!Array.isArray(events)) return events;
  let fresh = 0;
  const out = events.filter(e => { if (!isNoise(e)) return true; if (noteDropped(e, flow)) fresh++; return false; });
  // Journal seulement pour les nouveaux retraits (la liste des actualités est relue à chaque instantané)
  if (fresh) console.log(`[jev-score] ${flow} : ${fresh} nouveaux retirés comme bruit (${events.length - out.length} au total)`);
  return out;
}
function droppedReport() { return getDropped(); }
function droppedHtml(d) {
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const days = Object.keys(d).sort().reverse();
  return '<!doctype html><meta charset="utf-8"><title>OGMA — retirés par Jev</title><style>body{font:13px sans-serif;background:#0a0f16;color:#c8d8e8;margin:20px}'
    + 'table{border-collapse:collapse;width:100%;margin-bottom:24px}td,th{border:1px solid #1a2a3a;padding:5px;text-align:left}a{color:#00d4ff}small{color:#7a9aaa}</style>'
    + '<h2>Événements retirés comme bruit par Jev</h2><p>Retirés : avis « hors périmètre » (pertinence &lt; 30 %). Jamais retirés : à vérifier, analyses, spatial, événements sans score.</p>'
    + days.map(day => '<h3>' + day + ' — ' + d[day].length + ' retirés</h3><table><tr><th>Flux</th><th>Titre</th><th>Source</th><th>Pertinence</th></tr>'
      + d[day].slice().reverse().map(x => '<tr><td>' + (x.flow === 'news' ? 'actualité' : 'GDELT') + '</td><td>' + (x.url ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(x.title) + '</a>' : esc(x.title))
        + '</td><td><small>' + esc(x.source) + '</small></td><td>' + Math.round((x.p || 0) * 100) + ' %</td></tr>').join('') + '</table>').join('');
}

module.exports = {
  attach, enabled, compact, CRITERIA, P_KEYS, isNoise, dropNoise, droppedReport, droppedHtml,
  _reset: () => { cache = null; spend = null; dropped = null; try { fs.unlinkSync(spendFile()); } catch { /* absent */ } try { fs.unlinkSync(droppedFile()); } catch { /* absent */ } },
};
