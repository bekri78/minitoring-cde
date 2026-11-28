'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'copernicus-'));
const c = require('./copernicus');

// Format réel de public-activations-info (14/11/2026)
const act = (code, extra = {}) => ({ code, countries: ['Panama'], eventTime: '2026-10-09T17:56:00', name: 'Earthquake in Los Santos, Panama',
  centroid: 'POINT (-80.67084785156302 8.006692455305457)', activationTime: '2026-10-09T23:19:00', category: 'Earthquake',
  lastUpdate: '2026-10-29T09:46:29', closed: true, gdacsId: 'EQ1570339', n_aois: 9, n_products: 13, ...extra });

test('normalisation : position (WKT lon lat), lien GDACS, catégorie, dates UTC, lien visionneuse', () => {
  const a = c._normalize(act('EMSR934'));
  assert.equal(a.lat, 8.007); assert.equal(a.lon, -80.671);
  assert.equal(a.gdacsRef, 'gdacs-EQ-1570339'); assert.equal(a.type, 'EQ'); assert.equal(a.categoryFr, 'Séisme');
  assert.equal(a.activationTime, '2026-10-09T23:19:00.000Z'); assert.equal(a.products, 13);
  assert.equal(a.url, 'https://rapidmapping.emergency.copernicus.eu/EMSR934');
  assert.equal(c._normalize(act('EMSR1', { gdacsId: null, centroid: '' })).gdacsRef, null);
  assert.equal(c._gdacsRef('TC 1001234'), 'gdacs-TC-1001234');
});

test('sélection : ouvertes toujours, closes de moins de 30 jours, plus récentes d’abord', () => {
  const now = Date.parse('2026-11-15T00:00:00Z');
  const out = c._select([
    act('EMSR900', { activationTime: '2026-08-01T00:00:00', closed: true }),     // trop ancienne
    act('EMSR935', { activationTime: '2026-10-19T16:03:00', closed: true }),     // 26 jours
    act('EMSR800', { activationTime: '2026-01-01T00:00:00', closed: false }),    // ancienne mais ouverte
  ], now);
  assert.deepEqual(out.map(a => a.code), ['EMSR935', 'EMSR800']);
});

test('récupération : liste paginée lue, panne → cache conservé', async () => {
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ count: 1, next: null, results: [act('EMSR935', { activationTime: new Date().toISOString().slice(0, 19) })] }) });
  const r = await c.fetchCopernicus(ok);
  assert.equal(r.status, 'ok'); assert.equal(r.activations.length, 1);
  const r2 = await c.fetchCopernicus(async () => ({ ok: false, status: 502 }));
  assert.equal(r2.status, 'stale'); assert.equal(r2.activations.length, 1);
});

// Détail réel de public-activations/?code=EMSR937 (28/11/2026), abrégé
const detail937 = {
  code: 'EMSR937', name: 'Mass Movement in Manteigas, Portugal', category: 'Mass movement', subCategory: 'Landslide',
  reason: 'On 18 November 2026, heavy rainfall triggered landslides and debris flows affecting the town of Manteigas, Portugal.',
  reportLink: 'https://storymaps.arcgis.com/stories/020089e5f6cd4f5aaafbc684a4a12c73',
  activator: 'Portugal|National Command for Relief Operations - National Authority for Civil Protection',
  aois: [{ name: 'Manteigas', number: 1, products: [{ type: 'GRA', monitoring: false,
    images: [{ sensorName: 'Pleiades Neo', acquisitionTime: '2026-11-23T11:41:00' }],
    stats: { Mudflow: { None: { unit: 'ha', total: 'NA', affected: 1.8 } },
      'Land use': { Other: { unit: 'ha', total: 47.2, affected: 0.8 } },
      'Flood trace': { None: { unit: 'ha', total: 'NA', affected: 0.1 } },
      Transportation: { 'Local Road': { unit: 'km', total: 25.6, affected: 0.2 } },
      'Estimated population': { None: { unit: '', total: 2200, affected: 100 } },
      'Maximum of all extents**': { None: { unit: 'ha', total: 'NA', affected: 1.9 } } } }] }],
};

test('détail : sous-type, demandeur, zones, impacts en français, cartes, capteurs, rapport', () => {
  const d = c._extractDetail(detail937);
  assert.equal(d.subCategoryFr, 'glissement de terrain');
  assert.equal(d.activatorCountry, 'Portugal');
  assert.ok(d.activatorOrg.startsWith('National Command'));
  assert.deepEqual(d.aois, ['Manteigas']);
  assert.deepEqual(d.products, [{ type: 'GRA', label: 'évaluation des dégâts', count: 1 }]);
  assert.deepEqual(d.impacts.map(i => [i.label, i.value, i.unit]), [
    ['Population touchée (estimation)', 100, 'habitants'], ['Réseau de transport touché', 0.2, 'km'],
    ['Coulée de boue', 1.8, 'ha'], ['Zone inondée', 0.1, 'ha'], ['Emprise totale de l’événement', 1.9, 'ha']]);
  assert.deepEqual(d.sensors, ['Pleiades Neo']);
  assert.equal(d.reportLink, detail937.reportLink);
});

test('détail récupéré une fois par mise à jour, motif traduit une seule fois, transmis dans l’instantané', async () => {
  const calls = { list: 0, detail: 0, ai: 0 };
  const recent = new Date().toISOString().slice(0, 19);
  const f = async (url) => {
    if (url.includes('public-activations-info')) { calls.list++; return { ok: true, status: 200, json: async () => ({ results: [act('EMSR937', { activationTime: recent, lastUpdate: '2026-11-24T18:17:19', gdacsId: null })] }) }; }
    calls.detail++; return { ok: true, status: 200, json: async () => ({ count: 1, results: [detail937] }) };
  };
  const ai = { chat: { completions: { create: async () => { calls.ai++; return { choices: [{ message: { content: 'Le 18 novembre 2026, de fortes pluies ont provoqué des glissements de terrain à Manteigas.' } }] }; } } } };
  await c.fetchCopernicus(f, Date.now(), ai);
  const r = await c.fetchCopernicus(f, Date.now(), ai);
  assert.equal(calls.detail, 1); assert.equal(calls.ai, 1);
  const a = r.activations.find(x => x.code === 'EMSR937');
  assert.ok(a.detail.reasonFr.startsWith('Le 18 novembre'));
  assert.equal(a.detail.impacts[0].value, 100);
  assert.equal(c.getCache().details, undefined, 'table interne hors instantané');
});
