'use strict';

const { updateHistory, purgeHistory, classifyActivity } = require('./airActivityDetector');
const { fetchSources, mergeTracksByHex }               = require('./airFetcher');
const trackHistory = require('./track-history');

// ── Sources globales /mil (retournent uniquement les militaires) ──────────
// adsb.fi : réseau finlandais, meilleure couverture Baltique / Est-Europe / bordure russe
const MIL_SOURCES = [
  // airplanes.live retiré le 20/12/2026 : l'API exige désormais une clé payante (25 $/mois au
  // minimum) et refusait nos appels (403) depuis au moins le 13/12. adsb.fi + adsb.lol suffisent.
  { name: 'adsb.fi',        url: 'https://opendata.adsb.fi/api/v2/mil' },
  // adsb.lol : réseau ouvert (ODbL), même format ; remplace airplanes.live qui refuse les serveurs (403)
  { name: 'adsb.lol',       url: 'https://api.adsb.lol/v2/mil' },
];

// ── Attribution OACI des adresses 24 bits par pays (blocs principaux) ─────
// Sert aux appareils déjà classés militaires par les sources /mil mais hors des plages
// militaires connues ci-dessous (Australie, Nouvelle-Zélande, Brésil, Japon, Belgique…).
const ICAO_COUNTRY_BLOCKS = [
  [0xA00000, 0xAFFFFF, 'USA'], [0xC00000, 0xC3FFFF, 'CAN'], [0x400000, 0x43FFFF, 'GBR'], [0x380000, 0x3BFFFF, 'FRA'],
  [0x3C0000, 0x3FFFFF, 'DEU'], [0x300000, 0x33FFFF, 'ITA'], [0x340000, 0x37FFFF, 'ESP'], [0x480000, 0x487FFF, 'NLD'],
  [0x488000, 0x48FFFF, 'POL'], [0x448000, 0x44FFFF, 'BEL'], [0x458000, 0x45FFFF, 'DNK'], [0x478000, 0x47FFFF, 'NOR'],
  [0x4A8000, 0x4AFFFF, 'SWE'], [0x460000, 0x467FFF, 'FIN'], [0x440000, 0x447FFF, 'AUT'], [0x4B0000, 0x4B7FFF, 'CHE'],
  [0x4B8000, 0x4BFFFF, 'TUR'], [0x468000, 0x46FFFF, 'GRC'], [0x490000, 0x497FFF, 'PRT'], [0x498000, 0x49FFFF, 'CZE'],
  [0x4A0000, 0x4A7FFF, 'ROU'], [0x470000, 0x477FFF, 'HUN'], [0x4CA000, 0x4CAFFF, 'IRL'], [0x450000, 0x457FFF, 'BGR'],
  [0x508000, 0x50FFFF, 'UKR'], [0x100000, 0x1FFFFF, 'RUS'], [0x7C0000, 0x7FFFFF, 'AUS'], [0xC80000, 0xC87FFF, 'NZL'],
  [0x840000, 0x87FFFF, 'JPN'], [0x718000, 0x71FFFF, 'KOR'], [0x780000, 0x7BFFFF, 'CHN'], [0x800000, 0x83FFFF, 'IND'],
  [0x738000, 0x73FFFF, 'ISR'], [0x730000, 0x737FFF, 'IRN'], [0x710000, 0x717FFF, 'SAU'], [0x896000, 0x896FFF, 'ARE'],
  [0x010000, 0x017FFF, 'EGY'], [0x008000, 0x00FFFF, 'ZAF'], [0xE40000, 0xE7FFFF, 'BRA'], [0xE00000, 0xE3FFFF, 'ARG'],
  [0xE80000, 0xE80FFF, 'CHL'], [0x0AC000, 0x0ACFFF, 'COL'], [0x0D0000, 0x0D7FFF, 'MEX'], [0x760000, 0x767FFF, 'PAK'],
  [0x768000, 0x76FFFF, 'SGP'], [0x8A0000, 0x8AFFFF, 'IDN'], [0x880000, 0x887FFF, 'THA'], [0x750000, 0x757FFF, 'MYS'],
  [0x758000, 0x75FFFF, 'PHL'], [0x06A000, 0x06A3FF, 'QAT'], [0x706000, 0x706FFF, 'KWT'], [0x740000, 0x747FFF, 'JOR'],
  [0x70C000, 0x70C3FF, 'OMN'], [0x020000, 0x027FFF, 'MAR'], [0x0A0000, 0x0A7FFF, 'DZA'], [0x064000, 0x064FFF, 'NGA'],
  [0x899000, 0x8993FF, 'TWN'],
];
function icaoCountry(icao24hex) {
  const h = parseInt(icao24hex, 16);
  if (!Number.isFinite(h)) return 'UNKNOWN';
  const b = ICAO_COUNTRY_BLOCKS.find(([lo, hi]) => h >= lo && h <= hi);
  return b ? b[2] : 'UNKNOWN';
}


const CACHE_MAX_AGE = 5  * 60 * 1000;
const TRAIL_MAX_PTS = 6;
const TRAIL_EXPIRE  = 40 * 60 * 1000;

// ── Plages ICAO hex des aviations militaires connues ─────────────────────
const MIL_HEX_RANGES = [
  // USA
  { lo: 0xADF7C8, hi: 0xAFFFFF, country: 'USA',  color: '#4a9eff' },
  { lo: 0xA00000, hi: 0xA0FFFF, country: 'USA',  color: '#4a9eff' },
  // UK
  { lo: 0x43C000, hi: 0x43FFFF, country: 'GBR',  color: '#60ddff' },
  // France
  { lo: 0x3B7000, hi: 0x3B9FFF, country: 'FRA',  color: '#5588ff' },
  // Germany
  { lo: 0x3C4000, hi: 0x3C5FFF, country: 'DEU',  color: '#aaddff' },
  // Canada
  { lo: 0xC03100, hi: 0xC03FFF, country: 'CAN',  color: '#88ddff' },
  // Australia
  { lo: 0x7C4200, hi: 0x7C42FF, country: 'AUS',  color: '#66ccff' },
  // Italy
  { lo: 0x3D0000, hi: 0x3D1FFF, country: 'ITA',  color: '#99bbff' },
  // Spain
  { lo: 0x34B000, hi: 0x34BFFF, country: 'ESP',  color: '#aabbff' },
  // Netherlands
  { lo: 0x480000, hi: 0x480FFF, country: 'NLD',  color: '#88ccff' },
  // Poland
  { lo: 0x489000, hi: 0x489FFF, country: 'POL',  color: '#8899ff' },
  // Russia (VKS / VMF) — deux blocs
  { lo: 0x100000, hi: 0x1FFFFF, country: 'RUS',  color: '#ff5555' },
  { lo: 0x1A0000, hi: 0x1AFFFF, country: 'RUS',  color: '#ff5555' },
  // China (PLAAF / PLAN)
  { lo: 0x780000, hi: 0x7BFFFF, country: 'CHN',  color: '#ff6644' },
  // Iran (IRIAF)
  { lo: 0x730000, hi: 0x737FFF, country: 'IRN',  color: '#ff9933' },
  { lo: 0x738000, hi: 0x73FFFF, country: 'IRN',  color: '#ff9933' },
  // North Korea (KPAAF)
  { lo: 0x2A0000, hi: 0x2A7FFF, country: 'PRK',  color: '#cc44ff' },
  // South Korea (ROKAF)
  { lo: 0x71C000, hi: 0x71CFFF, country: 'KOR',  color: '#ffbb55' },
  // Israel (IAF)
  { lo: 0x738000, hi: 0x738FFF, country: 'ISR',  color: '#ffcc55' },
  // Turkey (THK)
  { lo: 0x4B8000, hi: 0x4B8FFF, country: 'TUR',  color: '#ffaa44' },
  // Japan (JASDF / JMSDF)
  { lo: 0x840000, hi: 0x85FFFF, country: 'JPN',  color: '#ff9966' },
  // NATO AWACS
  { lo: 0x456000, hi: 0x456FFF, country: 'NATO', color: '#00ffcc' },
];

// Callsigns militaires connus
const MIL_CALLSIGN_RE = /^(RCH|SAM|REACH|DUKE|MAGMA|COBRA|VIPER|HAWK|NATO|BAF|GAF|IAF|NAVY|USAF|CNV|TOPGUN|JOLLY|SPAR|EVAC|JAKE|SWIFT|KING|VALOR|BOXER|ATLAS|BLADE|BONE|GHOST|LANCER|FURY|RAVEN|IRON|STEEL|BRONZE|SILVER|GOLD|EAGLE|FALCON|THUNDER|STORM|WOLF|BEAR|TIGER|SHARK|LION|BORT|CCCP|PLAAF|PLANAF|IRGC)\d*/i;

// Callsigns de compagnies CIVILES connues → exclusion explicite
// Evite les faux positifs sur les plages hex larges (Chine, Russie, Iran)
const CIVILIAN_CALLSIGN_RE = /^(CCA|CES|CSN|CHH|CXA|CSZ|CSC|CDG|DKH|HXA|CQH|GCR|OKA|EPA|AXM|JAL|ANA|KAL|AAR|JJA|TWB|ABL|MAS|SIA|PAL|CPA|EVA|MXA|THA|GIA|GAR|AIC|EIN|BAW|AFR|DLH|KLM|IBE|AZA|TAP|SAS|UAL|AAL|DAL|SWA|FFT|SKW|ASA|JBU|HAL|AFL|SBI|UTN|SVR|TYA|VKO|IRM|IRC|IRA|JST|QFA|VOZ|TGW)\d+/i;

// ── Trail ─────────────────────────────────────────────────────────────────
const trails = new Map();

function updateTrail(icao24, lon, lat) {
  const entry = trails.get(icao24) || { positions: [], lastSeen: 0 };
  entry.positions.push({ lon, lat, ts: Date.now() });
  if (entry.positions.length > TRAIL_MAX_PTS) entry.positions.shift();
  entry.lastSeen = Date.now();
  trails.set(icao24, entry);
}

function purgeTrails() {
  const cutoff = Date.now() - TRAIL_EXPIRE;
  for (const [id, e] of trails) if (e.lastSeen < cutoff) trails.delete(id);
}

// ── Détection militaire ───────────────────────────────────────────────────
function detectMilitary(icao24hex, callsign) {
  // Exclure les compagnies civiles connues avant toute détection hex
  if (callsign && CIVILIAN_CALLSIGN_RE.test(callsign.trim())) return null;

  const hex = parseInt(icao24hex, 16);
  for (const r of MIL_HEX_RANGES) {
    if (hex >= r.lo && hex <= r.hi) return { country: r.country, color: r.color };
  }
  if (callsign && MIL_CALLSIGN_RE.test(callsign.trim()))
    return { country: 'UNKNOWN', color: '#e8f4ff' };
  return null;
}

// ── Filtre strict pour les sources complémentaires (OpenSky) ─────────────
// Les plages hex nationales (Russie, Chine, Iran, Israël, Pologne, Turquie…) couvrent aussi
// l'aviation civile : sur 299 avions OpenSky (15/11), les 24 retenus étaient des vols de ligne
// (El Al, Enter Air, Pegasus, Air China Cargo…). airplanes.live / adsb.fi fournissent déjà une
// liste militaire ; pour OpenSky, on écarte en plus les indicatifs commerciaux et civils.
// Indicatif de vol commercial : 3 lettres OACI de compagnie + numéro (ELY2374, PGT58FU)
const COMMERCIAL_FLIGHT_RE = /^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/;
// Immatriculation civile américaine utilisée comme indicatif (N100RP)
const US_CIVIL_REG_RE = /^N\d{1,5}[A-Z]{0,2}$/;
// Codes OACI d'opérateurs militaires / d'État : gardés même au format « 3 lettres + numéro »
const MIL_OPERATOR_CODES = new Set(['RFF', 'RSD', 'CTM', 'FAF', 'FNY', 'RRR', 'IAM', 'AME', 'PLF', 'NAF', 'BAF', 'GAF', 'GNY',
  'HUF', 'CFC', 'ASY', 'IAF', 'CNV', 'RCH', 'SAM', 'PAT', 'CEF', 'SUI', 'SVF', 'DAF', 'NOW', 'FNF', 'HAF', 'LAF', 'ROF', 'BGF']);

function detectMilitaryStrict(icao24hex, callsign) {
  const cs = String(callsign || '').trim().toUpperCase();
  if (cs && MIL_CALLSIGN_RE.test(cs)) return detectMilitary(icao24hex, '') || { country: 'UNKNOWN', color: '#e8f4ff' };
  if (cs && COMMERCIAL_FLIGHT_RE.test(cs) && !MIL_OPERATOR_CODES.has(cs.slice(0, 3))) return null;
  if (cs && US_CIVIL_REG_RE.test(cs)) return null;
  return detectMilitary(icao24hex, cs);
}

// ── Normalise un objet ADS-B brut → format interne ───────────────────────
function normalizeAc(a) {
  if (Array.isArray(a)) {
    // Format OpenSky
    if (!a[5] || !a[6] || a[8]) return null;
    const icao24   = (a[0] || '').toLowerCase();
    const callsign = (a[1] || '').trim();
    const mil      = detectMilitary(icao24, callsign);
    if (!mil) return null;
    const lon = Number(a[5]), lat = Number(a[6]);
    const alt = a[7] != null ? Math.round(Number(a[7])) : null;
    return { id: icao24, callsign: callsign || icao24.toUpperCase(),
      country: mil.country, color: mil.color, lon, lat, alt,
      altFt: alt != null ? Math.round(alt * 3.281) : null,
      speed: a[9] != null ? Math.round(Number(a[9]) * 1.944) : null,
      track: a[10] != null ? Number(a[10]) : 0 };
  }

  // Format airplanes.live / adsb.fi / adsb.lol (points /mil : déjà classés militaires par l'agrégateur)
  if (a.lat == null || a.lon == null) return null;
  if (a.alt_baro === 'ground' || a.on_ground) return null;

  const icao24   = (a.hex || a.icao24 || '').toLowerCase().replace(/^~/, '');
  const callsign = (a.flight || a.callsign || a.r || '').trim();
  if (callsign && CIVILIAN_CALLSIGN_RE.test(callsign)) return null;
  // Hors plages connues : pays d'immatriculation d'après l'attribution OACI
  const mil      = detectMilitary(icao24, callsign) || { country: icaoCountry(icao24), color: '#e8f4ff' };

  const lon   = Number(a.lon);
  const lat   = Number(a.lat);
  const altFt = a.alt_baro != null && a.alt_baro !== 'ground'
    ? Math.round(Number(a.alt_baro)) : null;

  return { id: icao24, callsign: callsign || icao24.toUpperCase(),
    country: mil.country, color: mil.color, lon, lat,
    alt: altFt != null ? Math.round(altFt / 3.281) : null, altFt,
    speed: a.gs != null ? Math.round(Number(a.gs)) : null,
    track: a.track != null ? Number(a.track) : 0,
    type: (a.t || a.type || '').trim() };
}

// ── Fetch une URL avec timeout ────────────────────────────────────────────
async function fetchJson(name, url) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'WorldMonitor/1.0' },
    signal:  AbortSignal.timeout(12000),
  });
  if (resp.status === 429) throw new Error(`${name} 429`);
  if (!resp.ok) throw new Error(`${name} HTTP ${resp.status}`);
  return resp.json();
}

// ── Fetch source /mil globale ─────────────────────────────────────────────
async function fetchMilSource(src) {
  try {
    const data = await fetchJson(src.name, src.url);
    const ac   = data.ac || [];
    const out  = [];

    // Rejection counters
    const rej = { noPos: 0, onGround: 0, civilianCs: 0, noMilMatch: 0 };

    const noPosCountries = {};
    const noPosUnkHex   = [];
    for (const a of ac) {
      // Mirror normalizeAc rejection logic to count causes
      if (!Array.isArray(a)) {
        if (a.lat == null || a.lon == null) {
          rej.noPos++;
          // Track inferred country of positionless aircraft
          const icao24 = (a.hex || a.icao24 || '').toLowerCase().replace(/^~/, '');
          const hexVal = parseInt(icao24, 16);
          const range  = MIL_HEX_RANGES.find(r => hexVal >= r.lo && hexVal <= r.hi);
          const cty    = range ? range.country : 'UNK';
          noPosCountries[cty] = (noPosCountries[cty] || 0) + 1;
          if (!range) noPosUnkHex.push(icao24); // unknown hex range — log for investigation
          continue;
        }
        if (a.alt_baro === 'ground' || a.on_ground)  { rej.onGround++;   continue; }
        const icao24   = (a.hex || a.icao24 || '').toLowerCase().replace(/^~/, '');
        const callsign = (a.flight || a.callsign || a.r || '').trim();
        if (callsign && CIVILIAN_CALLSIGN_RE.test(callsign)) { rej.civilianCs++; continue; }
        const hexVal = parseInt(icao24, 16);
        const hexOk  = MIL_HEX_RANGES.some(r => hexVal >= r.lo && hexVal <= r.hi);
        const csOk   = callsign && MIL_CALLSIGN_RE.test(callsign);
        if (!hexOk && !csOk) rej.noMilMatch++;      // compté mais gardé : la source /mil l'a classé militaire
      }
      const n = normalizeAc(a);
      if (n) { updateTrail(n.id, n.lon, n.lat); out.push(n); }
    }
    const noPosStr = Object.entries(noPosCountries).sort((a,b)=>b[1]-a[1]).map(([c,n])=>`${c}=${n}`).join(' ');
    if (noPosUnkHex.length) console.log(`[mil-aircraft] ${src.name} UNK noPos hex: ${noPosUnkHex.join(' ')}`);


    // Country breakdown of accepted aircraft
    const byCountry = {};
    for (const n of out) byCountry[n.country] = (byCountry[n.country] || 0) + 1;
    const countryStr = Object.entries(byCountry)
      .sort((a, b) => b[1] - a[1])
      .map(([c, n]) => `${c}=${n}`)
      .join(' ');

    const hexMatches = out.filter(n => {
      const hex = parseInt(n.id, 16);
      return MIL_HEX_RANGES.some(r => hex >= r.lo && hex <= r.hi);
    }).length;
    const csMatches = out.filter(n => MIL_CALLSIGN_RE.test(n.callsign)).length;
    const withType  = out.filter(n => n.type).length;

    console.log(
      `[mil-aircraft] ${src.name} raw=${ac.length} accepted=${out.length}` +
      ` hex_match=${hexMatches} callsign_match=${csMatches} with_type=${withType}`
    );
    console.log(
      `[mil-aircraft] rejected: noPos=${rej.noPos} onGround=${rej.onGround}` +
      ` civilianCs=${rej.civilianCs} hors_plages_gardés=${rej.noMilMatch}` +
      (noPosStr ? ` noPos_countries: ${noPosStr}` : '')
    );
    if (countryStr) console.log(`[mil-aircraft] countries: ${countryStr}`);

    return out;
  } catch (e) {
    console.warn(`[mil-aircraft] ${src.name} failed: ${e.message}`);
    return [];
  }
}


// ── Cache ─────────────────────────────────────────────────────────────────
let cache = { aircraft: [], count: 0, lastUpdate: null };
let isFetching = false;

// ── Vérification de couverture à la disparition d'un avion (track-history.js) ──
// Quand un avion militaire disparaît entre deux passages, on regarde s'il y a des
// avions civils captés autour de sa dernière position (adsb.lol, rayon 40 NM ≈ 75 km,
// altitude comparable ou plus basse). Des civils captés → zone couverte → transpondeur
// probablement coupé ; aucun → hors couverture probable. Au plus 8 vérifications par
// passage, espacées d'1 s ; aucune si beaucoup de pistes disparaissent d'un coup
// (raté de notre collecte). AIR_COVERAGE_CHECK=off pour désactiver.
const COVERAGE_URL = 'https://api.adsb.lol/v2/lat/{lat}/lon/{lon}/dist/40';
let prevAc = new Map();

async function checkDisappeared(list) {
  const cur = new Set(list.map(a => a.id));
  const gone = [...prevAc.entries()].filter(([id]) => !cur.has(id));
  const prevSize = prevAc.size;
  prevAc = new Map(list.filter(a => a.lat != null && a.lon != null)
    .map(a => [a.id, { lat: a.lat, lon: a.lon, altFt: a.altFt ?? null }]));
  if (process.env.AIR_COVERAGE_CHECK === 'off' || !gone.length) return;
  if (prevSize && list.length < prevSize * 0.5) {
    console.log(`[mil-aircraft] couverture : ${gone.length} disparitions d'un coup, vérification ignorée (raté de collecte probable)`);
    return;
  }
  for (const [id, p] of gone.slice(0, 8)) {
    try {
      const url = COVERAGE_URL.replace('{lat}', p.lat.toFixed(3)).replace('{lon}', p.lon.toFixed(3));
      const j = await fetchJson('adsb.lol couverture', url);
      const civils = (j.ac || []).filter(x => x && x.hex && String(x.hex).toLowerCase() !== id
        && typeof x.alt_baro === 'number' && (p.altFt == null || x.alt_baro <= p.altFt + 5000)).length;
      const code = civils >= 2 ? 6 : civils === 0 ? 7 : 0;
      trackHistory.noteAirCoverage(id, code, civils);
      console.log(`[mil-aircraft] couverture hex=${id} : ${civils} avion(s) civil(s) autour → ${code === 6 ? 'transpondeur coupé probable' : code === 7 ? 'hors couverture probable' : 'indéterminé'}`);
    } catch (e) {
      console.warn('[mil-aircraft] couverture :', e.message);
    }
    await new Promise(r => setTimeout(r, 1100));
  }
}

// ── Fetch principal : toutes sources en parallèle + merge ─────────────────
async function fetchMilitary() {
  if (isFetching) return;
  if (cache.lastUpdate) {
    const age = Date.now() - new Date(cache.lastUpdate).getTime();
    if (age < CACHE_MAX_AGE) return;
  }

  isFetching = true;
  purgeTrails();
  purgeHistory();

  try {
    // ── Étape 1 : sources legacy /mil (airplanes.live + adsb.fi via fetchMilSource)
    //   → filtrage militaire strict par hex range + callsign
    const milResults = await Promise.all(MIL_SOURCES.map(fetchMilSource));
    const legacyMap  = new Map();
    for (const list of milResults) {
      for (const ac of list) {
        if (!legacyMap.has(ac.id)) legacyMap.set(ac.id, ac);
      }
    }

    // ── Étape 2 : sources supplémentaires via airFetcher (schéma { hex, flight, ... })
    //   → convertir vers format interne avant fusion
    const extraRaw    = await fetchSources();
    const extraMerged = mergeTracksByHex(extraRaw);

    // Convertir le schéma airFetcher → schéma military-aircraft (id, callsign, altFt…)
    // et filtrer par détection militaire pour ne pas injecter du trafic civil
    for (const t of extraMerged) {
      const icao24   = (t.hex  || '').toLowerCase();
      const callsign = (t.flight || '').trim();
      if (legacyMap.has(icao24)) continue;            // déjà présent via source legacy

      const mil = detectMilitaryStrict(icao24, callsign);   // sources complémentaires : filtre strict
      if (!mil && t.source !== 'airframes') continue;

      legacyMap.set(icao24, {
        id:       icao24,
        callsign: callsign || icao24.toUpperCase(),
        country:  mil?.country  || 'UNKNOWN',
        color:    mil?.color    || '#e8f4ff',
        lon:      t.lon,
        lat:      t.lat,
        altFt:    t.alt_baro,
        alt:      t.alt_baro != null ? Math.round(t.alt_baro / 3.281) : null,
        speed:    t.gs,
        track:    t.track || 0,
        type:     t.t || '',
      });
    }

    // ── Étape 3 : historique + classification activité
    const aircraft = Array.from(legacyMap.values()).map(ac => {
      updateHistory(ac);
      trackHistory.record('aircraft', ac.id, ac.lon, ac.lat, undefined, ac.altFt);   // historique 48 h (track-history.js)
      const { activity, activity_confidence } = classifyActivity(ac);
      if (activity) {
        console.log(
          `[mil-aircraft] ${activity} detected hex=${ac.id}` +
          ` type=${ac.type || '?'} confidence=${activity_confidence}`
        );
      }
      return {
        ...ac,
        trail:               (trails.get(ac.id)?.positions || []).map(p => [p.lon, p.lat]),
        activity,
        activity_confidence,
      };
    });

    // Log pays après déduplication (chiffres réels uniques)
    const byCountry = {};
    for (const ac of aircraft) byCountry[ac.country] = (byCountry[ac.country] || 0) + 1;
    const countryStr = Object.entries(byCountry)
      .sort((a, b) => b[1] - a[1])
      .map(([c, n]) => `${c}=${n}`)
      .join(' ');

    cache.aircraft   = aircraft;
    if (aircraft.length) {
      trackHistory.noteAirRun();
      checkDisappeared(aircraft).catch(e => console.warn('[mil-aircraft] couverture :', e.message));   // non bloquant
    }
    cache.count      = aircraft.length;
    cache.lastUpdate = new Date().toISOString();
    console.log(`[mil-aircraft] merged unique=${aircraft.length} countries: ${countryStr}`);
  } finally {
    isFetching = false;
  }
}

function getCache() { return cache; }
module.exports = { fetchMilitary, getCache, _detectMilitaryStrict: detectMilitaryStrict, _normalizeAc: normalizeAc, _icaoCountry: icaoCountry };
