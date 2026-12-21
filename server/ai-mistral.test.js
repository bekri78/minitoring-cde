'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mistral = require('./ai-mistral');

test('Mistral : requête chat.completions et contenu en morceaux réassemblé', async () => {
  let sent;
  const fetchImpl = async (url, opts) => {
    sent = { url, body: JSON.parse(opts.body), auth: opts.headers.Authorization };
    return { ok: true, status: 200, text: async () => JSON.stringify({
      model: 'mistral-5-nano', usage: { prompt_tokens: 1000, completion_tokens: 200 },
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: [{ type: 'thinking', thinking: [] }, { type: 'text', text: '{"same":[3]}' }] } }] }) };
  };
  const r = await mistral.chat('k', { messages: [{ role: 'user', content: 'x' }], max_tokens: 100, thinking: { type: 'enabled' } }, { fetchImpl });
  assert.ok(sent.url.endsWith('/chat/completions'));
  assert.strictEqual(sent.body.model, 'mistral-5-nano');
  assert.strictEqual(sent.body.thinking, undefined);
  assert.strictEqual(sent.auth, 'Bearer k');
  assert.strictEqual(r.choices[0].message.content, '{"same":[3]}');
  assert.ok(Math.abs(mistral.costOf(r.usage) - (1000 * 0.105 + 200 * 0.30) / 1e6) < 1e-12);
});

test('Mistral : erreur HTTP remontée avec son code', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => 'rate limited' });
  await assert.rejects(mistral.chat('k', { messages: [] }, { fetchImpl }), e => e.status === 429);
});
