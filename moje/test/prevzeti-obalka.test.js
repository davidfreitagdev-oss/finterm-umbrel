// Obálka: záchranný klíč se pozná přesně přes ctx.vault.isRecoveryKey (ne jen podle 10bitových kontrolních znaků),
// limit trezoru 429 RATE_LIMIT má srozumitelnou hlášku a klíč se nikdy neuloží ani nezapíše do souborů aplikace.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import obalka, { findSecrets, secretHints } from '../../finterm-terminal/hooks/moje/lib/mod/obalka.js';
import { createTestApp } from './helpers.js';

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Řetězec ve tvaru záchranného klíče s platnými kontrolními znaky, ale k žádnému trezoru (výpočet jako v lib/vault.js). */
function foreignKey() {
  for (;;) {
    const raw = crypto.randomBytes(20);
    let out = '', acc = 0, bits = 0;
    for (const byte of raw) {
      acc = (acc << 8) | byte;
      bits += 8;
      while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; acc &= (1 << bits) - 1; }
    }
    const h = crypto.createHash('sha256').update('moje/v1/recovery-check').update(raw).digest();
    const v = (h[0] << 2) | (h[1] >> 6);
    const key = out + B32[v >> 5] + B32[v & 31];
    if (/\d/.test(key) && /[A-Z]/.test(key)) return key.match(/.{1,4}/g).join('-');
  }
}

async function ready(t) {
  const stub = { name: 'nahrady', init(ctx) { ctx.api.terminy = { upsert: async () => {}, remove: async () => {} }; } };
  const app = await createTestApp({ modules: [stub, obalka] });
  t.after(app.close);
  const { recoveryKey } = await app.setup();
  await app.sudo();
  return { app, recoveryKey };
}

const SECTIONS = { klic: 'Vytištěný klíč je v trezoru v ložnici.', prani: 'Postarat se o kocoura.' };

/** Žádný soubor aplikace (deník, audit, log) nesmí obsahovat klíč v čitelné podobě. */
function assertNowhere(dir, key) {
  const forms = [key, key.replace(/-/g, ''), key.toLowerCase()];
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of walk(dir)) {
    const s = fs.readFileSync(f).toString('latin1');
    for (const x of forms) assert.equal(s.includes(x), false, `${path.basename(f)} obsahuje klíč`);
  }
}

test('cizí řetězec s platnými kontrolními znaky není klíč tohoto trezoru: varování jako u hesla a jde potvrdit (revize)', async t => {
  const { app, recoveryKey } = await ready(t);
  const other = foreignKey();
  assert.deepEqual(secretHints(other), [{ kind: 'klic', line: 1 }], 'samotné kontrolní znaky ho za klíč považují');
  const text = `Kopie čísla z jiné aplikace:\n${other}`;
  let r = await app.put('/api/obalka', { sections: { ...SECTIONS, digitalni: text } });
  assert.equal(r.status, 422);
  assert.equal(r.json.code, 'HESLO', 'dřív KLIC a uložit nešlo vůbec');
  assert.match(r.json.error, /Na 2\. řádku části „Digitální účty“/);
  r = await app.put('/api/obalka', { sections: { ...SECTIONS, digitalni: text }, confirm: true });
  assert.equal(r.status, 200, r.text);
  // skutečný klíč trezoru se dál odmítne i s potvrzením, v jakémkoli zápisu
  for (const k of [recoveryKey, recoveryKey.toLowerCase(), recoveryKey.replace(/-/g, ' ')]) {
    r = await app.put('/api/obalka', { sections: { ...SECTIONS, digitalni: `${other}\n${k}` }, rev: r.json.data?.rev ?? null, confirm: true });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'KLIC');
    assert.match(r.json.error, /Na 2\. řádku části „Digitální účty“ je záchranný klíč/);
    assert.equal(r.text.toUpperCase().includes(recoveryKey.replace(/-/g, '').slice(0, 8)), false, 'klíč se nevrací v hlášce');
  }
  assert.equal(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/i.test(app.logs.join('\n')), false, 'v logu nic ve tvaru klíče');
  await app.app.stop();
  assertNowhere(app.dir, recoveryKey);
});

test('findSecrets: ověřují se jen kandidáti s platnými kontrolními znaky, nejvýš 5; další se berou jako klíč', async () => {
  const asked = [];
  const no = async k => { asked.push(k); return false; };
  // tvar klíče s chybnou kontrolou trezor vůbec nezatěžuje
  assert.deepEqual(await findSecrets(['ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-AB', null, 'běžný text'], no), [[{ kind: 'heslo', line: 1 }], [], []]);
  assert.equal(asked.length, 0);
  const keys = Array.from({ length: 6 }, foreignKey);
  const hits = await findSecrets([keys.slice(0, 3).join('\n'), keys.slice(3).join('\n')], no);
  assert.equal(asked.length, 5);
  assert.deepEqual(hits[0].map(x => x.kind), ['heslo', 'heslo', 'heslo']);
  assert.deepEqual(hits[1].map(x => x.kind), ['heslo', 'heslo', 'klic'], 'šestý kandidát bez kontroly = klíč (raději neuložit)');
  const mine = keys[1];
  assert.deepEqual(await findSecrets([`a\n${mine}`], async k => k === mine.replace(/-/g, '')), [[{ kind: 'klic', line: 2 }]]);
});

test('limit kontrol trezoru: 429 RATE_LIMIT s českou hláškou a Retry-After, nic se neuloží', async t => {
  const { app } = await ready(t);
  let r = await app.put('/api/obalka', { sections: SECTIONS });
  assert.equal(r.status, 200, r.text);
  const rev = r.json.data.rev;
  // 6 uložení po 5 kandidátech = 30 kontrol (limit trezoru za minutu)
  for (let i = 0; i < 6; i++) {
    r = await app.put('/api/obalka', { sections: { ...SECTIONS, ucty: Array.from({ length: 5 }, foreignKey).join('\n') }, rev });
    assert.equal(r.json.code, 'HESLO', `pokus ${i + 1}`);
  }
  const blocked = foreignKey();
  r = await app.put('/api/obalka', { sections: { ...SECTIONS, ucty: `Účet: ${blocked}` }, rev, confirm: true });
  assert.equal(r.status, 429);
  assert.equal(r.json.code, 'RATE_LIMIT');
  assert.match(r.json.error, /^Obálku teď nejde zkontrolovat, jestli v ní není záchranný klíč: .*Nic se neuložilo\. Zkuste ji uložit znovu za \d+ s\.$/);
  assert.match(r.headers['retry-after'], /^\d+$/);
  assert.equal(r.text.includes(blocked), false);
  const saved = (await app.get('/api/obalka')).json;
  assert.equal(saved.data.rev, rev, 'nic se neuložilo');
  assert.equal(saved.data.sections.ucty ?? null, null);
  // text bez kandidátů na klíč limit nepotřebuje a uloží se
  r = await app.put('/api/obalka', { sections: { ...SECTIONS, ucty: 'Spořicí účet u banky Příklad.' }, rev });
  assert.equal(r.status, 200, r.text);
});
