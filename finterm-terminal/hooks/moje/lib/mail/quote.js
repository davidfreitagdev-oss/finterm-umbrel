// Oddělení vlastního textu zprávy od citace a podpisu. Tvary hlaviček citací podle skutečné pošty (Gmail, Seznam,
// Thunderbird, Outlook; česky, německy, anglicky). Přeposlaná zpráva je obsah a neuřezává se. Kdyby nezbylo nic, vrátí celý text.

const HEADS = [
  /^(?:po|út|st|čt|pá|so|ne) \d{1,2}\. ?\d{1,2}\. ?\d{4} v \d{1,2}:\d{2} odesílatel .{0,300}napsala?(?:\(a\))?:$/i,
  /^"?Dne .{0,300}napsala?(?:\(a\))?:$/,
  /^.{1,200} napsal\(a\) dne .{0,60}:$/,
  /^\d{1,2}\. ?\d{1,2}\. ?\d{4} v \d{1,2}:\d{2}, .{1,200}:$/,
  /^On .{0,300}wrote:$/,
  /^Am .{0,300}schrieb.{0,200}:$/,
  /^.{1,200} schrieb am .{0,100}:$/,
  /^Dňa .{0,300}napísala?(?:\(a\))?:$/,
];
const SEPARATOR = /^-{2,} ?(?:Původní e-mail|Původní zpráva|Original Message|Original-Nachricht|Ursprüngliche Nachricht|Pôvodná správa) ?-{2,}$/i;
const FORWARD = /^(?:-{2,} ?(?:Forwarded message|Přeposlaná zpráva|Weitergeleitete Nachricht) ?-{2,}|Begin forwarded message:|Začátek přeposílané zprávy:|Anfang der weitergeleiteten Nachricht:)$/i;
const OUTLOOK = [/^(?:From|Od|Von): ?.+/, /^(?:Sent|Date|Odesláno|Datum|Gesendet): ?.+/, /^(?:To|Komu|An|Subject|Předmět|Betreff|Cc|Kopie): ?.*/];
const DEVICE = /^(?:Odesláno (?:z|ze|pomocí) .{1,60}|Sent from .{1,60}|Von meinem .{1,40} gesendet\.?|Gesendet (?:von|mit) .{1,60}|Get Outlook for .{1,40}|Získejte Outlook pro .{1,40})$/i;

/** → {visible, quoted, signature, mode:'top'|'inline'|'plain'|'whole', forward} */
export function splitReply(text) {
  text = String(text ?? '');
  const L = text.split('\n'), strip = l => l.trim().replace(/^\*+|\*+$/g, '');
  let cut = -1, kind = null, forward = false;
  for (let i = 0; i < L.length && !kind; i++) {
    const s = strip(L[i]);
    if (!s || s[0] === '>') continue;
    if (FORWARD.test(s)) { forward = true; break; }
    if (SEPARATOR.test(s)) { cut = i; kind = 'separator'; break; }
    if (OUTLOOK[0].test(s) && OUTLOOK[1].test(strip(L[i + 1] || '')) && OUTLOOK[2].test(strip(L[i + 2] || ''))) {
      cut = /^_{10,}$/.test(strip(L[i - 1] || '')) ? i - 1 : i;
      kind = 'outlook';
      break;
    }
    // „Jméno napsal(a):“ jen když hned následuje citace
    if (/(?:napsala?(?:\(a\))?|wrote|schrieb):$/.test(s) && s.length < 300) {
      let j = i + 1;
      while (j < L.length && !L[j].trim()) j++;
      if (L[j]?.trim()[0] === '>') { cut = i; kind = 'attribution'; break; }
    }
    for (let k = 1; k <= 3; k++) {
      const j = L.slice(i, i + k).map(strip).join(' ');
      if (j.length < 500 && HEADS.some(r => r.test(j))) { cut = i; kind = 'attribution'; break; }
    }
  }
  if (kind === 'attribution') {
    // odpověď pod citací nebo mezi řádky: nic se neuřezává
    let j = cut;
    while (j < L.length && L[j].trim()[0] !== '>') j++;
    const own = L.slice(j).filter(l => l.trim() && l.trim()[0] !== '>' && !DEVICE.test(l.trim()));
    if (j < L.length && own.length && !/^--\s*$/.test(own[0])) return { visible: text.trim(), quoted: '', signature: '', mode: 'inline', forward };
  }
  let vis = cut >= 0 ? L.slice(0, cut) : L.slice(), quoted = cut >= 0 ? L.slice(cut).join('\n').trim() : '', signature = '';
  if (cut < 0) {
    let e = vis.length;
    while (e && (!vis[e - 1].trim() || vis[e - 1].trim()[0] === '>')) e--;
    if (vis.slice(e).some(l => l.trim())) { quoted = vis.slice(e).join('\n').trim(); vis = vis.slice(0, e); }
  }
  const sg = vis.findIndex(l => l === '-- ' || l === '--');
  if (sg >= 0) { signature = vis.slice(sg + 1).join('\n').trim(); vis = vis.slice(0, sg); }
  while (vis.length && (!vis.at(-1).trim() || DEVICE.test(vis.at(-1).trim()))) {
    const l = vis.pop().trim();
    if (l) signature = l + (signature ? '\n' + signature : '');
  }
  const visible = vis.join('\n').trim();
  if (!visible) return { visible: text.trim(), quoted: '', signature: '', mode: 'whole', forward };
  return { visible, quoted, signature, mode: cut >= 0 ? 'top' : 'plain', forward };
}

/** Předmět odpovědi: jedno „Re: “ bez opakovaných Re/RE[2]/Odp/AW. Vstup už je dekódovaný. */
export function replySubject(subject) {
  let t = String(subject ?? '').replace(/[\r\n\t\0\u2028\u2029]+/g, ' ').trim(), prev;
  do { prev = t; t = t.replace(/^(?:re|odp|aw|antw|sv)(?:\[\d+\]|\(\d+\))?\s*:\s*/i, ''); } while (t !== prev);
  return 'Re: ' + t;
}

/** Vlastní text obsahuje otázku (ne v citaci). */
export const hasQuestion = visible => String(visible ?? '').split('\n').some(l => !/^\s*>/.test(l) && /\?(\s|$)/.test(l));

/** Hrubý odhad jazyka zprávy pro návrh odpovědi. */
export function guessLanguage(text) {
  const t = ` ${String(text ?? '').slice(0, 4000).toLowerCase()} `;
  const score = (re) => (t.match(re) || []).length;
  const cs = score(/[ěščřžůťďň]|\s(je|jsem|jsme|prosím|děkuji|dobrý|den|který|není|bude)\s/g);
  const sk = score(/[ľĺŕäô]|\s(som|nie|ďakujem|prosím vás|ktorý)\s/g);
  const de = score(/[äöüß]|\s(und|nicht|ich|sie|der|die|das|mit|für)\s/g);
  const en = score(/\s(the|and|you|is|are|please|thanks|with|for)\s/g);
  const best = Object.entries({ cs, sk, de, en }).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : 'cs';
}
