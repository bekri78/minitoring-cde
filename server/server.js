'use strict';

const express = require('express');
const cors    = require('cors');
const cron    = require('node-cron');
const fs      = require('fs');
const path    = require('path');
const { fetchAll: fetchLaunches, getCache: getLaunchCache } = require('./launches');
const { fetchDecay, getCache: getDecayCache, fetchTip, getTipCache } = require('./spacetrack');
const { fetchQuakes, getCache: getQuakeCache }                       = require('./earthquakes');
const { fetchGdacs, getCache: getGdacsCache }                        = require('./gdacs');
const { fetchFirms, getCache: getFirmsCache }                        = require('./firms');
const { fetchGnss, getCache: getGnssCache }                          = require('./gnss');
const { fetchReliefWeb, getCache: getReliefWebCache }                = require('./reliefweb');
const { fetchCopernicus, getCache: getCopernicusCache }              = require('./copernicus');
const { fetchSpaceWeather, getCache: getSwCache }                    = require('./spaceweather');
const { fetchMilitary, getCache: getMilCache }                       = require('./military-aircraft');
const { startMilitaryShips, getCache: getShipCache }                 = require('./military-ships');
const { runPipeline }                                                = require('./pipeline');
const { fetchAircraftPhoto }                                         = require('./planespotters');
const { fetchShipPhoto }                                             = require('./shipphotos');
const { attachNearbyEvents }                                         = require('./proximity');
const { refreshSignals, getSignalsCache, isStale }                   = require('./signals');
const { normalizeTitleWithGemini }                                   = require('./gemini-normalizer');
const { fetchSignalMarkers, getCache: getSignalMarkersCache }        = require('./signalMarkers');
const { fetchWorldEvents, getCache: getWorldEventsCache }            = require('./worldEvents');
const { getMaritimeEvents, getMaritimeAnomalies, getNavalActivity }  = require('./maritime-osint');
const { fetchMaritimeAnomalies }                                     = require('./maritime-anomalies');
const { getAviationEvents, refreshOpenSkyCache }                     = require('./aviation-osint');
const { runOpenSkyDiagnostics }                                        = require('./opensky-diagnostics');
const { getSpatialEvents }                                           = require('./spatial-osint');
const { fetchGoogleNewsEvents, getCache: getNewsCache, getNewsEventsForMap } = require('./google-news-rss');
const { fetchTodayEvents: fetchTodayEventsFromFiles, isCameoFallbackTitle, purgeSnapshot } = require('./gdelt-files');
const { enrichEvents }                                                       = require('./enrich');
const { createSnapshotHandler }                                              = require('./sharepoint-snapshot');
const { computeRuptures, loadBaselineCounts, computeConvergences }           = require('./insights');
const { collectLeads, createArchiveHandler }                                 = require('./archive');

const app      = express();
const PORT     = process.env.PORT || 3000;
const CACHE_DIR = process.env.CACHE_DIR || '/data';

app.use(cors());

// ── Relais OpenSky (GitHub Actions) ─────────────────────────────────────────
// OpenSky bloque les adresses de Railway : le workflow opensky-relay.yml récupère les
// données depuis GitHub et les envoie ici (clé partagée OPENSKY_INGEST_KEY, jamais journalisée).
// Déclaré avant express.json() global (limité à 100 Ko) : un envoi pèse ~1 Mo.
const openskyRelay = require('./opensky-relay-store');
app.post('/api/ingest/opensky', express.json({ limit: '15mb' }), (req, res) => {
  const expected = String(process.env.OPENSKY_INGEST_KEY || '');
  if (!expected) return res.status(503).json({ error: 'OPENSKY_INGEST_KEY non configurée sur le serveur' });
  const got = Buffer.from(String(req.get('x-ingest-key') || ''));
  const want = Buffer.from(expected);
  if (got.length !== want.length || !require('crypto').timingSafeEqual(got, want)) return res.status(401).json({ error: 'clé invalide' });
  try {
    const summary = openskyRelay.ingest(req.body);
    console.log('[opensky-relais] reçu ' + JSON.stringify(summary));
    refreshOpenSkyCache().catch(err => console.warn('[opensky-relais] cache :', err.message));
    res.json({ ok: true, ...summary });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.use(express.json());

// ── État en mémoire ───────────────────────────────────────────────────────
let cache = {
  events:     [],
  lastUpdate: null,
  date:       null,
  status:     'initializing'
};
let isRefreshing = false;

// ── Persistance disque ────────────────────────────────────────────────────
function diskCachePath(date) {
  return path.join(CACHE_DIR, `events-${date}.json`);
}

function saveToDisk(date, events, lastUpdate) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(diskCachePath(date), JSON.stringify({ events, lastUpdate }));
    console.log(`[disk] saved ${events.length} events for ${date}`);
  } catch (err) {
    console.warn('[disk] save failed:', err.message);
  }
}

function loadFromDisk(date) {
  try {
    const data = JSON.parse(fs.readFileSync(diskCachePath(date), 'utf8'));
    if (data?.events?.length) {
      console.log(`[disk] loaded ${data.events.length} events for ${date}`);
      return data;
    }
  } catch (_) {}
  return null;
}

async function fetchTodayEvents(options = {}) {
  return fetchTodayEventsFromFiles(options);
}

// enrichEvents importé depuis ./enrich — filtre gpt-4o avec quotas régionaux


// Refresh events feed
const REFRESH_INTERVAL_MS = 25 * 60 * 1000; // 25min (cron toutes les 30min)

async function refresh(force = false) {
  if (isRefreshing) {
    console.log('[refresh] skipped — already in progress');
    return;
  }

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  // Skip si le dernier enrichissement date de moins d'1h (sauf force)
  if (!force && cache.status === 'ok' && cache.lastUpdate) {
    const age = Date.now() - new Date(cache.lastUpdate).getTime();
    if (age < REFRESH_INTERVAL_MS) {
      console.log(`[refresh] skipped — last enrichment ${Math.round(age / 60000)}min ago`);
      return;
    }
  }

  isRefreshing = true;

  // Charger depuis le disque si disponible (évite l'enrichissement IA au restart)
  if (!force) {
    const disk = loadFromDisk(today);
    if (disk && disk.lastUpdate) {
      const age = Date.now() - new Date(disk.lastUpdate).getTime();
      if (age < REFRESH_INTERVAL_MS) {
        const clean = disk.events.filter(e => !isCameoFallbackTitle(e.title));
        const removed = disk.events.length - clean.length;
        if (removed > 0) saveToDisk(today, clean, disk.lastUpdate);
        cache.events     = clean;
        cache.lastUpdate = disk.lastUpdate;
        cache.date       = today;
        cache.status     = 'ok';
        isRefreshing     = false;
        console.log(`[refresh] restored from disk — ${clean.length} events (${Math.round(age / 60000)}min old, ${removed} CAMEO deleted)`);
        // Rafraîchir les signals si périmés (ils ont leur propre cache disque)
        if (isStale()) refreshSignals(disk.events).catch(err => console.error('[signals]', err.message));
        return;
      }
    }
  }

  // Pré-peupler le cache depuis le disque même si trop vieux — la carte reste visible pendant le refresh
  if (!cache.events.length) {
    const disk = loadFromDisk(today);
    if (disk?.events?.length) {
      const clean = disk.events.filter(e => !isCameoFallbackTitle(e.title));
      const removed = disk.events.length - clean.length;
      cache.events = clean;
      cache.date   = today;
      if (removed > 0) saveToDisk(today, clean, disk.lastUpdate);
      console.log(`[refresh] pre-populated ${clean.length} events from disk (${removed} CAMEO deleted)`);
    }
  }

  console.log('[refresh] starting...');
  cache.status = 'refreshing';

  try {
    const raw = await fetchTodayEvents({ forceReprocess: force });
    const events = await enrichEvents(raw);
    cache.events     = events;
    cache.lastUpdate = new Date().toISOString();
    cache.date       = today;
    cache.status     = 'ok';
    saveToDisk(today, events, cache.lastUpdate);
    console.log(`[refresh] done — ${events.length} events`);
    // Lancer la synthèse Groq en arrière-plan (pas besoin d'attendre)
    refreshSignals(events).catch(err => console.error('[signals]', err.message));
  } catch (err) {
    cache.status = 'error';
    console.error('[refresh] failed:', err.message);
  } finally {
    isRefreshing = false;
  }
}

// ── Endpoints ─────────────────────────────────────────────────────────────
app.get('/events', (req, res) => {
  res.json({
    events:     cache.events,
    count:      cache.events.length,
    lastUpdate: cache.lastUpdate,
    date:       cache.date,
    status:     cache.status
  });
});

app.post('/translate-title', async (req, res) => {
  try {
    const translated = await normalizeTitleWithGemini(req.body || {});
    res.json(translated);
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message || 'translation_failed',
    });
  }
});

app.get('/decay', (req, res) => {
  const c = getDecayCache();
  res.json({
    objects:    c.objects,
    count:      c.objects.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

app.get('/tip', (req, res) => {
  const c = getTipCache();
  res.json({
    objects:    c.objects,
    count:      c.objects.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

app.get('/launches', (req, res) => {
  const c = getLaunchCache();
  res.json({
    launches:   c.launches,
    previous:   c.previous,
    events:     c.events,
    pads:       c.pads,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

// ── Historique — résumé par jour ──────────────────────────────────────────
app.get('/history', (req, res) => {
  try {
    const files = fs.readdirSync(CACHE_DIR)
      .filter(f => /^events-\d{8}\.json$/.test(f))
      .sort();

    const history = files.map(file => {
      try {
        const raw    = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'));
        const events = raw.events || [];
        const categories = {};
        const severities  = {};
        for (const e of events) {
          const cat = e.category || 'incident';
          const sev = e.severity || 'LOW';
          categories[cat] = (categories[cat] || 0) + 1;
          severities[sev]  = (severities[sev]  || 0) + 1;
        }
        return {
          date:       file.replace('events-', '').replace('.json', ''),
          count:      events.length,
          lastUpdate: raw.lastUpdate || null,
          categories,
          severities,
        };
      } catch {
        return null;
      }
    }).filter(Boolean);

    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/earthquakes', (req, res) => {
  const c = getQuakeCache();
  res.json({
    quakes:     c.quakes,
    count:      c.quakes.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

app.get('/spaceweather', (req, res) => {
  const c = getSwCache();
  res.json({
    kp:         c.kp,
    scales:     c.scales,
    alerts:     c.alerts,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

app.get('/military-aircraft', (req, res) => {
  const c = getMilCache();
  res.json({
    aircraft:   c.aircraft,
    count:      c.count,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

// ── Avions militaires enrichis avec activité détectée ─────────────────────
app.get('/api/aircraft/military', (req, res) => {
  const c = getMilCache();
  const aircraft = (c.aircraft || []).map(ac => ({
    hex:                  ac.id,
    flight:               ac.callsign,
    lat:                  ac.lat,
    lon:                  ac.lon,
    alt_baro:             ac.altFt,
    gs:                   ac.speed,
    track:                ac.track,
    t:                    ac.type,
    activity:             ac.activity             ?? null,
    activity_confidence:  ac.activity_confidence  ?? 0,
  }));
  res.json({
    aircraft,
    count:      aircraft.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

app.get('/military-ships', (req, res) => {
  const c = getShipCache();
  res.json(c);
});

function publicApiKey() {
  return String(process.env.PUBLIC_API_KEY || process.env.SHAREPOINT_API_KEY || '').trim();
}

function readPublicApiKey(req) {
  return String(
    req.get('x-api-key') ||
    req.get('authorization')?.replace(/^Bearer\s+/i, '') ||
    req.query.code ||
    req.query.key ||
    req.query.apiKey ||
    req.query.token ||
    ''
  ).trim();
}

function requirePublicApiKey(req, res, next) {
  const expected = publicApiKey();
  if (!expected) {
    return res.status(503).json({ error: 'public_api_key_not_configured' });
  }
  if (readPublicApiKey(req) !== expected) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Contrôle qualité : échantillon quotidien des décisions de l'IA (ai-samples.js)
app.get('/api/admin/ai-samples', requirePublicApiKey, (req, res) => {
  const samples = require('./ai-samples');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : undefined;
  const s = samples.get(day);
  if (req.query.format === 'json') return res.json(s);
  res.set('Content-Type', 'text/html; charset=utf-8').send(samples.html(s));
});

// Contrôle du retrait du bruit par Jev (jev-scoring.js) : 3 derniers jours
app.get('/api/admin/jev-dropped', requirePublicApiKey, (req, res) => {
  const j = require('./jev-scoring');
  const d = j.droppedReport();
  if (req.query.format === 'json') return res.json(d);
  res.set('Content-Type', 'text/html; charset=utf-8').send(j.droppedHtml(d));
});

// Essai Jev (TypeSafe) vs Haiku sur le filtre GDELT (jev-shadow.js)
app.get('/api/admin/jev-shadow', requirePublicApiKey, (req, res) => {
  const jev = require('./jev-shadow');
  const r = jev.report();
  if (req.query.format === 'json') return res.json(r);
  res.set('Content-Type', 'text/html; charset=utf-8').send(jev.html(r));
});

function publicEnvelope(type, data, meta = {}) {
  const list = Array.isArray(data) ? data : null;
  return {
    version:     1,
    type,
    generatedAt: new Date().toISOString(),
    count:       list ? list.length : undefined,
    ...meta,
    data,
  };
}

function readLimit(req, fallback, max) {
  const n = Number(req.query.limit || fallback);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

const publicRouter = express.Router();
publicRouter.use(requirePublicApiKey);

publicRouter.get('/osint', (req, res) => {
  const limit = readLimit(req, cache.events.length || 600, 1000);
  res.json(publicEnvelope('osint', cache.events.slice(0, limit), {
    lastUpdate: cache.lastUpdate,
    date:       cache.date,
    status:     cache.status,
  }));
});

publicRouter.get('/aircraft', (req, res) => {
  const c = getMilCache();
  const limit = readLimit(req, c.aircraft?.length || c.count || 500, 1000);
  const aircraft = (c.aircraft || []).slice(0, limit);
  res.json(publicEnvelope('aircraft', aircraft, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

// Photo d'un navire en base64 pour la liste SharePoint media-cache (postes sans Internet) — ship-media.js
publicRouter.get('/ships/photo', async (req, res) => {
  const mmsi = String(req.query.mmsi || '').trim();
  if (!/^\d{6,9}$/.test(mmsi)) return res.status(400).json({ ok: false, error: 'mmsi invalide' });
  const r = await require('./ship-media').resolve(mmsi, String(req.query.name || '').slice(0, 80), String(req.query.country || '').slice(0, 8));
  const { at, ...out } = r;
  res.set('Cache-Control', 'public, max-age=86400').json(out);
});

// Historique des positions (track-history.js) : navires 5 jours, avions 48 h
//   ?kind=ship|aircraft&id=…  → trajet complet d'une piste
//   sans id                   → tous les trajets simplifiés (fichier SharePoint du relais)
publicRouter.get('/tracks/history', (req, res) => {
  const th = require('./track-history');
  const id = String(req.query.id || '').trim();
  if (!id) return res.set('Cache-Control', 'no-store').json(th.bulk());
  const kind = req.query.kind === 'aircraft' ? 'aircraft' : 'ship';
  if (!/^[0-9a-zA-Z~_-]{3,16}$/.test(id)) return res.status(400).json({ ok: false, error: 'id invalide' });
  res.set('Cache-Control', 'no-store').json({ ok: true, ...th.get(kind, id) });
});

publicRouter.get('/ships', (req, res) => {
  const c = getShipCache();
  const ships = c.ships || [];
  const limit = readLimit(req, ships.length || 250, 1000);
  res.json(publicEnvelope('ships', ships.slice(0, limit), {
    lastUpdate: c.lastUpdate,
    status:     c.status || (c.lastUpdate ? 'ok' : 'initializing'),
    stale:      c.stale,
    connected:  c.connected,
  }));
});

publicRouter.get('/space', (req, res) => {
  const launches = getLaunchCache();
  const decay = getDecayCache();
  const tip = getTipCache();
  res.json(publicEnvelope('space', {
    launches: launches.launches || [],
    previous: launches.previous || [],
    events:   launches.events || [],
    pads:     launches.pads || [],
    decay:    decay.objects || [],
    tip:      tip.objects || [],
  }, {
    lastUpdate: launches.lastUpdate || decay.lastUpdate || tip.lastUpdate,
    status:     launches.lastUpdate || decay.lastUpdate || tip.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/earthquakes', (req, res) => {
  const c = getQuakeCache();
  const quakes = c.quakes || [];
  const limit = readLimit(req, quakes.length || 250, 1000);
  res.json(publicEnvelope('earthquakes', quakes.slice(0, limit), {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/tracks', (req, res) => {
  const { domain, country, minTier } = req.query;
  const aircraft = getMilCache().aircraft || [];
  const shipCache = getShipCache();
  const ships    = shipCache.ships || [];
  const result   = runPipeline({ aircraft, ships, domain, country, minTier });
  const radius   = req.query.radius ? Number(req.query.radius) : 300;
  result.tracks  = attachNearbyEvents(result.tracks, cache.events, radius);
  result.meta.shipStream = {
    status: shipCache.status,
    stale: shipCache.stale,
    connected: shipCache.connected,
    lastUpdate: shipCache.lastUpdate,
  };
  res.json(publicEnvelope('tracks', result.tracks, { meta: result.meta }));
});

publicRouter.get('/world-events', (_req, res) => {
  const c = getWorldEventsCache();
  res.json(publicEnvelope('world-events', c.events, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/signal-markers', (_req, res) => {
  const c = getSignalMarkersCache();
  res.json(publicEnvelope('signal-markers', c.markers, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/space-weather', (req, res) => {
  const c = getSwCache();
  res.json(publicEnvelope('space-weather', {
    kp:     c.kp,
    scales: c.scales,
    alerts: c.alerts || [],
  }, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/news-events', (_req, res) => {
  const c = getNewsCache();
  const mapEvents = getNewsEventsForMap();
  res.json(publicEnvelope('news-events', mapEvents, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

publicRouter.get('/all', (req, res) => {
  const include = String(req.query.include || 'osint,aircraft,ships,space,earthquakes,space-weather')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const wants = new Set(include);
  const payload = {};

  if (wants.has('osint')) {
    payload.osint = {
      events:     cache.events,
      count:      cache.events.length,
      lastUpdate: cache.lastUpdate,
      date:       cache.date,
      status:     cache.status,
    };
  }
  if (wants.has('aircraft')) {
    const c = getMilCache();
    payload.aircraft = {
      aircraft:   c.aircraft || [],
      count:      c.count || c.aircraft?.length || 0,
      lastUpdate: c.lastUpdate,
      status:     c.lastUpdate ? 'ok' : 'initializing',
    };
  }
  if (wants.has('ships')) {
    const c = getShipCache();
    payload.ships = {
      ships:      c.ships || [],
      count:      c.ships?.length || 0,
      lastUpdate: c.lastUpdate,
      status:     c.status || (c.lastUpdate ? 'ok' : 'initializing'),
      stale:      c.stale,
      connected:  c.connected,
    };
  }
  if (wants.has('space')) {
    const launches = getLaunchCache();
    payload.space = {
      launches:   launches.launches || [],
      previous:   launches.previous || [],
      events:     launches.events || [],
      pads:       launches.pads || [],
      decay:      getDecayCache().objects || [],
      tip:        getTipCache().objects || [],
      lastUpdate: launches.lastUpdate,
      status:     launches.lastUpdate ? 'ok' : 'initializing',
    };
  }
  if (wants.has('earthquakes')) {
    const c = getQuakeCache();
    payload.earthquakes = {
      quakes:     c.quakes || [],
      count:      c.quakes?.length || 0,
      lastUpdate: c.lastUpdate,
      status:     c.lastUpdate ? 'ok' : 'initializing',
    };
  }
  if (wants.has('space-weather') || wants.has('spaceweather')) {
    const c = getSwCache();
    payload.spaceWeather = {
      kp:         c.kp,
      scales:     c.scales,
      alerts:     c.alerts || [],
      lastUpdate: c.lastUpdate,
      status:     c.lastUpdate ? 'ok' : 'initializing',
    };
  }

  res.json(publicEnvelope('all', payload));
});

// ── OSINT domaines spécialisés ────────────────────────────────────────────
publicRouter.get('/maritime/events', (req, res) => {
  const events = getMaritimeEvents(cache.events);
  res.json(publicEnvelope('maritime-events', events, {
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
  }));
});

publicRouter.get('/maritime/anomalies', (_req, res) => {
  const result = getMaritimeAnomalies();
  res.json(publicEnvelope('maritime-anomalies', result.anomalies || result, {
    lastUpdate: result.lastUpdate || null,
    status:     'ok',
  }));
});

publicRouter.get('/maritime/naval-activity', (req, res) => {
  const result = getNavalActivity(cache.events);
  res.json(publicEnvelope('naval-activity', result.activity || result, {
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
  }));
});

publicRouter.get('/aviation/events', (_req, res) => {
  const events = getAviationEvents(cache.events);
  res.json(publicEnvelope('aviation-events', events, {
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
  }));
});

publicRouter.get('/spatial/events', (_req, res) => {
  const events = getSpatialEvents(cache.events);
  res.json(publicEnvelope('spatial-events', events, {
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
  }));
});

// ── Synthèse géopolitique (Groq) ──────────────────────────────────────────
publicRouter.get('/signals', (_req, res) => {
  const c = getSignalsCache();
  res.json(publicEnvelope('signals', c.signals, {
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  }));
});

// ── Historique journalier ─────────────────────────────────────────────────
publicRouter.get('/history', (_req, res) => {
  try {
    const files = fs.readdirSync(CACHE_DIR)
      .filter(f => /^events-\d{8}\.json$/.test(f))
      .sort();
    const history = files.map(file => {
      try {
        const raw    = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'));
        const events = raw.events || [];
        const categories = {};
        const severities = {};
        for (const e of events) {
          categories[e.category || 'incident'] = (categories[e.category || 'incident'] || 0) + 1;
          severities[e.severity || 'LOW']      = (severities[e.severity || 'LOW'] || 0) + 1;
        }
        return {
          date:       file.replace('events-', '').replace('.json', ''),
          count:      events.length,
          lastUpdate: raw.lastUpdate || null,
          categories,
          severities,
        };
      } catch { return null; }
    }).filter(Boolean);
    res.json(publicEnvelope('history', history));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Instantané unique pour SharePoint (relais navigateur) ────────────────
// Un seul appel = toutes les couches, allégées. ?etag=<connu> → 304.
// Clé via ?key= : requête CORS « simple », sans pré-requête OPTIONS.
function readHistorySummary() {
  const files = fs.readdirSync(CACHE_DIR)
    .filter(f => /^events-\d{8}\.json$/.test(f))
    .sort();
  return files.map(file => {
    try {
      const raw    = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'));
      const events = raw.events || [];
      const categories = {};
      const severities = {};
      for (const e of events) {
        categories[e.category || 'incident'] = (categories[e.category || 'incident'] || 0) + 1;
        severities[e.severity || 'LOW']      = (severities[e.severity || 'LOW'] || 0) + 1;
      }
      return {
        id:         file.replace('events-', '').replace('.json', ''),
        date:       file.replace('events-', '').replace('.json', ''),
        count:      events.length,
        lastUpdate: raw.lastUpdate || null,
        categories,
        severities,
      };
    } catch { return null; }
  }).filter(Boolean);
}

publicRouter.get('/sharepoint/snapshot', createSnapshotHandler({
  osint:             () => cache,
  news:              () => ({ events: getNewsEventsForMap(), lastUpdate: getNewsCache().lastUpdate }),
  signals:           () => getSignalsCache(),
  signalMarkers:     () => getSignalMarkersCache(),
  worldEvents:       () => getWorldEventsCache(),
  tracks:            (events) => {
    const shipCache = getShipCache();
    const result = runPipeline({ aircraft: getMilCache().aircraft || [], ships: shipCache.ships || [] });
    result.tracks = attachNearbyEvents(result.tracks, events, 300);
    result.meta.shipStream = {
      status: shipCache.status, stale: shipCache.stale,
      connected: shipCache.connected, lastUpdate: shipCache.lastUpdate,
    };
    return result;
  },
  maritimeEvents:    (events) => getMaritimeEvents(events),
  maritimeAnomalies: () => getMaritimeAnomalies(),
  aviationEvents:    (events) => getAviationEvents(events),
  spatialEvents:     (events) => getSpatialEvents(events),
  earthquakes:       () => getQuakeCache(),
  disasters:         () => getGdacsCache(),
  fires:             () => getFirmsCache(),
  gnss:              () => getGnssCache(),
  humanitarian:      () => getReliefWebCache(),
  copernicus:        () => getCopernicusCache(),
  spaceWeather:      () => getSwCache(),
  launches:          () => getLaunchCache(),
  decay:             () => getDecayCache(),
  tip:               () => getTipCache(),
  history:           () => readHistorySummary(),
  ruptures:          (events) => computeRuptures(events, loadBaselineCounts(CACHE_DIR, todayStamp())),
  convergences:      (input) => computeConvergences(input),
}));

function todayStamp() { return new Date().toISOString().slice(0, 10).replace(/-/g, ''); }

// Analyses croisées seules (vitrine publique, outils externes)
publicRouter.get('/insights', (_req, res) => {
  try {
    const events = cache.events || [];
    const shipCache = getShipCache();
    const pipe = runPipeline({ aircraft: getMilCache().aircraft || [], ships: shipCache.ships || [] });
    res.json(publicEnvelope('insights', {
      ruptures: computeRuptures(events, loadBaselineCounts(CACHE_DIR, todayStamp())),
      convergences: computeConvergences({
        tracks: pipe.tracks, events, news: getNewsEventsForMap(),
        anomalies: getMaritimeAnomalies().anomalies || [],
      }),
    }, { lastUpdate: cache.lastUpdate }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Archive quotidienne enrichie des chapeaux d'articles (analyste OGMA)
publicRouter.get('/sharepoint/archive', createArchiveHandler({
  cacheDir:    CACHE_DIR,
  todayEvents: () => cache.events || [],
  news:        () => getNewsEventsForMap(),
}));

app.use('/api/public', publicRouter);

// ── Proxy image (base64) ──────────────────────────────────────────────────────
const IMAGE_PROXY_WHITELIST = new Set([
  'cdn.jetphotos.com',
  't.plnspttrs.net',
  'photos.marinetraffic.com',
  'www.marinetraffic.com',
  'upload.wikimedia.org',   // v55 : photos de navires de guerre (Wikipédia)
  'thumb.wikimedia.org',
]);
const IMAGE_MAX_BYTES = 500 * 1024; // 500 Ko

app.get('/proxy/image', requirePublicApiKey, async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const raw = String(req.query.url || '').trim();
  if (!raw.startsWith('https://')) {
    return res.status(400).json({ error: 'url must start with https://' });
  }

  let hostname;
  try { hostname = new URL(raw).hostname; } catch {
    return res.status(400).json({ error: 'invalid url' });
  }

  if (!IMAGE_PROXY_WHITELIST.has(hostname)) {
    return res.status(400).json({ error: `domain not allowed: ${hostname}` });
  }

  try {
    // Wikimedia exige un User-Agent descriptif (sinon HTTP 403)
    const resp = await fetch(raw, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'OGMA-image-cache/1.0 (OSINT map; low volume)' } });
    if (!resp.ok) return res.status(502).json({ error: `upstream HTTP ${resp.status}` });

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > IMAGE_MAX_BYTES) {
      return res.status(413).json({ error: 'image too large (max 500 KB)' });
    }

    const mime = resp.headers.get('content-type') || 'image/jpeg';
    res.json({ b64: `data:${mime};base64,${buf.toString('base64')}` });
  } catch (err) {
    res.status(504).json({ error: err.message });
  }
});

// ── Signals géopolitiques (synthèse Groq par zone) ────────────────────────
app.get('/api/signals', (req, res) => {
  const c = getSignalsCache();
  res.json({
    signals:    c.signals,
    count:      c.signals.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});

// ── Photo avion via planespotters.net ─────────────────────────────────────
app.get('/flights/aircraft', async (req, res) => {
  const { icao24 } = req.query;
  if (!icao24) return res.status(400).json({ error: 'icao24 required' });
  const photo = await fetchAircraftPhoto(icao24);
  res.json(photo || {});
});

// ── Photo / infos navire via MarineTraffic + flagcdn ──────────────────────
app.get('/ships/vessel', async (req, res) => {
  const { mmsi, country } = req.query;
  if (!mmsi) return res.status(400).json({ error: 'mmsi required' });
  const info = await fetchShipPhoto(mmsi, country || '');
  res.json(info || {});
});

// ── Unified tracks endpoint (OSINT fusion pipeline) ─────────────────────
app.get('/tracks', (req, res) => {
  const { domain, country, minTier } = req.query;
  const aircraft = getMilCache().aircraft || [];
  const ships    = getShipCache().ships   || [];
  const result   = runPipeline({ aircraft, ships, domain, country, minTier });
  const radius   = req.query.radius ? Number(req.query.radius) : 300;
  result.tracks  = attachNearbyEvents(result.tracks, cache.events, radius);
  res.json(result);
});

app.get('/api/maritime/events', (req, res) => {
  const events = getMaritimeEvents(cache.events);
  res.json({
    events,
    count: events.length,
    lastUpdate: cache.lastUpdate,
    status: cache.status,
    generatedAt: new Date().toISOString(),
  });
});

app.get('/api/maritime/anomalies', (_req, res) => {
  const result = getMaritimeAnomalies();
  res.json(result);
});

app.get('/api/maritime/naval-activity', (req, res) => {
  const result = getNavalActivity(cache.events);
  res.json(result);
});

app.get('/api/aviation/events', (_req, res) => {
  const events = getAviationEvents(cache.events);
  res.json({
    events,
    count:      events.length,
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
    generatedAt: new Date().toISOString(),
  });
});

app.get('/api/spatial/events', (_req, res) => {
  const events = getSpatialEvents(cache.events);
  res.json({
    events,
    count:      events.length,
    lastUpdate: cache.lastUpdate,
    status:     cache.status,
    generatedAt: new Date().toISOString(),
  });
});

// ── Google News RSS events ────────────────────────────────────────────────
app.get('/api/news/events', (_req, res) => {
  const c = getNewsCache();
  const mapEvents = getNewsEventsForMap();
  res.json({
    events:     mapEvents,
    count:      mapEvents.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
    generatedAt: new Date().toISOString(),
  });
});

app.get('/api/news/raw', (_req, res) => {
  const c = getNewsCache();
  res.json({
    events:     c.events,
    count:      c.events.length,
    lastUpdate: c.lastUpdate,
    status:     c.lastUpdate ? 'ok' : 'initializing',
  });
});


app.get('/diag/ais', async (req, res) => {
  const WebSocket = require('ws');
  const key = (process.env.AISSTREAM_KEY || '').trim().replace(/^=+/, '');
  if (!key) return res.json({ ok: false, error: 'AISSTREAM_KEY not set' });

  let result = { ok: false, key_prefix: key.slice(0, 8), key_length: key.length, via: 'direct', url: 'wss://stream.aisstream.io/v0/stream' };
  const ws = new WebSocket('wss://stream.aisstream.io/v0/stream');
  const timeout = setTimeout(() => {
    result.error = 'timeout — no message after 15s';
    try { ws.terminate(); } catch {}
    res.json(result);
  }, 15000);

  ws.on('open', () => {
    result.connected = true;
    ws.send(JSON.stringify({
      APIKey: key,
      BoundingBoxes: [[[-90, -180], [90, 180]]],
      FilterMessageTypes: ['PositionReport'],
    }));
  });
  ws.on('message', (raw) => {
    clearTimeout(timeout);
    try {
      const msg = JSON.parse(raw);
      result.ok = true;
      result.first_message_type = msg.MessageType || 'unknown';
      result.error_in_msg = msg.error || msg.Error || null;
    } catch { result.ok = true; result.raw = String(raw).slice(0, 100); }
    try { ws.terminate(); } catch {}
    res.json(result);
  });
  ws.on('unexpected-response', (_req, r) => {
    clearTimeout(timeout);
    result.error = `HTTP ${r.statusCode}`;
    res.json(result);
  });
  ws.on('error', (err) => {
    clearTimeout(timeout);
    result.error = err.message;
    try { ws.terminate(); } catch {}
    if (!res.headersSent) res.json(result);
  });
});

app.get('/health', (req, res) => {
  res.json({
    ok:         cache.status === 'ok',
    version:    process.env.RAILWAY_GIT_COMMIT_SHA || null,
    status:     cache.status,
    events:     cache.events.length,
    lastUpdate: cache.lastUpdate,
    date:       cache.date
  });
});

// ── Purge des titres CAMEO fallback (nettoyage base existante) ───────────
app.post('/admin/purge-cameo-titles', (req, res) => {
  // 1. Nettoyer le cache mémoire
  const before = cache.events.length;
  cache.events = cache.events.filter(e => !isCameoFallbackTitle(e.title));
  const removedMemory = before - cache.events.length;

  // 2. Nettoyer le fichier disque du jour (utilise cache.date ou today si refresh en cours)
  let removedDisk = 0;
  const purgeDate = cache.date || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  try {
    const p = diskCachePath(purgeDate);
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const beforeDisk = (raw.events || []).length;
    raw.events = (raw.events || []).filter(e => !isCameoFallbackTitle(e.title));
    removedDisk = beforeDisk - raw.events.length;
    fs.writeFileSync(p, JSON.stringify(raw));
  } catch (_) {}

  // 3. Nettoyer le snapshot GDELT (gdelt-file-state.json)
  const snapshotResult = purgeSnapshot(CACHE_DIR);

  console.log(`[purge-cameo] memory=${removedMemory} disk=${removedDisk} snapshot=${snapshotResult.removed}`);
  res.json({
    ok: true,
    removed: { memory: removedMemory, disk: removedDisk, snapshot: snapshotResult.removed },
    remaining: { memory: cache.events.length, snapshot: snapshotResult.remaining },
  });
});

// ── Endpoint refresh manuel (force=true ignore le cache disque) ───────────
app.post('/refresh', (req, res) => {
  res.json({ ok: true, message: 'refresh triggered' });
  refresh(true).catch(err => console.error('[manual-refresh] failed:', err.message));
});

app.post('/refresh/rss', (req, res) => {
  res.json({ ok: true, message: 'RSS refresh triggered' });
  fetchGoogleNewsEvents().catch(err => console.error('[manual-rss-refresh] failed:', err.message));
});

// ── Cron 30min — GDELT ────────────────────────────────────────────
cron.schedule('*/30 * * * *', () => {
  console.log('[cron] triggered');
  refresh();
});

// ── Cron 6h — Launches ────────────────────────────────────────────────────
cron.schedule('0 */6 * * *', () => {
  console.log('[cron-launches] triggered');
  fetchLaunches().catch(err => console.error('[launches-cron]', err.message));
});

// ── Cron 1x/jour à 06:00 UTC — DECAY ─────────────────────────────────────
cron.schedule('0 6 * * *', () => {
  console.log('[cron-decay] triggered');
  fetchDecay().catch(err => console.error('[decay-cron]', err.message));
});

// ── Cron 6h — TIP (décalé de 3h par rapport à DECAY pour éviter le double login) ──
cron.schedule('0 3,9,15,21 * * *', () => {
  console.log('[cron-tip] triggered');
  fetchTip().catch(err => console.error('[tip-cron]', err.message));
});

// ── Cron 15min — Séismes USGS ─────────────────────────────────────────────────
// Chapeaux d'articles : 120 au plus toutes les 10 min, jamais deux fois le même
cron.schedule('3,13,23,33,43,53 * * * *', () => {
  collectLeads({ cacheDir: CACHE_DIR, todayEvents: cache.events || [], news: getNewsEventsForMap() })
    .catch(err => console.error('[archive-cron]', err.message));
});

cron.schedule('*/15 * * * *', () => {
  fetchQuakes().catch(err => console.error('[earthquakes-cron]', err.message));
});

// ── Cron 30 min — Alertes catastrophes GDACS ─────────────────────────────────
cron.schedule('7,37 * * * *', () => {
  fetchGdacs().catch(err => console.error('[gdacs-cron]', err.message));
});

// ── Cron 1 h — Points chauds NASA FIRMS (VIIRS) ──────────────────────────────
cron.schedule('23 * * * *', () => {
  fetchFirms().catch(err => console.error('[firms-cron]', err.message));
});

// ── Cron 1 h — Activations Copernicus EMS (cartographie d'urgence UE) ────────
cron.schedule('47 * * * *', () => {
  fetchCopernicus().catch(err => console.error('[copernicus-cron]', err.message));
});

// ── Cron 2 h — Crises humanitaires ReliefWeb (ONU/OCHA, appname requis) ──────
cron.schedule('17 */2 * * *', () => {
  fetchReliefWeb().catch(err => console.error('[reliefweb-cron]', err.message));
});

// ── Cron 3 h — Brouillage / leurrage GNSS (Stanford GPS Lab + EASA) ──────────
cron.schedule('41 */3 * * *', () => {
  fetchGnss().catch(err => console.error('[gnss-cron]', err.message));
});

// ── Cron 15min — Météo spatiale NOAA ──────────────────────────────────────────
cron.schedule('*/15 * * * *', () => {
  fetchSpaceWeather().catch(err => console.error('[spaceweather-cron]', err.message));
});

// ── Cron 10min — Avions militaires (réduit de 5min pour éviter le ban) ───────
cron.schedule('*/10 * * * *', () => {
  fetchMilitary().catch(err => console.error('[military-aircraft-cron]', err.message));
});

// ── Cron 2h — Signal Markers (world-monitor.com — zones stables) ─────────────
cron.schedule('0 */2 * * *', () => {
  fetchSignalMarkers().catch(err => console.error('[signal-markers-cron]', err.message));
});

// ── Cron 1h — World Events (world-monitor.com) ────────────────────────────────
cron.schedule('30 * * * *', () => {
  fetchWorldEvents().catch(err => console.error('[world-events-cron]', err.message));
});

// ── Cron 30min — anomalies maritimes (source configurable) ────────────────────
cron.schedule('*/30 * * * *', () => {
  fetchMaritimeAnomalies().catch(err => console.error('[maritime-anomalies-cron]', err.message));
});

// ── Cron 15min — OpenSky aircraft (aviation OSINT corroboration) ───────────────
cron.schedule('*/15 * * * *', () => {
  refreshOpenSkyCache().catch(err => console.error('[opensky-cron]', err.message));
});

// ── Cron 3h — Google News RSS (journalistic detection) ─────────────────────────
cron.schedule('0 */3 * * *', () => {
  fetchGoogleNewsEvents().catch(err => console.error('[google-news-cron]', err.message));
});

// ── Démarrage ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[server] listening on port ${PORT}`);
  refresh().catch(err => console.error('[startup] refresh failed:', err.message));
  fetchLaunches().catch(err => console.error('[startup-launches]', err.message));
  // Sérialiser les appels Space-Track pour éviter la concurrence sur la session
  fetchDecay()
    .then(() => fetchTip())
    .catch(err => console.error('[startup-spacetrack]', err.message));
  fetchQuakes().catch(err => console.error('[startup-earthquakes]', err.message));
  fetchGdacs().catch(err => console.error('[startup-gdacs]', err.message));
  fetchFirms().catch(err => console.error('[startup-firms]', err.message));
  fetchGnss().catch(err => console.error('[startup-gnss]', err.message));
  fetchReliefWeb().catch(err => console.error('[startup-reliefweb]', err.message));
  fetchCopernicus().catch(err => console.error('[startup-copernicus]', err.message));
  fetchSpaceWeather().catch(err => console.error('[startup-spaceweather]', err.message));
  fetchMilitary().catch(err => console.error('[startup-military]', err.message));
  require('./track-history').start();
  startMilitaryShips();
  fetchSignalMarkers().catch(err => console.error('[startup-signal-markers]', err.message));
  fetchWorldEvents().catch(err => console.error('[startup-world-events]', err.message));
  fetchMaritimeAnomalies().catch(err => console.error('[startup-maritime-anomalies]', err.message));
  refreshOpenSkyCache().catch(err => console.error('[startup-opensky]', err.message));
  if (require('./opensky-client').isOpenSkyEnabled()) runOpenSkyDiagnostics().catch(err => console.warn('[opensky-diag]', err.code || err.name));
  fetchGoogleNewsEvents().catch(err => console.error('[startup-google-news]', err.message));
});


