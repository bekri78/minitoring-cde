'use strict';
/**
 * jev-shadow.js — Essai comparatif Claude Haiku / Jev (TypeSafe), sans effet sur OGMA.
 *
 * Chaque lot d'événements GDELT que Haiku vient de trier (garder / écarter) est
 * aussi soumis à Jev. Les réponses de Jev ne modifient RIEN dans OGMA : elles
 * sont seulement comparées aux décisions de Haiku et journalisées ([jev-shadow]),
 * avec le score expliqué critère par critère.
 *
 * Pour chaque événement, une seule requête Jev porte toutes les questions
 * (Jev lit l'événement une fois et répond aux questions en parallèle) :
 *  - filtre  : 4 questions oui/non (noul) + 1 choix de catégorie ;
 *  - score   : 5 échelles 0-4, combinées dans le code (somme pondérée → 0-100).
 *
 * Activation : TYPESAFE_API_KEY présente et JEV_SHADOW=on (désactivé par défaut depuis la fin de l'essai).
 * Garde-fous : JEV_SHADOW_MAX_EVENTS (200), JEV_SHADOW_MAX_USD (0,05 $).
 * Pour relancer un essai : changer JEV_SHADOW_RUN (ex. « 2 »).
 * Résultats : GET /api/admin/jev-shadow?key=…  (HTML, ou &format=json).
 */

const fs = require('fs');
const path = require('path');

const API_URL = process.env.TYPESAFE_API_URL || 'https://api.typesafe.ai/v1/systemone';
// Dernière version publiée (1.14.0, 14/10/2026), épinglée pour que les seuils
// réglés pendant l'essai ne bougent pas en silence. Changer JEV_MODEL pour monter de version.
const MODEL = process.env.JEV_MODEL || 'jev-1.14.0';
const MAX_EVENTS = Number(process.env.JEV_SHADOW_MAX_EVENTS || 200);
const MAX_USD = Number(process.env.JEV_SHADOW_MAX_USD || 0.05);
const RUN = process.env.JEV_SHADOW_RUN || '3';   // 2 : réglages validés le 27/11, validation sur événements nouveaux
const CONCURRENCY = Number(process.env.JEV_SHADOW_CONCURRENCY || 4);
const PRICE_PER_MTOK = 0.042;                 // $ par million de jetons d'entrée ; sortie gratuite
// Seuils : 0,3 conseillé par TypeSafe pour « non » ; « oui » abaissé à 0,6 après l'essai du 27/11
// (0,7 laissait en « à vérifier » des cas évidents : drone au Koweït, arrestation Jaish-e-Mohammad…)
const KEEP_AT = Number(process.env.JEV_KEEP_AT || 0.6), DROP_AT = Number(process.env.JEV_DROP_AT || 0.3);
// Le score brut plafonne vers 60/100 (critère « victimes » rarement > 0) : affichage recalé ×1,5, plafonné à 100.
const SCORE_STRETCH = Number(process.env.JEV_SCORE_STRETCH || 1.5);

const key = () => (process.env.TYPESAFE_API_KEY || '').trim();
const stateFile = () => path.join(process.env.CACHE_DIR || '/data', 'jev-shadow.json');

// ── Questions ──────────────────────────────────────────────────────────────
const FILTER_QUESTIONS = {
  security_relevant: {
    type: 'noul',
    instructions: {
      question: 'Is this news event relevant to a military / geopolitical intelligence watch?',
      focus: 'Judge what the event IS, not the words it uses. Keyword overlap with war or terrorism vocabulary is not enough.',
    },
    criteria: {
      true: {
        definition: 'Armed conflict, strikes, shelling, military operations or deployments; naval, air or space activity with a military or strategic dimension; terrorism, hostage-taking, bombings; coups; sanctions; diplomatic or geopolitical crises; weapons, nuclear or missile programs; cyberattacks against states or critical infrastructure; espionage, sabotage, assassinations or hybrid operations carried out by or for a foreign state (including agents recruited by a foreign handler); security measures taken by armed forces against foreign-state threats (e.g. banning foreign-made vehicles or equipment from bases); mobilisation, conscription, reserve or veteran call-ups and other defence-readiness measures; purges, reshuffles or instability in the military command of a major power; state pressure on energy producers or markets for geopolitical ends (OPEC membership, oil embargoes, energy sanctions); violent unrest with geopolitical impact, including violent clashes between protesters and security forces in a NATO, EU or allied country.',
        examples: [
          'Russian drones strike the port of Odesa overnight',
          'Houthi missile targets a tanker in the Red Sea',
          'Chinese warships enter Taiwan contiguous zone',
          'Jihadist attack kills soldiers in northern Burkina Faso',
          'EU adopts new sanctions package against Iran',
          'SBU detains woman who poisoned a former border guard on orders of her Russian handler',
          'Austrian army bans Chinese-made cars from its barracks',
          'UK writes to 100,000 veterans about a possible recall to the armed forces',
          'Xi Jinping widens purge of the PLA top brass',
          'Washington pushes Venezuela and Iraq to leave OPEC',
          'Police and protesters clash in Tirana as crowds demand the prime minister\'s resignation',
        ],
      },
      false: {
        definition: 'Human-interest, local crime, domestic murder or family violence, police blotter, drug busts, accidents, natural disasters unrelated to conflict, sports, entertainment, business, routine politics or elections with no security dimension, labor strikes, health, education; announcements of future conferences, forums or press releases with no concrete security action.',
        examples: [
          'Grandmother kills her cat after a dispute with neighbours',
          'Striker leads the attack as United bomb Chelsea 4-0',
          'Police seize 2 kg of cocaine in a local raid',
          'Teachers go on strike over pay',
          'New war film tops the box office',
          'Arctic forum 2027 will focus on regional development and national security',
        ],
      },
    },
  },
  armed_or_state_actor: {
    type: 'noul',
    instructions: 'Is a state (government, armed forces, intelligence service) or an organised armed group (militia, insurgents, terrorist organisation) a main actor of this event?',
    criteria: {
      true: 'A government, army, navy, air force, intelligence service, militia, rebel or terrorist group acts or is directly targeted.',
      false: 'Only private individuals, companies, local police on ordinary crime, sports teams, or celebrities are involved.',
    },
  },
  real_event: {
    type: 'noul',
    instructions: 'Does this item report a concrete, recent, real-world event (something that happened or was announced)?',
    criteria: {
      true: 'A factual report of a recent action, incident, decision or statement.',
      false: 'Opinion or analysis piece, anniversary or history, review of a film/book/game, metaphorical use of war vocabulary, generic explainer, or a title that is only a code description with no real headline.',
    },
  },
  international_scope: {
    type: 'noul',
    instructions: 'Does this event have a geopolitical scope beyond a purely local or domestic matter?',
    criteria: {
      true: 'Involves several states, a conflict zone, a strategic region, international security, or could affect relations between states.',
      false: 'Purely local or domestic matter with no effect beyond the town, region or country.',
    },
  },
  category: {
    type: 'choice',
    instructions: 'Which category best describes this event for an intelligence watch?',
    criteria: {
      terrorism: 'Terrorist attacks, hostage-taking, IEDs, bombings by non-state groups. Not ordinary crime.',
      military: 'Military operations, deployments, exercises, naval/air/space military activity, weapons programs.',
      conflict: 'Ongoing armed conflict between parties: clashes, strikes, shelling, front-line events.',
      protest: 'Protests or unrest with violence or geopolitical impact. Not labor strikes.',
      cyber: 'Cyberattacks against states, armed forces or critical infrastructure.',
      strategic: 'Sanctions, coups, diplomatic crises, alliances, nuclear diplomacy, strategic tensions.',
      crisis: 'Humanitarian or political crisis directly linked to conflict or instability.',
      incident: 'Isolated security incident (border incident, interception, explosion) not fitting other categories.',
      none: 'Not relevant to a military / geopolitical watch.',
    },
  },
};

const SCORE_QUESTIONS = {
  military_intensity: {
    type: 'score',
    instructions: 'How intense is the military or armed activity described?',
    criteria: [
      'None: no armed or military activity',
      'Low: statement, posture, routine exercise or patrol',
      'Moderate: deployment, interception, isolated armed incident',
      'High: strikes, clashes or attacks causing damage',
      'Very high: large-scale offensive, massive strikes, major battle',
    ],
  },
  casualties: {
    type: 'score',
    instructions: 'What human toll is reported?',
    criteria: [
      'None reported',
      'Injuries only, or 1 to 2 deaths',
      '3 to 20 deaths',
      '21 to 100 deaths',
      'More than 100 deaths, or mass-casualty event',
    ],
  },
  escalation: {
    type: 'score',
    instructions: 'How much does this event signal escalation between actors?',
    criteria: [
      'De-escalation or neutral (talks, ceasefire holding)',
      'Status quo, routine rhetoric',
      'Hardening: threats, ultimatums, new sanctions',
      'Clear escalation: new front, new weapon type, strike on new target',
      'Major escalation: direct state-on-state confrontation, nuclear threat, war declaration',
    ],
  },
  strategic_sensitivity: {
    type: 'score',
    instructions: 'How strategically sensitive is the location or target?',
    criteria: [
      'No strategic location or target',
      'Ordinary location in a known tension area',
      'Border area, contested territory or military base',
      'Critical infrastructure (energy, port, strait, capital city) or key choke point',
      'Nuclear site, top leadership, or global choke point (Hormuz, Bab-el-Mandeb, Taiwan Strait)',
    ],
  },
  international_involvement: {
    type: 'score',
    instructions: 'How many and which external actors are involved?',
    criteria: [
      'Purely domestic',
      'One foreign actor mentioned or affected',
      'Regional powers involved',
      'A major power (US, China, Russia, EU, NATO) directly involved',
      'Several major powers in direct opposition',
    ],
  },
};

// Poids du score composite (somme = 1). Réglables sans toucher aux questions.

// v2 (27/11, demande des analystes : 5 critères trop légers) — 5 critères de plus.
Object.assign(SCORE_QUESTIONS, {
  weapons: {
    type: 'score',
    instructions: 'What is the most significant type of weapon or means used or explicitly threatened in this event?',
    criteria: [
      'None: no weapon involved',
      'Small arms, knives, crude devices, riots',
      'Artillery, rockets, mortars, armoured vehicles, short-range drones',
      'Ballistic or cruise missiles, long-range strike drones, warships or combat aircraft firing',
      'Nuclear, chemical, biological or radiological means, or hypersonic weapons',
    ],
  },
  targets: {
    type: 'score',
    instructions: 'What kind of target is hit or directly threatened?',
    criteria: [
      'No target',
      'Isolated individuals or minor property',
      'Military position, base, vessel or aircraft',
      'Critical infrastructure: energy, ports, shipping, communications, government sites',
      'Civilian population at large, or national leadership',
    ],
  },
  novelty: {
    type: 'score',
    instructions: 'How new is this event compared with the known situation (a break in the pattern versus routine continuation)?',
    criteria: [
      'Routine: recurring statement or ongoing situation with nothing new',
      'Continuation of a known trend',
      'Notable development within a known crisis',
      'First occurrence: new actor, new area, new weapon or new type of action',
      'Strategic break: a situation changes in nature (war starts, ceasefire collapses, alliance shift)',
    ],
  },
  extent: {
    type: 'score',
    instructions: 'What is the geographic and temporal extent of the event?',
    criteria: [
      'Single point, one-off',
      'One town or area',
      'Several areas of one region, or lasting several days',
      'Several regions or a whole front',
      'Several countries or theatres at once',
    ],
  },
  french_european_interests: {
    type: 'score',
    instructions: 'How directly are French or European interests affected (French or European forces, nationals, allies, bases, trade routes, energy supply)?',
    criteria: [
      'Not affected',
      'Indirect or distant link',
      'European or NATO partners concerned, or European trade routes or energy affected',
      'French nationals, French companies or French partners directly affected',
      'French or European armed forces, bases or territory directly involved or targeted',
    ],
  },
});

// Poids v2, recalés après l'essai n° 3 (128 événements, nuit du 27 au 28/11) : armement
// corrélé à l'intensité militaire (0,71) et ampleur peu sûre (confiance moyenne 0,34) → allégés ;
// rupture, zone et intérêts français/européens renforcés. Somme = 1.
const WEIGHTS = {
  military_intensity: 0.13,
  casualties: 0.12,
  weapons: 0.06,
  targets: 0.08,
  escalation: 0.14,
  novelty: 0.12,
  extent: 0.04,
  strategic_sensitivity: 0.13,
  international_involvement: 0.09,
  french_european_interests: 0.09,
};

const QUESTIONS = { ...FILTER_QUESTIONS, ...SCORE_QUESTIONS };

// ── Contenu soumis (state) : uniquement les données GDELT, pas la sortie de Haiku ──
function buildState(e) {
  // Article Google News (google-news-rss.js) : « domain » y désigne le thème, pas le site
  if (String(e.id || '').startsWith('gnews-')) {
    const st = { title: e.title || '', source: e.source || null, url: e.url || null, location: e.location || null,
      news_topic: e.domain || null, event_type: e.eventType || null };
    Object.keys(st).forEach(k => { if (st[k] == null) delete st[k]; });
    return st;
  }
  const st = {
    title: e.originalTitle || e.title || '',
    source_domain: e.domain || null,
    url: e.url || null,
    country: e.country || null,
    country_code: e.countryCode || null,
    actor1: e.actor1 || null,
    actor2: e.actor2 || null,
    gdelt_category: e.category || null,
    cameo_event_code: e.eventCode || null,
  };
  if (e.isFallbackTitle) st.warning = 'The title is a generic GDELT code description, not the real article headline: treat it as weak evidence.';
  return st;
}

// ── Lecture d'une réponse Jev ──────────────────────────────────────────────
function decide(answers) {
  const p = n => (answers[n] && typeof answers[n].noul === 'number' ? answers[n].noul : null);
  const rel = p('security_relevant'), real = p('real_event');
  // keep : fait pertinent ; analysis : sujet pertinent mais analyse / tribune / rétrospective
  // (gardée avec l'étiquette ANALYSE, décision du 27/11) ; discard ; uncertain : entre les seuils.
  let decision = 'uncertain';
  if (rel != null && real != null) {
    if (rel < DROP_AT) decision = 'discard';
    else if (rel >= KEEP_AT) decision = real >= 0.5 ? 'keep' : 'analysis';
  }
  const parts = {};
  let total = 0, weightSum = 0;
  for (const [name, w] of Object.entries(WEIGHTS)) {
    const a = answers[name];
    if (!a || typeof a.score !== 'number') continue;
    const n = a.score / 4;                       // normalisé 0-1
    parts[name] = { level: Math.round(a.score * 10) / 10, confidence: a.confidence ?? null, points: Math.round(n * w * 100) };
    total += n * w; weightSum += w;
  }
  const cat = answers.category || {};
  return {
    decision,
    p: {
      security_relevant: rel,
      armed_or_state_actor: p('armed_or_state_actor'),
      real_event: real,
      international_scope: p('international_scope'),
    },
    category: cat.choice || null,
    categoryConfidence: cat.confidence ?? null,
    scoreRaw: weightSum ? Math.round((total / weightSum) * 100) : null,
    score: weightSum ? Math.min(100, Math.round((total / weightSum) * 100 * SCORE_STRETCH)) : null,
    parts,
  };
}

async function callJev(state, fetchImpl = fetch) {
  const res = await fetchImpl(API_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, state, questions: QUESTIONS }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  if (!res.ok) { const e = new Error('HTTP ' + res.status + ' ' + text.slice(0, 200)); e.status = res.status; throw e; }
  return JSON.parse(text);
}

// ── État persistant ────────────────────────────────────────────────────────
let st = null;
function load() {
  if (st) return st;
  try { st = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { st = null; }
  if (!st || st.run !== RUN) st = { run: RUN, model: MODEL, startedAt: null, usd: 0, inputTokens: 0, errors: 0, items: [] };
  return st;
}
function save() {
  try { fs.mkdirSync(path.dirname(stateFile()), { recursive: true }); fs.writeFileSync(stateFile(), JSON.stringify(st)); } catch { /* journal seul */ }
}

// Essai terminé (27/11) : désactivé par défaut, JEV_SHADOW=on pour relancer une comparaison.
function active() {
  if (!key() || String(process.env.JEV_SHADOW || '').toLowerCase() !== 'on') return false;
  const s = load();
  return s.items.length < MAX_EVENTS && s.usd < MAX_USD;
}

/**
 * batch   : événements envoyés à Haiku ; results : réponses de Haiku ({id, keep, category}).
 * Appelé sans await depuis filterEventsWithAI : n'a aucun effet sur le flux OGMA.
 */
async function _observe(batch, results, fetchImpl = fetch) {
  if (!active()) return;
  const s = load();
  if (!s.startedAt) s.startedAt = Date.now();
  const byId = new Map((results || []).filter(r => r && r.id != null).map(r => [String(r.id), r]));
  const seen = new Set(s.items.map(i => i.id));
  const todo = batch.filter(e => byId.has(String(e.id)) && !seen.has(String(e.id)))
    .slice(0, Math.max(0, MAX_EVENTS - s.items.length));

  for (let i = 0; i < todo.length; i += CONCURRENCY) {
    if (s.usd >= MAX_USD) break;
    await Promise.all(todo.slice(i, i + CONCURRENCY).map(async e => {
      const h = byId.get(String(e.id));
      const t0 = Date.now();
      try {
        const r = await callJev(buildState(e), fetchImpl);
        const tok = Number(r.usage && r.usage.input_tokens) || 0;
        s.inputTokens += tok;
        s.usd += tok * PRICE_PER_MTOK / 1e6;
        if (r.model) s.model = r.model;
        const item = {
          id: String(e.id), at: Date.now(), ms: Date.now() - t0,
          title: e.originalTitle || e.title || '', url: e.url || null, domain: e.domain || null,
          fallbackTitle: Boolean(e.isFallbackTitle),
          haiku: { keep: h.keep !== false, category: h.category || null },
          jev: decide(r.answers || {}),
        };
        s.items.push(item);
        // Une ligne par événement : relecture possible depuis les journaux, sans clé d'accès
        console.log('[jev-shadow:item] ' + JSON.stringify(item));
      } catch (err) {
        s.errors++;
        console.warn('[jev-shadow] appel Jev échoué :', String(err.message || err).slice(0, 200));
      }
    }));
  }
  save();
  const r = report();
  console.log('[jev-shadow] ' + JSON.stringify(r.summary));
  if (s.items.length >= MAX_EVENTS) console.log('[jev-shadow] essai terminé');
}

// Les lots arrivent sans await : on les traite l'un après l'autre (pas de doublon, plafond respecté).
let chain = Promise.resolve();
function observe(batch, results, fetchImpl = fetch) {
  chain = chain.then(() => _observe(batch, results, fetchImpl)).catch(e => console.warn('[jev-shadow]', e.message));
  return chain;
}

// ── Rapport ────────────────────────────────────────────────────────────────
function report() {
  const s = load();
  const m = { keep: { keep: 0, analysis: 0, discard: 0, uncertain: 0 }, discard: { keep: 0, analysis: 0, discard: 0, uncertain: 0 } };
  const disagreements = [];
  for (const it of s.items) {
    const hk = it.haiku.keep ? 'keep' : 'discard';
    m[hk][it.jev.decision]++;
    const jk = it.jev.decision === 'analysis' ? 'keep' : it.jev.decision;
    if (jk !== hk) disagreements.push(it);
  }
  const n = s.items.length;
  const agree = m.keep.keep + m.keep.analysis + m.discard.discard;
  const decided = n - m.keep.uncertain - m.discard.uncertain;
  return {
    summary: {
      model: s.model, events: n, errors: s.errors,
      agreementOnDecided: decided ? Math.round(100 * agree / decided) : null,
      uncertainPct: n ? Math.round(100 * (m.keep.uncertain + m.discard.uncertain) / n) : null,
      matrix: m, inputTokens: s.inputTokens, usd: Math.round(s.usd * 10000) / 10000,
      avgMs: n ? Math.round(s.items.reduce((a, i) => a + i.ms, 0) / n) : null,
    },
    disagreements,
    items: s.items,
  };
}

const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = v => (v == null ? '–' : Math.round(v * 100) + ' %');

function html(r) {
  const s = r.summary;
  const rows = r.disagreements.map(it => {
    const parts = Object.entries(it.jev.parts).map(([k, v]) => esc(k) + ' ' + v.level + '/4 (' + v.points + ' pts)').join('<br>');
    return '<tr><td>' + (it.url ? '<a href="' + esc(it.url) + '" target="_blank" rel="noopener">' + esc(it.title) + '</a>' : esc(it.title)) +
      (it.fallbackTitle ? ' <em>(titre générique)</em>' : '') + '<br><small>' + esc(it.domain) + '</small></td>' +
      '<td>' + (it.haiku.keep ? 'garder' : 'écarter') + '<br><small>' + esc(it.haiku.category) + '</small></td>' +
      '<td>' + ({ keep: 'garder', analysis: 'ANALYSE', discard: 'écarter', uncertain: 'à vérifier' }[it.jev.decision]) + '<br><small>' + esc(it.jev.category) + '</small></td>' +
      '<td><small>pertinence ' + pct(it.jev.p.security_relevant) + '<br>acteur armé/étatique ' + pct(it.jev.p.armed_or_state_actor) +
      '<br>fait réel ' + pct(it.jev.p.real_event) + '<br>portée internationale ' + pct(it.jev.p.international_scope) + '</small></td>' +
      '<td><b>' + (it.jev.score == null ? '–' : it.jev.score) + '</b><br><small>' + parts + '</small></td></tr>';
  }).join('');
  return '<!doctype html><meta charset="utf-8"><title>Essai Jev</title><style>body{font:13px sans-serif;background:#0a0f16;color:#c8d8e8;margin:20px}' +
    'table{border-collapse:collapse;width:100%}td,th{border:1px solid #1a2a3a;padding:6px;vertical-align:top}a{color:#00d4ff}small{color:#7a9aaa}</style>' +
    '<h2>Essai Jev ' + esc(s.model) + ' vs Haiku — ' + s.events + ' événements</h2>' +
    '<p>Accord sur les cas tranchés : <b>' + (s.agreementOnDecided ?? '–') + ' %</b> · à vérifier : ' + (s.uncertainPct ?? '–') + ' % · erreurs : ' + s.errors +
    ' · coût : ' + s.usd + ' $ (' + s.inputTokens + ' jetons) · ' + (s.avgMs ?? '–') + ' ms/événement</p>' +
    '<p>Haiku garder → Jev garder ' + s.matrix.keep.keep + ' / analyse ' + s.matrix.keep.analysis + ' / écarter ' + s.matrix.keep.discard + ' / à vérifier ' + s.matrix.keep.uncertain +
    ' · Haiku écarter → Jev garder ' + s.matrix.discard.keep + ' / analyse ' + s.matrix.discard.analysis + ' / écarter ' + s.matrix.discard.discard + ' / à vérifier ' + s.matrix.discard.uncertain + '</p>' +
    '<h3>Désaccords (' + r.disagreements.length + ')</h3><table><tr><th>Événement</th><th>Haiku</th><th>Jev</th><th>Probabilités Jev</th><th>Score Jev</th></tr>' + rows + '</table>';
}

module.exports = {
  KEEP_AT, DROP_AT, SCORE_STRETCH,
  observe, report, html, active, buildState, decide, callJev, QUESTIONS, WEIGHTS, MODEL,
  _reset: () => { st = null; chain = Promise.resolve(); try { fs.unlinkSync(stateFile()); } catch { /* absent */ } },
};
