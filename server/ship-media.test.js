'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-media-'));
const media = require('./ship-media');

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
function img(ct = 'image/jpeg', size = 2000) {
  return { ok: true, status: 200, headers: { get: () => ct }, arrayBuffer: async () => new Uint8Array(size).buffer };
}
const json = o => ({ ok: true, status: 200, json: async () => o, headers: { get: () => 'application/json' } });

test('Wikidata par MMSI : photo exacte, téléchargée en base64, puis servie par le cache', async () => {
  media._reset();
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (url.includes('query.wikidata.org')) return json({ results: { bindings: [{ item: { value: 'https://www.wikidata.org/wiki/Q1' }, itemLabel: { value: 'HMS Duncan (D37)' }, image: { value: 'http://commons.wikimedia.org/wiki/Special:FilePath/Duncan.jpg' }, article: { value: 'https://en.wikipedia.org/wiki/HMS_Duncan_(D37)' } }] } });
    if (url.includes('Special:FilePath')) return img();
    throw new Error('inattendu ' + url);
  };
  const r = await media.resolve('235089999', 'HMS DUNCAN', 'GBR', f);
  assert.equal(r.ok, true);
  assert.equal(r.source, 'wikidata');
  assert.ok(r.src.startsWith('https://') && r.src.endsWith('?width=320'));
  assert.ok(r.b64.startsWith('data:image/jpeg;base64,'));
  const n = calls.length;
  await media.resolve('235089999', 'HMS DUNCAN', 'GBR', f);
  assert.equal(calls.length, n, 'cache');
});

test('Wikipédia par nom sans préfixe : préfixe déduit du pavillon, article au présent sur un navire', async () => {
  media._reset();
  const f = async (url) => {
    if (url.includes('wikidata')) return json({ results: { bindings: [] } });
    if (url.includes('en.wikipedia.org/w/api.php')) {
      assert.ok(decodeURIComponent(url).includes('intitle:"USS GERALD R. FORD"'));
      return json({ query: { pages: {
        1: { index: 1, title: 'USS Gerald R. Ford', thumbnail: { source: 'https://upload.wikimedia.org/x/320px-Ford.jpg' }, extract: 'USS Gerald R. Ford is an aircraft carrier of the United States Navy.' },
        2: { index: 2, title: 'USS Gerald R. Ford (old)', thumbnail: { source: 'x' }, extract: 'was a ship' },
      } } });
    }
    if (url.includes('upload.wikimedia.org')) return img();
    throw new Error('inattendu ' + url);
  };
  const r = await media.resolve('338999000', 'GERALD R. FORD', 'USA', f);
  assert.equal(r.ok, true);
  assert.equal(r.title, 'USS Gerald R. Ford');
  assert.equal(r.source, 'wikipedia');
});

test('préfixe incohérent avec le pavillon, ou article hors sujet : pas de photo, drapeau en repli', async () => {
  media._reset();
  const f = async (url) => {
    if (url.includes('wikidata')) return json({ results: { bindings: [] } });
    if (url.includes('flagcdn.com')) return img('image/png', 300);
    if (url.includes('wikipedia')) return json({ query: { pages: { 1: { index: 1, title: 'FS Courbet', thumbnail: { source: 's' }, extract: 'FS Courbet is a French football club.' } } } });
    throw new Error('inattendu ' + url);
  };
  const a = await media.resolve('227000001', 'HMS SOMETHING', 'FRA', f);
  assert.equal(a.ok, false);
  assert.ok(a.flagB64.startsWith('data:image/png;base64,'));
  const b = await media.resolve('227000002', 'COURBET', 'FRA', f);
  assert.equal(b.ok, false, 'pas un navire');
});

test('erreur réseau : pas mise en cache, réessai au prochain appel ; image trop lourde refusée', async () => {
  media._reset();
  let n = 0;
  const down = async () => { n++; throw new Error('ECONNRESET'); };
  await media.resolve('211000003', 'X', 'DEU', down);
  const before = n;
  await media.resolve('211000003', 'X', 'DEU', down);
  assert.ok(n > before, 'réessayé');
  media._reset();
  const heavy = async (url) => url.includes('wikidata')
    ? json({ results: { bindings: [{ image: { value: 'https://commons.wikimedia.org/wiki/Special:FilePath/a.jpg' } }] } })
    : img('image/jpeg', 400 * 1024);
  const r = await media.resolve('211000004', '', 'XXX', heavy);
  assert.equal(r.ok, false);
});

test('Wikidata sans libellé : le nom AIS remplace l\'identifiant Q…', async () => {
  media._reset();
  const f = async (url) => url.includes('wikidata')
    ? json({ results: { bindings: [{ item: { value: 'https://www.wikidata.org/wiki/Q6719921' }, itemLabel: { value: 'Q6719921' }, image: { value: 'https://commons.wikimedia.org/wiki/Special:FilePath/p.jpg' } }] } })
    : img();
  const r = await media.resolve('235086758', 'HMS PROTECTOR', 'GBR', f);
  assert.equal(r.title, 'HMS PROTECTOR');
});
