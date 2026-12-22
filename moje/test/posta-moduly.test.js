// Pošta se skutečnými moduly, se kterými mluví přes ctx.api (MODULY.md kap. 1): Cesty, Úkoly (termíny), Dokumenty,
// Účty a AI (bez spárovaného AI počítače). Ověřuje, že předávané údaje odpovídají jejich kontraktu a nic se nezahodí.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestApp, fakeClock } from './helpers.js';
import { createPosta } from '../../finterm-terminal/hooks/moje/lib/mod/posta.js';
import cesty from '../../finterm-terminal/hooks/moje/lib/mod/cesty.js';
import ukoly from '../../finterm-terminal/hooks/moje/lib/mod/ukoly.js';
import dokumenty from '../../finterm-terminal/hooks/moje/lib/mod/dokumenty.js';
import ucty from '../../finterm-terminal/hooks/moje/lib/mod/ucty.js';
import ai from '../../finterm-terminal/hooks/moje/lib/mod/ai.js';
import { startImapServer, mailMessage, box } from './fixtures/mail/imap-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USER = 'jan@example.com', PASS = 'heslo-pro-aplikace-42';
const T0 = Date.parse('2026-12-21T09:00:00.000Z');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000, what = 'podmínka') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`nedočkal jsem se: ${what}`); await sleep(25); }
}

test('se skutečnými moduly: cesta k potvrzení, termín fikce, faktura v Dokumentech, návrh účtu z výsledku AI', async () => {
  const srv = await startImapServer({
    user: USER, pass: PASS,
    boxes: {
      INBOX: box(31, [
        { uid: 1, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: { raw: fs.readFileSync(path.join(HERE, 'fixtures', 'mail', 'cesty', 'let-zpatecni-jsonld.eml')) } },
        { uid: 2, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: mailMessage({ from: 'ISDS <notifikace@datovka.gov.cz>', subject: 'Nova zprava', text: 'Do datove schranky byla dodana zprava.', messageId: '<isds@datovka.gov.cz>' }) },
        { uid: 3, internalDate: Date.parse('2026-12-20T08:00:00Z'), msg: mailMessage({ from: 'Dodavatel <fakturace@dodavatel.example>', subject: 'Faktura 2026/118', text: 'Faktura na 1 210 Kč, splatnost 5. 1. 2027, VS 2026118.', messageId: '<f@dodavatel.example>', attachments: [{ name: 'faktura.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4\n% faktura 118\n') }] }) },
      ]),
    },
  });
  const t = await createTestApp({ clock: fakeClock(T0), modules: [cesty, ukoly, dokumenty, ucty, ai, createPosta({ connect: () => srv.connect(), timeout: 3000 })] });
  try {
    await t.setup();
    await t.sudo(); assert.equal((await t.post('/api/posta/zdroje', { kind: 'imap', address: USER, host: 'imap.seznam.cz', password: PASS })).status, 200);
    await t.post('/api/posta/nacist');
    const items = (await t.get('/api/posta/zpravy')).json.items;
    assert.equal(items.length, 3);
    const byS = s => items.find(i => i.subject.startsWith(s));
    assert.equal(t.ctx.api.ai.enabled(), false, 'bez spárovaného AI počítače');
    assert.equal(byS('Faktura').ai.status, 'vypnuto');

    const trips = t.ctx.col('tripItems').list();
    assert.equal(trips.length, 2, 'zpáteční let = dvě položky');
    assert.ok(trips.every(x => x.state === 'navrh' && x.source.type === 'mail' && x.source.ref === byS('Potvrzení').id));

    // oznámení bez ověřeného odesílatele (bez důvěryhodné hlavičky ověření): termín jen po potvrzení uživatelem
    assert.ok(!t.ctx.col('deadlines').list().some(d => d.sourceKey === `datovka-mail:${byS('Nova').id}`), 'neověřené oznámení termín samo nezaloží');
    assert.equal((await t.post(`/api/posta/zpravy/${byS('Nova').id}/datovka-termin`, {})).status, 200);
    const dl = t.ctx.col('deadlines').list().find(d => d.sourceKey === `datovka-mail:${byS('Nova').id}`);
    assert.ok(dl, 'termín fikce v hlídači po potvrzení');
    assert.equal(dl.date, '2026-12-30');
    assert.equal(dl.kind, 'datovka');

    const doc = await until(() => t.ctx.col('documents').list().find(d => d.source?.type === 'mail'), 4000, 'faktura v Dokumentech');
    assert.equal(doc.kind, 'faktura');
    const inv = (await t.get(`/api/posta/zpravy/${byS('Faktura').id}`)).json;
    assert.equal(inv.files[0].docId, doc.id);

    // výsledek třídění ve tvaru, jaký zapisuje modul ai
    await t.ctx.col('mails').patch(inv.id, { ai: { status: 'hotovo', model: 'test', at: new Date(T0).toISOString(), error: null, unsure: [], category: 'zaplatit', priority: 2, summary: 'Faktura za služby.', action: 'Zaplatit fakturu', deadline: '2027-01-05', needsReply: false, aiInstruction: false, invoice: { vendor: 'Dodavatel', ico: null, amount: 1210, currency: 'CZK', issued: null, due: '2027-01-05', vs: '2026118', account: null }, trip: [] } });
    const bill = await until(() => t.ctx.col('bills').list().find(b => b.mailId === inv.id), 4000, 'návrh účtu');
    assert.equal(bill.state, 'navrh');
    assert.equal(bill.amount, 1210);
    assert.equal(bill.docId, doc.id);
    await until(async () => (await t.get(`/api/posta/zpravy/${inv.id}`)).json.flow.invoice === 'navrzeno', 2000, 'stav faktury');

    await t.post(`/api/posta/zpravy/${byS('Nova').id}/stav`, { state: 'vyrizena' });
    assert.ok(!t.ctx.col('deadlines').list().some(d => d.sourceKey === `datovka-mail:${byS('Nova').id}` && d.state === 'aktivni'), 'vyřízené oznámení termín odebere');
    assert.ok(!t.logs.some(l => /^posta: (cesty|terminy|dokumenty|ucty)/.test(l)), `žádné odmítnutí od modulů: ${t.logs.filter(l => l.startsWith('posta:')).join('; ')}`);
  } finally { await t.close(); await srv.close(); }
});
