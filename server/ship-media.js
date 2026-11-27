'use strict';
/**
 * ship-media.js — Photo d'un navire militaire, prête pour les postes sans Internet.
 *
 * MarineTraffic ne sert plus ses photos (erreur 522 depuis novembre 2026) et les postes
 * OGMA n'ont pas Internet : le serveur cherche la photo, la télécharge en petite taille
 * et la renvoie en base64. Le navigateur relais la dépose dans la liste SharePoint
 * media-cache, que tous les postes lisent hors ligne.
 *
 * Recherche, dans l'ordre :
 *   1. Wikidata par MMSI (propriété P587) → image Commons (P18) : correspondance exacte ;
 *   2. Wikipédia (en) par nom : préfixe naval (HMS, USS, FS…) cohérent avec le pavillon,
 *      ou préfixe déduit du pavillon pour un nom sans préfixe ; article au présent
 *      (« is a … », navire en service) et qui parle bien d'un navire.
 * Toujours fourni quand le pays est connu : le drapeau en base64 (repli hors ligne).
 * Cache : 30 jours si photo trouvée, 3 jours sinon.
 */

const { persistentCache } = require('./ai-cost-control');
const { ISO3_TO_2 } = require('./shipphotos');

const UA = 'OGMA-veille-OSINT/1.0 (https://github.com/bekri78/minitoring-cde)';
const THUMB = 320;                  // px : ~15-40 Ko en JPEG
const MAX_BYTES = 150 * 1024;
const OK_TTL = 30 * 86400000, MISS_TTL = 3 * 86400000;

const PREFIX_COUNTRY = { HMS:'GBR', HMAS:'AUS', HMCS:'CAN', HMNZS:'NZL', HNLMS:'NLD', USS:'USA', USNS:'USA', USCGC:'USA',
  NRP:'PRT', JS:'JPN', INS:'IND', KRI:'IDN', ROKS:'KOR', TCG:'TUR', HDMS:'DNK', HNOMS:'NOR', KNM:'NOR', HSWMS:'SWE',
  ESPS:'ESP', SPS:'ESP', ITS:'ITA', NAVE:'ITA', BNS:'BEL', FGS:'DEU', HS:'GRC', ARA:'ARG', BAP:'PER', CNS:'CHL', PNS:'PAK',
  RSS:'SGP', KD:'MYS', BRP:'PHL', ORP:'POL', ENS:'EST', FS:'FRA', LE:'IRL' };
// Pavillon → préfixes à essayer pour un nom AIS sans préfixe (ordre : le plus courant d'abord)
const COUNTRY_PREFIXES = {};
Object.keys(PREFIX_COUNTRY).forEach(p => { (COUNTRY_PREFIXES[PREFIX_COUNTRY[p]] = COUNTRY_PREFIXES[PREFIX_COUNTRY[p]] || []).push(p); });
COUNTRY_PREFIXES.FRA = ['FS'];  // Wikipédia (en) titre les bâtiments français « French frigate X » : FS seul en repli

const NAVAL = /\b(ship|frigate|destroyer|corvette|submarine|aircraft carrier|carrier|cruiser|patrol|vessel|minesweeper|minehunter|amphibious|landing|replenishment|tanker|oiler|icebreaker|survey|navy|naval|coast guard)\b/i;

let cache = null;
const getCache = () => (cache = cache || persistentCache('ship-media-v1', { ttl: OK_TTL, max: 5000 }));
const inflight = new Map();

const nameKey = s => String(s || '').toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

async function getJson(url, fetchImpl) {
  const r = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/sparql-results+json, application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// 1. Wikidata : MMSI exact
async function byMmsi(mmsi, fetchImpl) {
  if (!/^\d{9}$/.test(mmsi)) return null;
  const q = `SELECT ?item ?itemLabel ?image ?article WHERE { ?item wdt:P587 "${mmsi}" . OPTIONAL { ?item wdt:P18 ?image }
    OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> }
    SERVICE wikibase:label { bd:serviceParam wikibase:language "en,fr". } } LIMIT 5`;
  const j = await getJson('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q), fetchImpl);
  const row = ((j.results && j.results.bindings) || []).find(b => b.image && b.image.value);
  if (!row) return null;
  return {
    src: row.image.value.replace(/^http:/, 'https:') + '?width=' + THUMB,
    title: row.itemLabel && !/^Q\d+$/.test(row.itemLabel.value) ? row.itemLabel.value : '',   // sans libellé : Wikidata renvoie l'identifiant
    link: row.article ? row.article.value : (row.item ? row.item.value : ''),
    source: 'wikidata',
  };
}

// 2. Wikipédia : nom (avec préfixe naval)
async function byName(name, country, fetchImpl) {
  const raw = String(name || '').trim().toUpperCase();
  if (raw.length < 3) return null;
  const cty = String(country || '').toUpperCase();
  const m = /^([A-Z]+)\s+(.+)$/.exec(raw);
  let candidates = [];
  if (m && PREFIX_COUNTRY[m[1]]) {
    if (cty && cty !== 'MIL' && cty !== 'UNKNOWN' && PREFIX_COUNTRY[m[1]] !== cty) return null;
    candidates = [raw];
  } else if (COUNTRY_PREFIXES[cty]) {
    candidates = COUNTRY_PREFIXES[cty].slice(0, 2).map(p => p + ' ' + raw);
  }
  for (const cand of candidates) {
    const key = nameKey(cand);
    const url = 'https://en.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrlimit=5'
      + '&gsrsearch=' + encodeURIComponent('intitle:"' + cand + '"')
      + '&prop=pageimages|pageprops|extracts&ppprop=disambiguation&piprop=thumbnail&pithumbsize=' + THUMB
      + '&exintro=1&explaintext=1&exsentences=2&exlimit=5';
    const j = await getJson(url, fetchImpl);
    const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
    pages.sort((a, b) => a.index - b.index);
    const p = pages.find(pg => nameKey(pg.title) === key && pg.thumbnail
      && !(pg.pageprops && 'disambiguation' in pg.pageprops)
      && /\bis an? /.test(pg.extract || '') && NAVAL.test(pg.extract || ''));
    if (p) return { src: p.thumbnail.source, title: p.title, link: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(p.title.replace(/ /g, '_')), source: 'wikipedia' };
  }
  return null;
}

async function toDataUrl(src, fetchImpl) {
  const r = await fetchImpl(src, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('image HTTP ' + r.status);
  const ct = (r.headers.get('content-type') || '').split(';')[0].trim();
  if (!/^image\/(jpeg|png|gif|webp)$/.test(ct)) throw new Error('type ' + ct);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('image trop lourde (' + Math.round(buf.length / 1024) + ' Ko)');
  return 'data:' + ct + ';base64,' + buf.toString('base64');
}

async function flagDataUrl(country, fetchImpl) {
  const iso2 = ISO3_TO_2[String(country || '').toUpperCase()];
  if (!iso2) return null;
  try { return await toDataUrl(`https://flagcdn.com/w80/${iso2}.png`, fetchImpl); } catch { return null; }
}

/**
 * { ok, mmsi, b64, src, title, link, source, flagB64 } — ok=false si aucune photo
 * (flagB64 éventuellement fourni). Ne lève jamais.
 */
async function resolve(mmsi, name, country, fetchImpl = fetch) {
  mmsi = String(mmsi || '').trim();
  if (!mmsi) return { ok: false, error: 'mmsi requis' };
  const c = getCache();
  const hit = c.get(mmsi);
  if (hit && (hit.ok || Date.now() - hit.at < MISS_TTL)) return hit;
  if (inflight.has(mmsi)) return inflight.get(mmsi);
  const job = (async () => {
    let found = null, error = null;
    try { found = await byMmsi(mmsi, fetchImpl); } catch (e) { error = 'wikidata : ' + e.message; }
    if (!found) { try { found = await byName(name, country, fetchImpl); } catch (e) { error = 'wikipedia : ' + e.message; } }
    let b64 = null;
    if (found) { try { b64 = await toDataUrl(found.src, fetchImpl); } catch (e) { error = 'image : ' + e.message; } }
    const out = b64
      ? { ok: true, mmsi, b64, src: found.src, title: found.title || String(name || '').trim(), link: found.link, source: found.source, flagB64: null, at: Date.now() }
      : { ok: false, mmsi, flagB64: await flagDataUrl(country, fetchImpl), at: Date.now() };
    // Erreur réseau ou image illisible (et non simple absence de photo) : pas de cache, on réessaiera
    if (b64 || !error) c.set(mmsi, out);
    if (error) console.warn('[ship-media]', mmsi, error);
    return out;
  })();
  inflight.set(mmsi, job);
  try { return await job; } finally { inflight.delete(mmsi); }
}

module.exports = { resolve, byMmsi, byName, _reset: () => { cache = null; inflight.clear(); } };
