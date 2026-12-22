// Čtení datových zpráv a doručenek ze souboru ZFO (CMS SignedData s XML ISDS uvnitř) jen vestavěnými moduly.
// Kontrola pečeti je jen matematická (obsah a podpis nad atributy). Neříká nic o tom, kdo pečeť vydal,
// proto z ní aplikace nikdy nedělá „ověřeno“.
import crypto from 'node:crypto';
import { HttpError, cleanText, isDay, zonedToUtc } from './util.js';
import { ZfoError, berReader } from './zfo/ber.js';
import { cutBodies, parseXml, find, findAll, textOf, namespaces } from './zfo/xml.js';

export { ZfoError } from './zfo/ber.js';
export { PRESETS, PRESET_IDS, DEADLINE_NOTE, computeDeadline, fictionDay, isWorkday, nextWorkday, easter } from './zfo/lhuty.js';

export const ZFO_MIME = 'application/vnd.software602.filler.form-xml-zip';
const MAX_FILES = 200;
const MAX_EVENTS = 50;
const MAX_CERTS = 10;

const OID_SIGNED = '2a864886f70d010702';
const OID_DATA = '2a864886f70d010701';
const OID_DIGEST = '2a864886f70d010904';
const OID_SIGNING_TIME = '2a864886f70d010905';
const OID_PSS = '2a864886f70d01010a';
const HASHES = { '608648016503040201': 'sha256', '608648016503040202': 'sha384', '608648016503040203': 'sha512', '2b0e03021a': 'sha1' };

const notZfo = () => new ZfoError('NEZNAMY', 'Soubor není datová zpráva ani doručenka ze schránky (ZFO).');
// Roky, které má smysl převzít z cizího souboru; jiný čas by neprošel schématem záznamu (a Date.UTC čte roky 0–99 jako 1900–1999).
const MIN_YEAR = 1900;
const MAX_YEAR = 2200;
const sensibleYear = y => Number.isInteger(y) && y >= MIN_YEAR && y <= MAX_YEAR;

/* ---------- CMS ---------- */

/** ContentInfo → SignedData → eContent. Vrací XML (Buffer) a kostru pro kontrolu pečeti. */
function unwrapCms(buf) {
  const r = berReader(buf);
  const root = r.header(0);
  if (root.tag !== 0x30) throw notZfo();
  // celý soubor se projde hned: useknutý konec se tak pozná i v částech, které se dál nečtou
  r.after(root);
  const ci = r.children(root);
  if (!r.isOid(ci[0], OID_SIGNED) || ci[1]?.tag !== 0xa0) throw notZfo();
  const sdNode = r.children(ci[1])[0];
  if (sdNode?.tag !== 0x30) throw notZfo();
  const sd = r.children(sdNode);
  const eci = sd[2]?.tag === 0x30 ? r.children(sd[2]) : [];
  if (!r.isOid(eci[0], OID_DATA)) throw new ZfoError('OBSAH', 'Soubor neobsahuje data datové zprávy.');
  if (eci[1]?.tag !== 0xa0) throw new ZfoError('OBSAH', 'Soubor neobsahuje data zprávy, jen samotný podpis.');
  const inner = r.children(eci[1])[0];
  if (!inner) throw new ZfoError('OBSAH', 'Soubor neobsahuje data datové zprávy.');
  return { xml: Buffer.concat(r.octets(inner)), r, sd, buf };
}

/** XML uvnitř podepsaného ZFO, stejné bajty jako `openssl cms -verify -noverify -inform DER`. */
export const cmsContent = buf => unwrapCms(buf).xml;

function berTime(r, node) {
  if (!node) return null;
  const s = r.content(node).toString('latin1');
  let m, y;
  if (node.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/.exec(s))) y = Number(m[1]) < 50 ? 2000 + Number(m[1]) : 1900 + Number(m[1]);
  else if (node.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:[.,]\d{1,9})?Z$/.exec(s))) y = Number(m[1]);
  else return null;
  if (!sensibleYear(y)) return null;
  const t = Date.UTC(y, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
  const iso = Number.isFinite(t) ? new Date(t).toISOString() : null;
  return iso && isDay(iso.slice(0, 10)) && iso.slice(5, 7) === m[2] ? iso : null;
}

/**
 * Matematická kontrola pečeti: 'sedi' (otisk i podpis souhlasí), 'nesedi' (obsah se změnil), 'zadna', 'nejde'.
 * Žádná výjimka z cizích dat ven neprojde.
 */
function checkSeal({ r, sd, xml }) {
  let sealedAt = null;
  try {
    const signerSet = sd.at(-1);
    if (signerSet?.tag !== 0x31) return { seal: 'nejde', sealedAt };
    const signers = r.children(signerSet);
    if (!signers.length) return { seal: 'zadna', sealedAt };
    const si = r.children(signers[0]);
    let i = 2; // verze, identifikace podepisujícího
    const hash = HASHES[r.oid(r.children(si[i])[0])];
    i++;
    if (!hash) return { seal: 'nejde', sealedAt };
    let signedData = xml, digestOk = null;
    if (si[i]?.tag === 0xa0) {
      const attrs = r.der(si[i]);
      attrs[0] = 0x31; // [0] IMPLICIT → SET OF, nad tím je podpis
      signedData = attrs;
      for (const a of r.children(si[i])) {
        const [type, set] = r.children(a);
        if (!set) continue;
        const value = r.children(set)[0];
        if (r.isOid(type, OID_DIGEST) && value?.tag === 0x04) digestOk = r.content(value).equals(crypto.createHash(hash).update(xml).digest());
        if (r.isOid(type, OID_SIGNING_TIME)) sealedAt = berTime(r, value);
      }
      i++;
    }
    const pss = r.oid(r.children(si[i])[0]) === OID_PSS;
    i++;
    if (digestOk === false) return { seal: 'nesedi', sealedAt };
    const signature = Buffer.concat(r.octets(si[i]));
    const certSet = sd.find(x => x.tag === 0xa0);
    let refused = 0, failed = 0;
    for (const c of certSet ? r.children(certSet).slice(0, MAX_CERTS) : []) {
      let key;
      try { key = new crypto.X509Certificate(r.der(c)).publicKey; } catch { continue; }
      try {
        const k = pss ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO } : key;
        if (crypto.verify(hash, signedData, k, signature)) return { seal: 'sedi', sealedAt };
        refused++;
      } catch { failed++; }
    }
    // jen jediný použitelný certifikát, který podpis výslovně odmítl, je důkaz; jinak to aplikace neumí posoudit
    return { seal: refused === 1 && !failed ? 'nesedi' : 'nejde', sealedAt };
  } catch {
    return { seal: 'nejde', sealedAt };
  }
}

/* ---------- obálka zprávy ---------- */

const one = (s, max) => {
  if (s === null || s === undefined) return null;
  const t = cleanText(s).replace(/\s+/g, ' ').trim();
  return t ? [...t].slice(0, max).join('') : null;
};

function isoTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(s ?? '');
  if (!m || !sensibleYear(Number(m[1])) || !isDay(`${m[1]}-${m[2]}-${m[3]}`) || Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return null;
  const ms = Number((m[7] ?? '0').padEnd(3, '0').slice(0, 3));
  let t;
  if (m[8]) t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${String(ms).padStart(3, '0')}${m[8]}`);
  else t = zonedToUtc({ y: +m[1], m: +m[2], d: +m[3], h: +m[4], min: +m[5], s: +m[6] }) + ms;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const bool = s => (s === null ? null : /^(true|1)$/i.test(s) ? true : /^(false|0)$/i.test(s) ? false : null);
const int = (s, max) => (s !== null && /^\d{1,6}$/.test(s) && Number(s) <= max ? Number(s) : null);

/** Bezpečný název přílohy: bez cest, řídicích znaků a znaků otočení textu. */
export function safeName(name, fallback = 'priloha') {
  const clean = cleanText(String(name ?? '')).normalize('NFC')
    .replace(/[\u200E\u200F\u2028\u2029\p{Cf}]/gu, '').replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '').trim();
  return [...clean].slice(0, 150).join('') || fallback;
}

function legalTitle(dm) {
  const v = k => one(textOf(find(dm, k)), 20);
  const [law, year, sect, par, point] = ['dmLegalTitleLaw', 'dmLegalTitleYear', 'dmLegalTitleSect', 'dmLegalTitlePar', 'dmLegalTitlePoint'].map(v);
  if (!law && !sect) return null;
  const parts = [sect && `§ ${sect}`, par && `odst. ${par}`, point && `písm. ${point}`, law && `zákona č. ${law}${year ? `/${year}` : ''} Sb.`].filter(Boolean);
  return one(parts.join(' '), 200);
}

function howDelivered(status, events) {
  const codes = events.map(e => e.code);
  if (codes.includes('EV2') || codes.includes('EV6')) return 'fikci';
  if (codes.some(c => ['EV11', 'EV12', 'EV13'].includes(c))) return 'prihlasenim';
  if (status === 5) return 'fikci';
  if (status === 6) return 'prihlasenim';
  return null;
}

/**
 * Přečte ZFO. opts.data: true = u příloh vrátí i obsah (Buffer), číslo = jen u přílohy s tímto pořadím.
 * Chyba: vždy ZfoError {code, message} s českou hláškou pro uživatele, i když cizí soubor narazí na nečekané místo.
 */
export function readZfo(buf, opts) {
  try { return parse(buf, opts); } catch (e) {
    if (e instanceof ZfoError) throw e;
    throw new ZfoError('POSKOZENY', 'Soubor je poškozený a nejde přečíst. Stáhněte zprávu z portálu znovu.');
  }
}

const ZFO_JOB = 'zfo/job.js#readZfoJob';
export const ZFO_TIMEOUT_MS = 60_000;
const ZFO_MEMORY_MB = 512;
const ZFO_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;
// Menší soubor se přečte přímo: rozbor trvá jednotky až desítky ms, kdežto spuštění vlákna přidá asi 70 ms a čekání
// ve společné frontě (třeba za dvouminutovým rozborem kalendáře). Měření na PC: 2 MB přímo 10 ms, ve vlákně 84 ms;
// 33 MB přímo 137 ms se zastavením serveru na 150–170 ms, ve vlákně 304 ms a zastavení jen 45 ms.
export const ZFO_OFFLOAD_BYTES = 4 * 1024 * 1024;

/**
 * readZfo, u souboru od `minBytes` mimo hlavní vlákno přes `offload` (ctx.offload): zpráva do 40 MB s přílohami
 * v base64 by jinak na stovky milisekund zastavila server. Stejný výsledek (přílohy jako Buffer) i chyby (ZfoError
 * s českou hláškou) jako readZfo. Přeplněná fronta nebo zastavení serveru → HttpError 503 BUSY, překročený čas
 * či paměť → ZfoError SLOZITY.
 */
export async function readZfoOffload(offload, buf, opts, { minBytes = ZFO_OFFLOAD_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < Math.max(1, minBytes)) return readZfo(buf, opts);
  let r;
  try {
    r = await offload(ZFO_JOB, { buf, opts }, { timeoutMs: ZFO_TIMEOUT_MS, maxOldGenMb: ZFO_MEMORY_MB });
  } catch (e) {
    if (e?.name !== 'OffloadError') throw e;
    if (e.code === 'BUSY' || e.code === 'ABORTED') throw new HttpError(503, 'Server teď zpracovává jiné soubory. Zkuste to za chvíli.', { code: 'BUSY' });
    if (e.code === 'TIMEOUT' || e.code === 'MEMORY') throw new ZfoError('SLOZITY', 'Zpráva je příliš velká nebo složitá na zpracování.');
    throw new ZfoError('POSKOZENY', 'Soubor je poškozený a nejde přečíst. Stáhněte zprávu z portálu znovu.');
  }
  if (!r?.ok) {
    const code = ZFO_CODE.test(String(r?.code)) ? r.code : 'POSKOZENY';
    throw new ZfoError(code, typeof r?.message === 'string' && r.message ? r.message.slice(0, 300) : 'Soubor je poškozený a nejde přečíst. Stáhněte zprávu z portálu znovu.');
  }
  // přenos mezi vlákny udělá z Bufferu Uint8Array; Buffer nad stejnou pamětí bez kopie
  for (const f of r.zfo.files) if (f.data) f.data = Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength);
  return r.zfo;
}

function parse(buf, { data = false } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new ZfoError('PRAZDNY', 'Soubor je prázdný.');
  let cms = null, xml;
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x504b0304) {
    throw new ZfoError('FORMULAR', 'Tento soubor ZFO je formulář Software602, ne datová zpráva. Můžete ho uložit jako obyčejný dokument.');
  }
  if (/^(?:\uFEFF)?\s*</.test(buf.subarray(0, 64).toString('utf8'))) xml = buf;
  else if (buf[0] === 0x30) { cms = unwrapCms(buf); xml = cms.xml; } else throw notZfo();

  const { text, bodies } = cutBodies(xml);
  const root = parseXml(text);
  const msg = find(root, 'dmDelivery') ?? find(root, 'dmReturnedMessage') ?? find(root, 'dmReturnedMessageEnvelope');
  if (!msg) throw new ZfoError('OBSAH', 'V souboru není datová zpráva ani doručenka.');
  const type = msg.name === 'dmDelivery' ? 'dorucenka' : 'zprava';
  const ns = namespaces(root).join(' ');
  const dir = /\/v20\/SentMessage(?:\s|$)/i.test(ns) ? 'odeslana' : /\/v20\/message(?:\s|$)/i.test(ns) ? 'prijata' : null;
  const dm = find(msg, 'dmDm') ?? msg;
  const field = (name, max, where = dm) => one(textOf(find(where, name)), max);

  const dmId = textOf(find(dm, 'dmID'))?.trim() ?? null;
  if (!dmId) throw new ZfoError('OBSAH', 'Ve zprávě chybí její číslo (dmID).');
  if (!/^[0-9A-Za-z_-]{1,32}$/.test(dmId)) throw new ZfoError('OBSAH', 'Číslo zprávy (dmID) má neplatný tvar.');
  const box = name => { const v = field(name, 20); return v && /^[A-Za-z0-9]{1,20}$/.test(v) ? v : null; };

  const fileNodes = findAll(dm, 'dmFile');
  if (fileNodes.length > MAX_FILES) throw new ZfoError('STAVBA', 'Zpráva má neobvykle mnoho příloh.');
  const files = fileNodes.map((f, n) => {
    const holder = find(f, 'dmEncodedContent') ?? find(f, 'dmXMLContent');
    const ref = /#B(\d+)#/.exec(holder?.text ?? '');
    const body = ref ? bodies[Number(ref[1])] : null;
    let content = Buffer.alloc(0);
    if (body?.kind === 'base64') content = Buffer.from(xml.toString('latin1', body.start, body.end), 'base64');
    else if (body?.kind === 'xml') content = Buffer.from(xml.subarray(body.start, body.end));
    const mime = /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(f.attrs.dmMimeType ?? '') ? f.attrs.dmMimeType.toLowerCase() : null;
    const role = /^(main|enclosure|signature|meta)$/.test(f.attrs.dmFileMetaType ?? '') ? f.attrs.dmFileMetaType : null;
    const out = { name: safeName(f.attrs.dmFileDescr, `priloha-${n + 1}`), mime, role, size: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') };
    if (data === true || data === n) out.data = content;
    return out;
  });

  const times = findAll(msg, 'dmEventTime').slice(0, MAX_EVENTS);
  const events = findAll(msg, 'dmEventDescr').slice(0, MAX_EVENTS).map((d, k) => {
    const text = one(textOf(d), 1000);
    return { at: isoTime(textOf(times[k])), code: /^(EV\d{1,2})\s*:/.exec(text ?? '')?.[1] ?? null, text };
  });
  const status = int(field('dmMessageStatus', 4, msg), 99);
  const msgType = /^[A-Z]{1,2}$/.test(msg.attrs.dmType ?? '') ? msg.attrs.dmType : null;
  const seal = cms ? checkSeal(cms) : { seal: 'zadna', sealedAt: null };

  return {
    format: cms ? 'zfo' : 'xml', type, dir, msgType, dmId,
    sender: field('dmSender', 500), senderBox: box('dbIDSender'), senderAddress: field('dmSenderAddress', 500), senderType: int(field('dmSenderType', 4), 999),
    recipient: field('dmRecipient', 500), recipientBox: box('dbIDRecipient'), recipientAddress: field('dmRecipientAddress', 500), toHands: field('dmToHands', 200),
    subject: field('dmAnnotation', 500),
    ref: { senderRef: field('dmSenderRefNumber', 100), senderIdent: field('dmSenderIdent', 100), recipientRef: field('dmRecipientRefNumber', 100), recipientIdent: field('dmRecipientIdent', 100) },
    legal: legalTitle(dm),
    personal: bool(textOf(find(dm, 'dmPersonalDelivery'))), substAllowed: bool(textOf(find(dm, 'dmAllowSubstDelivery'))),
    delivered: isoTime(textOf(find(msg, 'dmDeliveryTime'))), accepted: isoTime(textOf(find(msg, 'dmAcceptanceTime'))),
    status, how: howDelivered(status, events), events, files,
    seal: seal.seal, sealedAt: seal.sealedAt,
  };
}
