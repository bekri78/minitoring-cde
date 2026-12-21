'use strict';
/**
 * ai-mistral.js — Appel à l'API de Mistral AI (Mistral 5 Nano par défaut), au format
 * « chat.completions » (même forme que DeepSeek) : les modules existants n'ont rien à changer.
 *
 * Activation : AI_PROVIDER=mistral et MISTRAL_API_KEY dans Railway.
 * Mistral 5 est en préversion publique (17/12/2026) : en cas d'erreur, de délai dépassé,
 * de réponse vide ou tronquée, ai-cost-control.js rejoue la demande chez Claude Haiku.
 * Raisonnement : réglage par défaut du modèle (« high »), sauf MISTRAL_REASONING_EFFORT.
 */

const MODEL = process.env.MISTRAL_MODEL || 'mistral-5-nano';
const BASE  = (process.env.MISTRAL_BASE_URL || 'https://api.mistral.ai/v1').replace(/\/$/, '');
const PRICE = {                                   // $ par million de jetons (Mistral 5 Nano, prix de préversion)
  input:  Number(process.env.MISTRAL_PRICE_INPUT  || 0.105),
  cached: Number(process.env.MISTRAL_PRICE_CACHED || 0.0125),
  output: Number(process.env.MISTRAL_PRICE_OUTPUT || 0.30),
};

async function chat(apiKey, body, { timeoutMs = 120000, fetchImpl = fetch } = {}) {
  const request = { model: MODEL, ...body };
  delete request.thinking;                        // paramètres propres à DeepSeek
  if (process.env.MISTRAL_REASONING_EFFORT) request.reasoning_effort = process.env.MISTRAL_REASONING_EFFORT;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res, text;
  try {
    res = await fetchImpl(BASE + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request),
      signal: ctrl.signal,
    });
    text = await res.text();
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    const e = new Error('Mistral HTTP ' + res.status + ' ' + String(text).slice(0, 200));
    e.status = res.status;
    throw e;
  }
  const r = JSON.parse(text);
  // Le contenu peut arriver en morceaux (texte + raisonnement) : on ne garde que le texte
  const msg = r.choices?.[0]?.message;
  if (msg && Array.isArray(msg.content)) {
    msg.content = msg.content.filter(c => c && (c.type === 'text' || typeof c.text === 'string')).map(c => c.text || '').join('');
  }
  return r;
}

function costOf(usage = {}) {
  const prompt = usage.prompt_tokens || 0;
  const hit = usage.prompt_tokens_details?.cached_tokens || 0;
  return ((prompt - hit) * PRICE.input + hit * PRICE.cached + (usage.completion_tokens || 0) * PRICE.output) / 1e6;
}

module.exports = { chat, costOf, MODEL, PRICE };
