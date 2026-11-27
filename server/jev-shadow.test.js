'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-shadow-'));
process.env.TYPESAFE_API_KEY = 'test';
process.env.JEV_SHADOW = 'on';
process.env.JEV_SHADOW_MAX_EVENTS = '3';
const jev = require('./jev-shadow');

function fakeFetch(byTitle, calls = []) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body, auth: opts.headers.Authorization });
    const rel = byTitle[body.state.title] ?? 0.5;
    const answers = {
      security_relevant: { type: 'noul', noul: rel },
      armed_or_state_actor: { type: 'noul', noul: rel },
      real_event: { type: 'noul', noul: 0.9 },
      international_scope: { type: 'noul', noul: rel },
      category: { type: 'choice', choice: rel > 0.5 ? 'conflict' : 'none', confidence: 0.8 },
    };
    for (const k of Object.keys(jev.WEIGHTS)) answers[k] = { type: 'score', score: rel * 4, confidence: 0.6 };
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 1000 } }) };
  };
}

test('requête : modèle épinglé, toutes les questions en un appel, pas la sortie de Haiku', async () => {
  jev._reset();
  const calls = [];
  await jev.observe([{ id: 1, title: 'Russian drones strike Odesa port', domain: 'reuters.com' }],
    [{ id: 1, keep: true, category: 'conflict', fr: 'NE PAS TRANSMETTRE' }], fakeFetch({}, calls));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'jev-1.14.0');
  assert.equal(calls[0].auth, 'Bearer test');
  assert.equal(Object.keys(calls[0].body.questions).length, 15);
  assert.ok(!JSON.stringify(calls[0].body.state).includes('NE PAS TRANSMETTRE'));
});

test('comparaison, désaccords, plafond et absence de doublons', async () => {
  jev._reset();
  const f = fakeFetch({ 'Russian drones strike Odesa port': 0.95, 'Grandmother kills her cat': 0.05, 'Ambiguous': 0.5 });
  const batch = [
    { id: 1, title: 'Russian drones strike Odesa port' },
    { id: 2, title: 'Grandmother kills her cat' },
    { id: 3, title: 'Ambiguous' },
    { id: 4, title: 'Over the cap' },
  ];
  const haiku = [{ id: 1, keep: true }, { id: 2, keep: true }, { id: 3, keep: false }, { id: 4, keep: true }];
  jev.observe(batch, haiku, f);
  await jev.observe(batch, haiku, f);               // second lot identique : ignoré
  const r = jev.report();
  assert.equal(r.summary.events, 3);
  assert.deepEqual(r.summary.matrix.keep, { keep: 1, analysis: 0, discard: 1, uncertain: 0 });
  assert.deepEqual(r.summary.matrix.discard, { keep: 0, analysis: 0, discard: 0, uncertain: 1 });
  assert.equal(r.disagreements.length, 2);
  assert.equal(r.summary.inputTokens, 3000);
  const odesa = r.items.find(i => i.id === '1');
  assert.equal(odesa.jev.scoreRaw, 95);
  assert.equal(odesa.jev.score, 100);          // recalé ×1,5, plafonné
  assert.equal(odesa.jev.parts.military_intensity.points, 13);
  assert.equal(jev.active(), false);
  assert.ok(jev.html(r).includes('Grandmother kills her cat'));
});

test('erreur API : comptée, sans planter', async () => {
  jev._reset();
  const bad = async () => ({ ok: false, status: 401, text: async () => 'unauthorized' });
  await jev.observe([{ id: 9, title: 'x' }], [{ id: 9, keep: true }], bad);
  assert.equal(jev.report().summary.errors, 1);
});

test('seuils après essai : garder dès 0,6, à vérifier entre 0,3 et 0,6', () => {
  const a = rel => ({ security_relevant: { noul: rel }, real_event: { noul: 0.9 } });
  assert.equal(jev.decide(a(0.62)).decision, 'keep');
  assert.equal(jev.decide(a(0.55)).decision, 'uncertain');
  assert.equal(jev.decide(a(0.25)).decision, 'discard');
});

test('espionnage / opérations hybrides : présents dans la définition et les exemples', () => {
  const t = jev.QUESTIONS.security_relevant.criteria.true;
  assert.ok(/espionage, sabotage/.test(t.definition));
  assert.ok(t.examples.some(x => /Russian handler/.test(x)));
  assert.equal(Object.values(jev.WEIGHTS).reduce((x, y) => x + y, 0).toFixed(2), '1.00');
});

test('analyses et tribunes : étiquette ANALYSE au lieu d\'écarter', () => {
  const a = (rel, real) => ({ security_relevant: { noul: rel }, real_event: { noul: real } });
  assert.equal(jev.decide(a(0.86, 0.11)).decision, 'analysis');   // « leçons des attentats de Mumbai »
  assert.equal(jev.decide(a(0.26, 0.11)).decision, 'discard');    // « la recette de Bukele ne marche pas »
  assert.equal(jev.decide(a(0.55, 0.20)).decision, 'uncertain');
});

test('décisions du 27/11 intégrées aux exemples', () => {
  const c = jev.QUESTIONS.security_relevant.criteria;
  for (const k of ['Chinese-made cars', '100,000 veterans', 'PLA top brass', 'OPEC']) assert.ok(c.true.examples.some(x => x.includes(k)), k);
  assert.ok(c.false.examples.some(x => /Arctic forum/.test(x)));
});
