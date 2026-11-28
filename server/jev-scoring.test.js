'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-scoring-'));
process.env.TYPESAFE_API_KEY = 'test';
const scoring = require('./jev-scoring');

function fakeFetch(calls, { rel = 0.95, real = 0.9, tokens = 1800, fail = false } = {}) {
  return async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    if (fail) return { ok: false, status: 500, text: async () => 'boom' };
    const answers = {
      security_relevant: { noul: rel }, armed_or_state_actor: { noul: 0.9 },
      real_event: { noul: real }, international_scope: { noul: 0.8 },
      category: { choice: 'conflict', confidence: 0.7 },
    };
    for (const k of scoring.CRITERIA) answers[k] = { score: 2, confidence: 0.6 };
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: tokens } }) };
  };
}

test('ajoute un champ jev compact, puis sert le cache sans rappeler Jev', async () => {
  scoring._reset();
  const calls = [];
  const evs = [{ id: 'a', title: 'Russian drones strike Odesa port' }, { id: 'b', title: 'Houthis fire missile at tanker' }];
  await scoring.attach(evs, fakeFetch(calls));
  assert.equal(calls.length, 2);
  const j = evs[0].jev;
  assert.equal(j.v, 2);
  assert.equal(j.raw, 50);
  assert.equal(j.score, 75);               // ×1,5
  assert.equal(j.d, 'keep');
  assert.equal(j.p.length, 4);
  assert.equal(j.c.length, 10);
  assert.deepEqual(j.c[0], [2, 7, 0.6]);
  assert.ok(JSON.stringify(j).length < 420, 'reste léger pour l\'instantané SharePoint');
  const again = [{ id: 'a', title: 'x' }];
  await scoring.attach(again, fakeFetch(calls));
  assert.equal(calls.length, 2, 'cache');
  assert.equal(again[0].jev.score, 75);
});

test('analyse / tribune : étiquette analysis', async () => {
  scoring._reset();
  const e = [{ id: 'c', title: 'Mumbai attacks lessons for counterterrorism' }];
  await scoring.attach(e, fakeFetch([], { rel: 0.86, real: 0.11 }));
  assert.equal(e[0].jev.d, 'analysis');
  assert.equal(e[0].analysis, true);
});

test('erreur Jev ou plafond journalier : flux intact, sans champ jev', async () => {
  scoring._reset();
  const e = [{ id: 'd', title: 'x' }];
  const out = await scoring.attach(e, fakeFetch([], { fail: true }));
  assert.equal(out, e);
  assert.equal(e[0].jev, undefined);
  scoring._reset();
  const calls = [];
  const many = Array.from({ length: 12 }, (_, i) => ({ id: 'm' + i, title: 't' }));
  await scoring.attach(many, fakeFetch(calls, { tokens: 3e6 }));   // 0,126 $ par appel
  assert.ok(calls.length < 12, 'arrêt au plafond journalier');
});

test('désactivable : JEV_SCORING=off', async () => {
  scoring._reset();
  process.env.JEV_SCORING = 'off';
  const calls = [];
  await scoring.attach([{ id: 'z', title: 'x' }], fakeFetch(calls));
  delete process.env.JEV_SCORING;
  assert.equal(calls.length, 0);
});

test('articles Google News : état adapté (source, lieu, thème), même champ jev', async () => {
  scoring._reset();
  const calls = [];
  const e = [{ id: 'gnews-naval-1795000000000-3', title: 'Chinese carrier group enters Philippine Sea', source: 'Reuters', domain: 'naval', location: 'Philippine Sea', eventType: 'deployment', url: 'https://x' }];
  await scoring.attach(e, fakeFetch(calls));
  assert.deepEqual(calls[0].state, { title: 'Chinese carrier group enters Philippine Sea', source: 'Reuters', url: 'https://x', location: 'Philippine Sea', news_topic: 'naval', event_type: 'deployment' });
  assert.equal(e[0].jev.v, 2);
});

test('retrait du bruit : « discard » retiré et listé ; spatial, à vérifier et non notés gardés', () => {
  scoring._reset();
  const mk = (id, d, extra) => Object.assign({ id, title: 't' + id, jev: { v: 2, d, p: [0.1, 0, 0, 0], score: 10, c: [] } }, extra || {});
  const evs = [mk('g1', 'discard'), mk('g2', 'uncertain'), mk('g3', 'keep'), { id: 'g4', title: 'sans score' },
    mk('gnews-spatial-1-1', 'discard', { domain: 'spatial' }), mk('gnews-military-1-2', 'discard', { domain: 'military' })];
  const out = scoring.dropNoise(evs, 'news');
  assert.deepEqual(out.map(e => e.id), ['g2', 'g3', 'g4', 'gnews-spatial-1-1']);
  scoring.dropNoise(evs, 'news');   // relu : pas de doublon dans la liste de contrôle
  const day = Object.keys(scoring.droppedReport())[0];
  assert.equal(scoring.droppedReport()[day].length, 2);
  assert.ok(scoring.droppedHtml(scoring.droppedReport()).includes('tg1'));
  process.env.JEV_DROP = 'off';
  assert.equal(scoring.dropNoise(evs, 'news').length, 6);
  delete process.env.JEV_DROP;
});
