// Čtení ZFO (lib/zfo.js): syntetické vzorky z podkladů, nepřátelské vstupy a výpočet lhůt.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZfoError, cmsContent, computeDeadline, easter, fictionDay, isWorkday, readZfo, safeName } from '../../finterm-terminal/hooks/moje/lib/zfo.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'datovka');
const fixture = name => fs.readFileSync(path.join(DIR, name));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// otisky XML, které vrací oficiální příkaz `openssl cms -verify -noverify -binary -inform DER` (spočítané jednou nad vzorky)
const OPENSSL = {
  'prijata-der.zfo': 'f5046796d14df298d21bb41521523c3fbd3290b01f5351dbfebd9124aadc144e',
  'prijata-isds-ber.zfo': 'f5046796d14df298d21bb41521523c3fbd3290b01f5351dbfebd9124aadc144e',
  'prijata-openssl-stream.zfo': 'f5046796d14df298d21bb41521523c3fbd3290b01f5351dbfebd9124aadc144e',
  'prijata-isds-ber-rsa-pkcs1.zfo': 'f5046796d14df298d21bb41521523c3fbd3290b01f5351dbfebd9124aadc144e',
  'odeslana-isds-ber.zfo': '50ccc8667a40b41954c3653249b6e7ef9fa68aa140db549a5595873f31fc4f70',
  'dorucenka-fikce.zfo': '7aa0dcda08f59cd2e2408dd0203f4bf7f7a0de1ad874c8e6eee11962649e726b',
  'vnorena-zfo.zfo': 'a3e3980fb51829cd437e908018301b414bc30217e85d9db5afe0ce64e5af701d',
};

/* ---------- stavba vlastních souborů ---------- */

const len = n => {
  if (n < 128) return Buffer.from([n]);
  const b = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 255);
  return Buffer.from([0x80 | b.length, ...b]);
};
const tlv = (tag, ...parts) => { const c = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(c.length), c]); };
const oid = hex => tlv(0x06, Buffer.from(hex, 'hex'));
const SIGNED = '2a864886f70d010702', DATA = '2a864886f70d010701';

/** Nepodepsaný CMS SignedData (bez podepisujících) s obsahem rozsekaným po kouscích, jako ve vzorku ISDS. */
function cms(xml, chunk = 1000) {
  const pieces = [];
  for (let p = 0; p < xml.length; p += chunk) pieces.push(tlv(0x04, xml.subarray(p, p + chunk)));
  const content = tlv(0xa0, Buffer.concat([Buffer.from([0x24, 0x80]), ...pieces, Buffer.from([0, 0])]));
  const sd = tlv(0x30, tlv(0x02, Buffer.from([1])), tlv(0x31), tlv(0x30, oid(DATA), content), tlv(0x31));
  return tlv(0x30, oid(SIGNED), tlv(0xa0, sd));
}

function message({ subject = 'Výzva k doplnění', files = [], extra = '', head = '' } = {}) {
  const f = files.map(x => `<p:dmFile dmMimeType="${x.mime ?? 'application/pdf'}" dmFileDescr="${x.name}" dmFileMetaType="${x.role ?? 'main'}">${x.xml !== undefined ? `<p:dmXMLContent>${x.xml}</p:dmXMLContent>` : `<p:dmEncodedContent>${x.b64}</p:dmEncodedContent>`}</p:dmFile>`).join('');
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${head}<q:MessageDownloadResponse xmlns:q="http://isds.czechpoint.cz/v20/message" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><q:dmReturnedMessage><p:dmDm xmlns:p="http://isds.czechpoint.cz/v20"><p:dmID>9900000123</p:dmID><p:dmSender>Úřad Ukázkov</p:dmSender><p:dmAnnotation>${subject}</p:dmAnnotation>${extra}<p:dmFiles>${f}</p:dmFiles></p:dmDm><q:dmDeliveryTime>2026-12-02T09:14:05.120+01:00</q:dmDeliveryTime><q:dmAcceptanceTime>2026-12-03T10:02:11.001+01:00</q:dmAcceptanceTime><q:dmMessageStatus>6</q:dmMessageStatus></q:dmReturnedMessage></q:MessageDownloadResponse>`);
}

const rejects = (buf, code) => {
  let err;
  try { readZfo(buf); } catch (e) { err = e; }
  assert.ok(err instanceof ZfoError, `čekám ZfoError, přišlo ${err?.name ?? 'nic'}`);
  if (code) assert.equal(err.code, code, err.message);
  return err;
};

/* ---------- vzorky ---------- */

test('vzorky: obsah je stejný jako z oficiálního příkazu openssl cms', () => {
  for (const [name, hash] of Object.entries(OPENSSL)) assert.equal(sha(cmsContent(fixture(name))), hash, name);
});

test('přijatá zpráva: obálka, přílohy, doručení a pečeť ve všech kódováních', () => {
  for (const name of ['prijata-der.zfo', 'prijata-isds-ber.zfo', 'prijata-openssl-stream.zfo', 'prijata-isds-ber-rsa-pkcs1.zfo']) {
    const z = readZfo(fixture(name), { data: true });
    assert.equal(z.format, 'zfo');
    assert.equal(z.type, 'zprava', name);
    assert.equal(z.dir, 'prijata');
    assert.equal(z.dmId, '9900000001');
    assert.equal(z.subject, 'Rozhodnutí o místním poplatku č. 1/2026');
    assert.equal(z.sender, 'Městský úřad Vzorov & okolí');
    assert.equal(z.senderBox, 'vzorek1');
    assert.equal(z.recipient, 'Jana Vzorová');
    assert.deepEqual(z.ref, { senderRef: 'MUVZ/00001/2026', senderIdent: 'SPIS-VZ-1/2026', recipientRef: null, recipientIdent: null });
    assert.equal(z.delivered, '2026-12-02T08:14:05.120Z');
    assert.equal(z.accepted, '2026-12-03T09:02:11.001Z');
    assert.equal(z.how, 'prihlasenim');
    assert.equal(z.personal, false);
    assert.equal(z.substAllowed, true);
    assert.equal(z.seal, 'sedi', name);
    assert.match(z.sealedAt, /^2026-12-21T/);
    assert.deepEqual(z.files.map(f => [f.name, f.mime, f.role]), [['Rozhodnutí č.j. 1-2026.pdf', 'application/pdf', 'main'], ['příloha.txt', 'text/plain', 'enclosure']]);
    assert.equal(z.files[0].data.subarray(0, 5).toString(), '%PDF-');
    assert.ok(z.files[1].data.toString('utf8').startsWith('Příliš žluťoučký kůň'));
    assert.equal(z.files[1].sha256, sha(z.files[1].data));
  }
});

test('odeslaná zpráva, doručenka s fikcí, zpráva se ZFO v příloze', () => {
  const sent = readZfo(fixture('odeslana-isds-ber.zfo'));
  assert.equal(sent.dir, 'odeslana');
  assert.equal(sent.subject, 'Odvolání proti rozhodnutí');
  assert.equal(sent.files[0].data, undefined, 'bez data:true se obsah příloh nevrací');

  const d = readZfo(fixture('dorucenka-fikce.zfo'));
  assert.equal(d.type, 'dorucenka');
  assert.equal(d.dmId, '9900000004');
  assert.deepEqual(d.events.map(e => e.code), ['EV0', 'EV5', 'EV2', 'EV11']);
  assert.equal(d.events[2].at, '2026-12-14T22:59:59.999Z');
  assert.equal(d.how, 'fikci', 'pozdější přihlášení fikci nezruší');
  assert.deepEqual(d.files, []);

  const outer = readZfo(fixture('vnorena-zfo.zfo'), { data: 0 });
  assert.equal(outer.msgType, 'K');
  assert.equal(outer.files[0].name, 'zprava_9900000001.zfo');
  assert.equal(readZfo(outer.files[0].data).dmId, '9900000001', 'ZFO v příloze jde přečíst stejně');
});

test('pozměněná, neúplná, formulář Software602 a nepodepsané XML', () => {
  const changed = readZfo(fixture('pozmenena.zfo'));
  assert.equal(changed.seal, 'nesedi', 'obsah po změně neodpovídá pečeti');
  assert.match(rejects(fixture('neuplna.zfo'), 'NEUPLNY').message, /neúplný/);
  assert.match(rejects(fixture('formular-software602.zfo'), 'FORMULAR').message, /formulář Software602/);
  const plain = readZfo(fixture('nepodepsana.xml'));
  assert.equal(plain.format, 'xml');
  assert.equal(plain.seal, 'zadna');
  assert.equal(plain.dir, null);
  assert.equal(plain.files.length, 2);
  rejects(Buffer.alloc(0), 'PRAZDNY');
  rejects(Buffer.from('%PDF-1.7 tohle není zpráva'), 'NEZNAMY');
});

/* ---------- nepřátelské vstupy ---------- */

test('BER: hloubka, délky, rozsekání a rozpočet hlaviček mají strop', () => {
  rejects(Buffer.concat([Buffer.alloc(20000, 0).map((_, i) => (i % 2 ? 0x80 : 0x30))]), 'STAVBA');
  rejects(Buffer.from([0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x06]), 'NEUPLNY');
  rejects(Buffer.from([0x30, 0x85, 1, 0, 0, 0, 0, 0]), 'POSKOZENY');
  rejects(Buffer.from([0x30, 0x80, 0x04, 0x80, 0x00, 0x00, 0x00, 0x00]), 'POSKOZENY');
  rejects(Buffer.from([0x30, 0x03, 0x04, 0x05, 0x00, 0, 0, 0, 0, 0]), 'POSKOZENY');
  rejects(Buffer.from([0x30, 0x80, 0x1f, 0x81, 0x00]), 'POSKOZENY');
  // 700 000 prázdných kousků v jednom OCTET STRING
  const many = Buffer.concat([Buffer.from([0x30, 0x80]), oid(SIGNED), Buffer.from([0xa0, 0x80, 0x30, 0x80, 0x02, 0x01, 0x01, 0x31, 0x00, 0x30, 0x80]), oid(DATA),
    Buffer.from([0xa0, 0x80, 0x24, 0x80]), Buffer.alloc(1_400_000).map((_, i) => (i % 2 ? 0 : 4)), Buffer.alloc(12)]);
  const t = performance.now();
  rejects(many, 'STAVBA');
  assert.ok(performance.now() - t < 5000, 'odmítnutí je rychlé');
});

test('useknutí kdekoli a náhodné změny bajtů skončí jen ZfoError', () => {
  const good = fixture('prijata-isds-ber.zfo');
  for (let n = 1; n < good.length; n += 37) rejects(good.subarray(0, n));
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed; };
  for (let k = 0; k < 400; k++) {
    const bad = Buffer.from(good);
    for (let j = 0; j < 3; j++) bad[rnd() % bad.length] = rnd() & 255;
    try { readZfo(bad); } catch (e) { assert.ok(e instanceof ZfoError, `změna ${k}: ${e.name}`); }
  }
});

test('XML: DTD, entity, neuzavřené značky, velká obálka a cizí text v názvech', () => {
  rejects(cms(message({ head: '<!DOCTYPE x [<!ENTITY a "aaaa">]>' })), 'XML_DTD');
  rejects(cms(Buffer.from('<a><b></a>')), 'XML');
  rejects(cms(Buffer.from('<q:MessageDownloadResponse><q:dmReturnedMessage>')), 'XML');
  rejects(cms(message({ subject: 'x'.repeat(1_100_000) })), 'STAVBA');
  rejects(cms(message({ extra: '<p:a>'.repeat(70) + '</p:a>'.repeat(70) })), 'STAVBA');
  rejects(cms(Buffer.from('<x><dmReturnedMessage><dmDm></dmDm></dmReturnedMessage></x>')), 'OBSAH');

  const z = readZfo(cms(message({
    subject: `Zpráva\u202E fdp.exe &#xD800; &#0; &#99999999; &#x1F600; &lt;dmEncodedContent&gt; dmEncodedContent &amp;`,
    files: [{ name: '../../etc/\u202Epasswd', b64: Buffer.from('ahoj').toString('base64') }, { name: 'data.xml', mime: 'text/xml', xml: '<a x="1"><b>uvnitř dmXMLContent</b></a>' }],
  }), 7));
  assert.equal(z.subject, 'Zpráva fdp.exe \uFFFD \uFFFD &#99999999; \u{1F600} <dmEncodedContent> dmEncodedContent &');
  assert.equal(z.files[0].name, '_.._etc_passwd', 'bez cesty a teček na začátku');
  assert.equal(z.files[0].size, 4);
  assert.equal(z.files[1].sha256, sha(Buffer.from('<a x="1"><b>uvnitř dmXMLContent</b></a>')));
  assert.equal(z.seal, 'zadna', 'bez podepisujícího není pečeť');
  assert.equal(safeName('...'), 'priloha');
  assert.equal(safeName(' a\u202Eb.pdf. '), 'ab.pdf');
});

test('XML příloha plná slova „dmXMLContent“ bez „>“ se přečte rychle (rozbor nesmí růst s druhou mocninou)', () => {
  // Odesílatel určuje obsah dmXMLContent; dřív 2 MB takového textu blokovaly server přes 10 s.
  const words = '<a>' + 'dmXMLContent'.repeat(Math.round(2 * 1024 * 1024 / 12)) + '</a>';
  const tags = '<a>' + '<p:dmXMLContent/>'.repeat(40_000) + '<p:dmXMLContent x="1">uvnitř</p:dmXMLContent>' + ' dmXMLContent'.repeat(40_000) + '</a>';
  for (const [what, body] of [['slova', words], ['vnořené značky', tags]]) {
    const buf = message({ files: [{ name: 'data.xml', mime: 'text/xml', xml: body }, { name: 'b.txt', b64: Buffer.from('konec').toString('base64') }] });
    const t = performance.now();
    const z = readZfo(cms(buf), { data: true });
    const ms = performance.now() - t;
    assert.ok(ms < 2000, `${what}: čtení ${(buf.length / 1048576).toFixed(1)} MB trvalo ${Math.round(ms)} ms`);
    assert.equal(z.files.length, 2, what);
    assert.ok(z.files[0].data.equals(Buffer.from(body)), `${what}: obsah přílohy beze změny`);
    assert.equal(z.files[1].data.toString(), 'konec', what);
  }
});

test('časy mimo roky 1900–2200 (cizí soubor) se nepřevezmou, ani v XML, ani v pečeti', () => {
  const xmlAt = time => readZfo(Buffer.from(message().toString().replaceAll('2026-12-03T10:02:11.001+01:00', time).replaceAll('2026-12-02T09:14:05.120+01:00', time)));
  for (const t of ['9999-12-31T23:59:59-14:00', '0001-01-01T00:00:00+14:00', '0050-06-01T12:00:00', '1899-12-31T23:59:59Z', '2201-01-01T00:00:00Z']) {
    const z = xmlAt(t);
    assert.deepEqual([z.accepted, z.delivered], [null, null], t);
  }
  assert.equal(xmlAt('2200-12-31T12:00:00Z').accepted, '2200-12-31T12:00:00.000Z');
  assert.equal(xmlAt('1900-01-02T00:00:00+01:00').accepted, '1900-01-01T23:00:00.000Z');

  // pečeť s časem podpisu (bez certifikátu: posoudit nejde, čas se ale čte)
  const signed = (tag, value) => {
    const xml = message();
    const attr = tlv(0x30, oid('2a864886f70d010905'), tlv(0x31, tlv(tag, Buffer.from(value, 'latin1'))));
    const si = tlv(0x30, tlv(0x02, Buffer.from([1])), tlv(0x30), tlv(0x30, oid('608648016503040201')), tlv(0xa0, attr), tlv(0x30, oid('2a864886f70d010101')), tlv(0x04, Buffer.alloc(8)));
    const content = tlv(0xa0, tlv(0x04, xml));
    const sd = tlv(0x30, tlv(0x02, Buffer.from([1])), tlv(0x31), tlv(0x30, oid(DATA), content), tlv(0x31, si));
    return readZfo(tlv(0x30, oid(SIGNED), tlv(0xa0, sd)));
  };
  assert.deepEqual([signed(0x18, '20261221195646Z').seal, signed(0x18, '20261221195646Z').sealedAt], ['nejde', '2026-12-21T19:56:46.000Z']);
  assert.equal(signed(0x17, '261221195646Z').sealedAt, '2026-12-21T19:56:46.000Z');
  for (const v of ['99991231235959Z', '00010101000000Z', '18991231235959Z', '22010101000000Z']) assert.equal(signed(0x18, v).sealedAt, null, v);
});

test('velká příloha (30 MB) se přečte rychle a správně', () => {
  const big = crypto.randomBytes(30 * 1024 * 1024);
  const buf = cms(message({ files: [{ name: 'velka.bin', mime: 'application/octet-stream', b64: big.toString('base64').replace(/(.{76})/g, '$1\r\n') }] }));
  const t = performance.now();
  const z = readZfo(buf, { data: true });
  const ms = performance.now() - t;
  assert.equal(z.files[0].size, big.length);
  assert.ok(z.files[0].data.equals(big));
  assert.ok(ms < 8000, `čtení trvalo ${Math.round(ms)} ms`);
});

/* ---------- lhůty ---------- */

test('pracovní dny, Velikonoce a fikce doručení podle příkladů z dokumentace ISDS', () => {
  assert.equal(easter(2026), '2026-04-05');
  assert.equal(easter(2027), '2027-03-28');
  assert.equal(isWorkday('2026-04-03'), false, 'Velký pátek');
  assert.equal(isWorkday('2026-04-06'), false, 'Velikonoční pondělí');
  assert.equal(isWorkday('2026-12-22'), true);
  assert.equal(fictionDay('2023-02-02'), '2023-02-13');
  assert.equal(fictionDay('2024-11-22'), '2024-12-02');
  assert.equal(fictionDay('2026-12-02'), '2026-12-14');
  assert.equal(fictionDay('2026-12-14'), '2026-12-28');
  assert.equal(fictionDay('2026-12-22'), '2027-01-04');
});

test('lhůty z předvoleb: den doručení se nepočítá, konec se posouvá na pracovní den', () => {
  const msg = { delivered: '2026-12-02T08:14:05.120Z', accepted: '2026-12-03T09:02:11.001Z' };
  assert.deepEqual(computeDeadline('odvolani', msg), { date: '2026-12-18', base: '2026-12-03' });
  assert.equal(computeDeadline('trestni-prikaz', { accepted: '2026-12-18T10:00:00.000Z' }).date, '2026-12-28');
  assert.equal(computeDeadline('spravni-zaloba', { accepted: '2026-12-31T10:00:00.000Z' }).date, '2027-03-01');
  assert.equal(computeDeadline('spravni-zaloba', { accepted: '2026-12-14T10:00:00.000Z' }).date, '2027-02-15', '14. 2. 2027 je neděle');
  assert.deepEqual(computeDeadline('kontrolni-hlaseni', msg), { date: '2026-12-21', base: '2026-12-02' }, 'kontrolní hlášení běží od dodání');
  // okamžik krátce před půlnocí v Praze patří ještě k místnímu dni
  assert.equal(computeDeadline('odpor-prikaz', { accepted: '2026-12-14T22:59:59.999Z' }).base, '2026-12-14');
  assert.equal(computeDeadline('vlastni', msg), null);
  assert.equal(computeDeadline('zadna', msg), null);
  assert.equal(computeDeadline('odvolani', { accepted: null, delivered: null }), null);
});
