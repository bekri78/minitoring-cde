'use strict';
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'th-'));
const th = require('./track-history');

const T0 = Math.floor(Date.now() / 1000) - 4 * 86400;
const H = 3600, M = 60;

test('navire : un point par quart d\'heure seulement s\'il a bougé', () => {
  th._reset();
  assert.ok(th.record('ship', '227000001', 5.0, 43.0, T0));
  assert.ok(!th.record('ship', '227000001', 5.01, 43.0, T0 + 5 * M), 'trop tôt');
  assert.ok(th.record('ship', '227000001', 5.05, 43.0, T0 + 16 * M), 'a bougé après 15 min');
  assert.ok(!th.record('ship', '227000001', 5.05, 43.0, T0 + 60 * M), 'immobile, pas encore 2 h');
  assert.ok(th.record('ship', '227000001', 5.05, 43.0, T0 + 16 * M + 2 * H), 'battement 2 h');
  assert.strictEqual(th.get('ship', '227000001').points.length, 3);
});

test('positions aberrantes ignorées', () => {
  th._reset();
  th.record('ship', '1', 5, 43, T0);
  assert.ok(!th.record('ship', '1', 15, 43, T0 + 20 * M), '800 km en 20 min');
  assert.ok(!th.record('ship', '2', 0, 0, T0), 'position 0,0');
  assert.ok(!th.record('aircraft', 'abc123', 200, 10, T0), 'longitude invalide');
});

test('avion : un point toutes les 4 min au moins', () => {
  th._reset();
  assert.ok(th.record('aircraft', '3b7f01', 2, 48, T0));
  assert.ok(!th.record('aircraft', '3b7f01', 2.1, 48, T0 + 2 * M));
  assert.ok(th.record('aircraft', '3b7f01', 2.5, 48, T0 + 10 * M));
});

test('purge : navires 5 jours, avions 48 h', () => {
  th._reset();
  const now = Math.floor(Date.now() / 1000);
  th.record('ship', '9', 5, 43, now - 6 * 86400);
  th.record('ship', '9', 5.5, 43, now - 1 * 86400);
  th.record('aircraft', 'aa0001', 2, 48, now - 3 * 86400);
  th.prune(now);
  assert.strictEqual(th.get('ship', '9').points.length, 1);
  assert.strictEqual(th.get('aircraft', 'aa0001').points.length, 0);
});

test('simplification : ligne droite réduite, trous et immobilité respectés', () => {
  const rule = th.RULES.ship;
  const line = [];
  for (let i = 0; i < 20; i++) line.push([T0 + i * 15 * M, 5 + i * 0.05, 43]);
  const sl = th.simplify(line, rule);
  assert.ok(sl.length <= 3, 'route droite de 5 h → 3 points au plus (un tous les 3 h)');

  const withGap = line.slice(0, 5).concat([[T0 + 10 * H, 7, 44], [T0 + 10 * H + 15 * M, 7.05, 44]]);
  const s = th.simplify(withGap, rule);
  assert.ok(s.some(p => p[0] === line[4][0]), 'dernier point avant le trou gardé');
  assert.ok(s.some(p => p[0] === T0 + 10 * H), 'premier point après le trou gardé');

  const still = [];
  for (let i = 0; i < 30; i++) still.push([T0 + i * 2 * H, 5, 43]);
  const ss = th.simplify(still, rule);
  for (let i = 1; i < ss.length; i++) assert.ok(ss[i][0] - ss[i - 1][0] <= rule.gapSec, 'pas de faux trou');
});

test('encodage compact réversible (~100 m, minute)', () => {
  const pts = [[T0, 5.12345, 43.2], [T0 + 900, 5.2, 43.25], [T0 + 1800, -1.5, 47.9]];
  const base = Math.floor(T0 / 60) - 10;
  const back = th.decode(th.encode(pts, base), base);
  back.forEach((p, i) => {
    assert.ok(Math.abs(p[0] - pts[i][0]) <= 30);
    assert.ok(Math.abs(p[1] - pts[i][1]) < 0.001);
    assert.ok(Math.abs(p[2] - pts[i][2]) < 0.001);
  });
});

test('bulk + enregistrement disque + rechargement', () => {
  th._reset();
  const now = Math.floor(Date.now() / 1000);
  th.record('ship', '227000002', 5, 43, now - 3 * H);
  th.record('ship', '227000002', 5.2, 43.1, now - 2 * H);
  th.record('aircraft', '3b7f02', 2, 48, now - 20 * M);
  th.record('aircraft', '3b7f02', 2.3, 48.2, now - 10 * M);
  const b = th.bulk();
  assert.strictEqual(b.type, 'ogma-track-history');
  assert.strictEqual(b.count, 2);
  assert.strictEqual(th.decode(b.ship['227000002'], b.base).length, 2);
  th.save();
  th._reset();
  th._load();
  assert.strictEqual(th.get('aircraft', '3b7f02').points.length, 2);
});

test('trou navire : coupure AIS probable si la zone restait couverte', () => {
  th._reset();
  const t0 = Math.floor(Date.now() / 1000) - 20 * H;
  // Flux AIS actif partout sur la route pendant 12 h (autres navires)
  for (let h = 0; h <= 12; h++) for (let x = 0; x <= 10; x++) th.noteAis(5 + x * 0.2, 43, t0 + h * H);
  th.record('ship', 'A', 5, 43, t0);
  th.record('ship', 'A', 7, 43, t0 + 10 * H);
  const g = th.get('ship', 'A').gaps;
  assert.strictEqual(g.length, 1);
  assert.strictEqual(g[0].code, 1);
});

test('trou navire : hors couverture probable si personne n\'était reçu sur la route', () => {
  th._reset();
  const t0 = Math.floor(Date.now() / 1000) - 20 * H;
  for (let h = 0; h <= 12; h++) th.noteAis(-30, 10, t0 + h * H);   // flux actif, mais ailleurs
  th.noteAis(5, 43, t0);
  th.record('ship', 'B', 5, 43, t0);
  th.record('ship', 'B', 9, 40, t0 + 10 * H);
  assert.strictEqual(th.get('ship', 'B').gaps[0].code, 2);
});

test('trou navire : collecte OGMA arrêtée', () => {
  th._reset();
  const t0 = Math.floor(Date.now() / 1000) - 20 * H;
  th.noteAis(5, 43, t0); th.noteAis(5, 43, t0 + 10 * H);   // rien entre les deux
  th.record('ship', 'C', 5, 43, t0);
  th.record('ship', 'C', 6, 43, t0 + 10 * H);
  assert.strictEqual(th.get('ship', 'C').gaps[0].code, 3);
});

test('trou avion : posé, disparu en vol, vérification par les civils', () => {
  th._reset();
  const t0 = Math.floor(Date.now() / 1000) - 10 * H;
  for (let t = t0; t <= t0 + 6 * H; t += 600) th.noteAirRun(t);
  th.record('aircraft', 'p1', 2, 48, t0, 3000);
  th.record('aircraft', 'p1', 3, 48, t0 + 3 * H, 2500);
  assert.strictEqual(th.get('aircraft', 'p1').gaps[0].code, 4);
  th.record('aircraft', 'p2', 2, 48, t0, 30000);
  th.record('aircraft', 'p2', 4, 46, t0 + 2 * H, 30000);
  assert.strictEqual(th.get('aircraft', 'p2').gaps[0].code, 5);
  th.record('aircraft', 'p3', 2, 48, t0, 30000);
  th.noteAirCoverage('p3', 6, 14, t0 + 600);
  th.record('aircraft', 'p3', 4, 46, t0 + 2 * H, 30000);
  assert.strictEqual(th.get('aircraft', 'p3').gaps[0].code, 6);
  const b = th.bulk();
  assert.deepStrictEqual(b.gaps.aircraft.p3[0].slice(2), [6]);
  assert.ok(b.gapCodes[6]);
});

test('couverture enregistrée puis rechargée', () => {
  th._reset();
  const t0 = Math.floor(Date.now() / 1000) - 5 * H;
  for (let h = 0; h <= 6; h++) th.noteAis(5, 43, t0 + h * H);
  th.record('ship', 'D', 5, 43, t0);
  th.record('ship', 'D', 5.5, 43, t0 + 5 * H);
  const before = th.get('ship', 'D').gaps[0].code;
  th.save(); th._reset(); th._load();
  assert.strictEqual(th.get('ship', 'D').gaps[0].code, before);
});
