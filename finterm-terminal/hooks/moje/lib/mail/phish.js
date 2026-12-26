// Známky podvodu bez AI. Výsledek je věcný popis („odpověď by šla jinam“), nikdy verdikt.
// Authentication-Results (RFC 8601) se čte jen z nejvyšší hlavičky a jen od serveru, kterému uživatel důvěřuje:
// hlavičku si může přidat kdokoli, kdo zprávu posílá.
import { domainToUnicode } from 'node:url';
import { parseAddresses, clean } from './mime.js';

// Výřez Public Suffix List; pro porovnání domén stačí.
const SUFFIX2 = new Set('co.uk org.uk ac.uk gov.uk me.uk com.au net.au org.au co.nz co.jp com.br com.pl net.pl org.pl com.tr co.at or.at co.hu com.ua co.il com.cn com.hk com.sg com.mx co.za co.in co.kr gov.cz co.cz'.split(' '));

export function regDomain(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return host;
  const p = host.split('.');
  if (p.length < 3) return host;
  return p.slice(SUFFIX2.has(p.slice(-2).join('.')) ? -3 : -2).join('.');
}
const domainOf = a => (String(a).split('@')[1] || '').toLowerCase();

/** Nejvyšší hlavička Authentication-Results rozdělená na části (první je název serveru), nebo null. */
function authParts(headers) {
  const i = headers.findIndex(h => h.lname === 'authentication-results');
  if (i < 0) return null;
  // komentáře v závorkách se vnořují, hodnoty bývají v uvozovkách
  const v = headers[i].raw;
  let out = '', d = 0, q = false;
  for (let k = 0; k < v.length; k++) {
    const c = v[k];
    if (c === '\\') { if (!d) out += v[k + 1] ?? ''; k++; continue; }
    if (c === '"' && !d) { q = !q; continue; }
    if (!q && c === '(') { d++; continue; }
    if (!q && c === ')' && d) { d--; continue; }
    if (!d) out += q && c === ';' ? ',' : c;
  }
  const parts = out.split(';').map(s => s.trim());
  return { parts, id: parts[0].split(/\s+/)[0].toLowerCase() };
}

/** → {state:'missing'} | {state:'untrusted', id} | {state:'ok', id, results, spf, dkim, dmarc} */
export function parseAuthResults(headers, trusted = []) {
  const top = authParts(headers);
  if (!top) return { state: 'missing' };
  const { parts, id } = top;
  if (!trusted.map(t => String(t).toLowerCase()).includes(id)) return { state: 'untrusted', id: id.slice(0, 100) };
  const r = { state: 'ok', id, results: [] };
  for (const p of parts.slice(1)) {
    const m = /^([a-z0-9-]+)(?:\s*\/\s*\d+)?\s*=\s*([a-z]+)/i.exec(p);
    if (!m) continue;
    const props = {};
    for (const x of p.slice(m[0].length).matchAll(/([a-z]+)\s*\.\s*([a-z0-9_-]+)\s*=\s*([^\s;]+)/gi)) props[`${x[1]}.${x[2]}`.toLowerCase()] = x[3].toLowerCase();
    r.results.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), props });
  }
  const get = m => r.results.filter(x => x.method === m);
  r.spf = get('spf')[0]?.result;
  r.dmarc = get('dmarc')[0]?.result;
  r.dkim = get('dkim').some(x => x.result === 'pass') ? 'pass' : get('dkim')[0]?.result;
  return r;
}

/**
 * Je odesílatel ověřený? Jen podle nejvyšší hlavičky Authentication-Results od důvěryhodného serveru: DMARC pass
 * (pro doménu adresy From), nebo DKIM pass s podpisem domény adresy From. Bez důvěryhodné hlavičky vždy false.
 */
export function senderVerified(headers, trusted, address) {
  const ar = parseAuthResults(headers, trusted ?? []);
  if (ar.state !== 'ok') return false;
  const dom = regDomain(domainOf(address));
  if (!dom) return false;
  const same = d => !!d && regDomain(String(d).replace(/^.*@/, '')) === dom;
  return ar.results.some(r => r.result === 'pass' && (
    (r.method === 'dmarc' && (r.props['header.from'] === undefined || same(r.props['header.from'])))
    || (r.method === 'dkim' && same(r.props['header.d'] ?? r.props['header.i']))));
}

/** Název serveru z nejvyšší hlavičky (stejný rozbor jako u ověření), aby šlo odebranou důvěru uplatnit i zpětně. */
export function authservId(headers) {
  const id = authParts(headers)?.id;
  return id && /^[a-z0-9.-]{3,100}$/.test(id) ? id : null;
}

const SCRIPTS = { Latin: /\p{Script=Latin}/u, Cyrillic: /\p{Script=Cyrillic}/u, Greek: /\p{Script=Greek}/u };
export function hostHints(host) {
  const h = [], u = domainToUnicode(host) || host;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) h.push({ code: 'link-ip', level: 'high', detail: host });
  if (/(^|\.)xn--/.test(host)) {
    const mixed = u.split('.').some(l => Object.values(SCRIPTS).filter(r => r.test(l)).length > 1);
    const foreign = u.split('.').slice(0, -1).some(l => /\p{Script=Cyrillic}|\p{Script=Greek}/u.test(l)) && /\.[a-z]+$/.test(u);
    h.push({ code: mixed || foreign ? 'homograph' : 'punycode', level: mixed || foreign ? 'high' : 'info', detail: `${host} = ${clean(u)}` });
  }
  return h;
}

const SHORTENERS = new Set('bit.ly t.co tinyurl.com goo.gl ow.ly is.gd buff.ly rebrand.ly cutt.ly shorturl.at t.ly lnkd.in'.split(' '));
const RISKY = /\.(exe|scr|com|pif|bat|cmd|js|jse|vbs|vbe|wsf|hta|msi|msix|lnk|url|jar|ps1|iso|img|vhdx?|chm|cpl|reg|docm|xlsm|pptm|one|htm|html|shtml|svg|xll)$/i;

/**
 * msg = výsledek parseMessage, ex = výsledek extract.
 * opts: {trusted:['mx.google.com'], own:['ja@example.cz'], known: Map(adresa → jméno), fromMe:bool}
 * → [{code, level:'high'|'mid'|'info', detail}]
 */
export function hints(msg, ex, opts = {}) {
  const out = [], H = msg.headers;
  const add = (code, level, detail) => { if (!out.some(o => o.code === code && o.detail === detail)) out.push({ code, level, detail: clean(String(detail ?? '')).slice(0, 200) }); };
  const froms = parseAddresses(H.get('from')), f = froms[0] || { name: '', address: '' }, fd = domainOf(f.address), fr = regDomain(fd);
  if (H.all('from').length !== 1 || froms.length !== 1) add('from-multiple', 'high', `${H.all('from').length}/${froms.length}`);
  const inName = /[^\s<>"@]+@([a-z0-9.-]+\.[a-z]{2,})/i.exec(f.name) || /\b((?:[a-z0-9-]+\.)+(?:cz|com|sk|eu|net|org|de|gov))\b/i.exec(f.name);
  if (inName && regDomain(inName[1].toLowerCase()) !== fr) add('name-address', 'high', `${f.name} <${f.address}>`);
  if (opts.known && f.name) {
    for (const [a, n] of opts.known) {
      if (String(n).toLowerCase() === f.name.toLowerCase() && a !== f.address.toLowerCase() && regDomain(domainOf(a)) !== fr) add('known-name-new-address', 'high', `${f.name}: ${f.address}, dosud ${a}`);
    }
  }
  if (opts.own?.includes(f.address.toLowerCase()) && !opts.fromMe) add('from-self', 'mid', f.address);
  for (const r of parseAddresses(H.get('reply-to'))) if (r.address && regDomain(domainOf(r.address)) !== fr) add('reply-to', 'mid', `odpověď by šla na ${r.address}, ne na ${f.address}`);
  hostHints(fd).forEach(x => add(x.code, x.level, x.detail));
  const ar = parseAuthResults(H, opts.trusted || []);
  if (ar.state === 'ok') {
    if (ar.dmarc === 'fail') add('dmarc-fail', 'high', fd);
    else if (!ar.dmarc && ar.spf !== 'pass' && ar.dkim !== 'pass') add('unauthenticated', 'mid', `spf=${ar.spf || '-'} dkim=${ar.dkim || '-'}`);
  } else add('auth-unknown', 'info', ar.state === 'untrusted' ? `untrusted:${ar.id}` : ar.state);
  for (const l of ex.links) {
    let u;
    try { u = new URL(l.href); } catch { if (l.href && !/^[#/?]/.test(l.href)) add('link-invalid', 'info', l.href.slice(0, 120)); continue; }
    if (/^(mailto|tel|sms|cid):$/.test(u.protocol)) continue;
    if (!/^https?:$/.test(u.protocol)) { add('link-scheme', 'high', u.protocol); continue; }
    hostHints(u.hostname).forEach(x => add(x.code === 'punycode' ? 'link-punycode' : x.code, x.level, x.detail));
    if (u.username || u.password) add('link-userinfo', 'high', `${u.username}@${u.hostname}`);
    if (SHORTENERS.has(regDomain(u.hostname))) add('link-shortener', 'info', u.hostname);
    // text odkazu vypadá jako adresa, ale cíl je jinde
    const t = /(?:https?:\/\/)?((?:[a-z0-9À-ɏ-]+\.)+[a-z]{2,})(?=[/:?\s]|$)/i.exec(l.text);
    if (t) {
      let th;
      try { th = new URL('http://' + t[1]).hostname; } catch { /* nečitelný text odkazu */ }
      if (th && regDomain(th) !== regDomain(u.hostname)) add('link-mismatch', 'high', `${clean(l.text).slice(0, 80)} → ${u.hostname}`);
    }
  }
  for (const a of ex.attachments) if (a.filename && RISKY.test(a.filename)) add('attachment-risk', /\.\w{2,4}\.\w{2,4}$/.test(a.filename) ? 'high' : 'mid', a.filename);
  if (ex.altMismatch) add('alt-mismatch', 'mid', 'textová a HTML verze se liší');
  if (ex.notes.includes('hidden-text')) add('hidden-text', 'info', 'HTML obsahuje skrytý text');
  return out;
}

const TEXTS = {
  'from-multiple': 'Zpráva nemá právě jednoho odesílatele.',
  'name-address': 'Zobrazené jméno obsahuje jinou adresu nebo doménu, než ze které zpráva přišla.',
  'known-name-new-address': 'Jméno známého odesílatele, ale z jiné adresy než dosud.',
  'from-self': 'Zpráva se tváří, že ji posíláte vy.',
  'reply-to': 'Odpověď by šla na jinou adresu, než ze které zpráva přišla.',
  'dmarc-fail': 'Doména odesílatele neprošla ověřením (DMARC).',
  unauthenticated: 'Odesílatele se nepodařilo ověřit (SPF ani DKIM).',
  'auth-unknown': 'Ověření odesílatele není k dispozici.',
  'link-invalid': 'Odkaz má neplatnou adresu.',
  'link-scheme': 'Odkaz nevede na webovou stránku, ale spouští skript nebo vložená data.',
  'link-ip': 'Odkaz vede na číselnou adresu serveru místo jména.',
  'link-userinfo': 'Odkaz má před adresou serveru vložený jiný text (…@…), skutečný cíl je jinde.',
  'link-shortener': 'Odkaz vede přes zkracovač adres; skutečný cíl není vidět.',
  'link-mismatch': 'Text odkazu ukazuje jinou adresu, než kam odkaz vede.',
  'link-punycode': 'Adresa odkazu obsahuje mezinárodní znaky.',
  punycode: 'Adresa odesílatele obsahuje mezinárodní znaky.',
  homograph: 'Adresa míchá písmena z různých abeced a může napodobovat jinou.',
  'attachment-risk': 'Příloha může obsahovat spustitelný kód.',
  'alt-mismatch': 'Textová a HTML podoba zprávy se obsahem liší.',
  'hidden-text': 'HTML obsahuje skrytý text; do zadání pro AI se nedostane.',
};

/** Varování pro záznam: {code, level:'info'|'warn'|'high', text}. Text je věcný, s cizí adresou jen jako údaj. */
export function toRecordHints(list) {
  return list.slice(0, 30).map(x => {
    let text = TEXTS[x.code] ?? 'Neobvyklý znak zprávy.';
    if (x.code === 'auth-unknown' && x.detail.startsWith('untrusted:')) text = `Hlavička ověření je od serveru ${x.detail.slice(10)}, kterému nedůvěřujete; nebere se v úvahu.`;
    else if (x.code === 'attachment-risk') text = x.level === 'high' ? `Příloha ${x.detail} má dvojitou příponu a může se vydávat za jiný typ souboru.` : `Příloha ${x.detail} může obsahovat spustitelný kód.`;
    else if (x.code === 'link-mismatch' || x.code === 'reply-to' || x.code === 'name-address' || x.code === 'known-name-new-address' || x.code === 'homograph') text = `${text} (${x.detail})`;
    return { code: x.code, level: x.level === 'mid' ? 'warn' : x.level, text: clean(text).slice(0, 300) };
  });
}
