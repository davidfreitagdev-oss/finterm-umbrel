// ABO/GPC: pevná šířka 128 znaků, věty 074 (výpis), 075 (pohyb), 076/078/079 (doplňující texty).
// Znaménko storna (kód 4) se mezi bankami liší; rozhodne tabulka, u které nový − starý zůstatek = součet pohybů.
import {
  ImportError, account, cardText, ddmmyy, fromInternal, isCardLike, isInternal, kindOf, squash, statement, symbol, txn,
} from './text.js';
import { addDays } from '../util.js';

// Kódy bank ČNB pro rozlišení pole KS (běžně 00+banka+KS, Air Bank KS+banka+00).
export const BANK_CODES = new Set('0100 0300 0600 0710 0800 2010 2060 2070 2100 2200 2220 2250 2260 2600 2700 3030 3050 3060 3500 4000 4300 5500 5800 6000 6200 6210 6300 6363 6700 6800 7910 7950 7960 7970 7990 8030 8040 8060 8090 8150 8190 8198 8220 8250 8255 8265 8500 8610 8615 8620 8660'.split(' '));

export function ksField(s) {
  if (BANK_CODES.has(s.slice(2, 6))) return { bank: s.slice(2, 6), ks: symbol(s.slice(6)) };
  if (s.endsWith('00') && BANK_CODES.has(s.slice(4, 8))) return { bank: s.slice(4, 8), ks: symbol(s.slice(0, 4)) };
  return { bank: null, ks: symbol(s.slice(6)) };
}

const SIGNS = { klasicke: { 1: -1, 2: 1, 4: 1, 5: -1 }, alternativni: { 1: -1, 2: 1, 3: 1, 4: -1 } };

export const isAbo = text => /^074\d{16}/.test(text);

export function parseAbo(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  const raw = [];
  let st = null, t = null;
  for (const [n, line0] of lines.entries()) {
    const line = line0.padEnd(130);
    const p = (a, b) => line.slice(a - 1, b);
    const bad = () => new ImportError('ABO_INVALID', `Soubor ABO má na řádku ${n + 1} neplatný údaj.`);
    const money = a => {
      const digits = p(a, a + 13);
      if (!/^\d{14}$/.test(digits)) throw bad();
      return (line[a + 13] === '-' ? -1 : 1) * Number(digits);
    };
    const code = p(1, 3);
    if (code === '074') {
      const own = p(4, 19);
      if (!/^\d{16}$/.test(own)) throw bad();
      const internal = isInternal(own), c16 = internal ? fromInternal(own) : own, filler = p(115, 128).trim();
      const bank = /^CZ\d{6}/.test(filler) ? filler.slice(4, 8) : filler.startsWith('FIO') ? '2010' : null;
      st = {
        internal, kb: /^CZ\d{6}/.test(filler), account: account(c16, bank), opening: money(46), closing: money(61),
        oldDate: ddmmyy(p(40, 45)), date: ddmmyy(p(109, 114)), items: [],
      };
      raw.push(st);
    } else if (code === '075' && st) {
      const c = st.internal ? fromInternal(p(20, 35)) : p(20, 35);
      const { bank, ks } = ksField(p(72, 81));
      const amount = p(49, 60), sign = p(61, 61);
      if (!/^\d{12}$/.test(amount) || !/^[1-5]$/.test(sign)) throw bad();
      t = {
        doc: p(36, 48), amount: Number(amount), code: sign, vs: symbol(p(62, 71)), ks, ss: symbol(p(82, 91)), valuta: ddmmyy(p(92, 97)),
        name: p(98, 117), dataKind: p(119, 122), date: ddmmyy(p(123, 128)), counter: account(c, bank), extra: [],
      };
      st.items.push(t);
    } else if ((code === '078' || code === '079') && t) t.extra.push(p(4, 38), p(39, 73));
    else if (code === '076' && t) t.extra.push(p(36, 128));
  }
  if (!raw.length) throw new ImportError('ABO_INVALID', 'Soubor ABO neobsahuje větu 074 s výpisem.');

  return raw.map(x => {
    const total = table => x.items.reduce((a, s) => a + (table[s.code] ?? NaN) * s.amount, 0);
    const found = Object.entries(SIGNS).find(([, table]) => total(table) === x.closing - x.opening);
    const [tableName, signs] = found ?? ['nesedi', x.items.some(s => s.code === '3') ? SIGNS.alternativni : SIGNS.klasicke];
    const from = x.oldDate ? addDays(x.oldDate, 1) : null;
    return statement({
      bank: null, format: 'abo', internalNumbers: x.internal, reversalTable: tableName, account: x.account, currency: 'CZK', currencyFromAccount: true,
      opening: x.opening, closing: x.closing, period: from && x.date && from <= x.date ? { from, to: x.date } : null,
      txns: x.items.map(s => {
        const amount = signs[s.code] * s.amount, kindDigit = s.dataKind[1];
        const foreign = (kindDigit === '2' || kindDigit === '3') && !s.counter && /^[A-Z]{2}\d{2}/.test(s.extra[0] ?? '');
        const message = foreign ? squash(s.extra[3]) : squash(s.extra.map(a => a.padEnd(35)).join(''));
        const reversal = /[345]/.test(s.code), card = cardText(message), name = s.name.trim();
        const kind = reversal ? 'storno' : kindOf(name, message, amount, foreign ? account(s.extra[0].trim()) : s.counter), cardish = isCardLike(kind);
        return txn({
          bankId: s.doc.replace(/^0+/, '') || null, booked: x.kb ? x.date : s.date ?? x.date, executed: card?.day ?? (x.kb ? s.date : s.valuta),
          amount, currency: 'CZK', kind,
          origAmount: card?.origCurrency && card.origCurrency !== 'CZK' ? card.origAmount : null, origCurrency: card?.origCurrency !== 'CZK' ? card?.origCurrency : null,
          counterAccount: foreign ? account(s.extra[0].trim()) : s.counter, counterName: cardish ? null : name, merchant: cardish ? card?.merchant ?? name : null,
          city: card?.city, vs: s.vs, ks: s.ks, ss: s.ss, message, bankType: `kod ${s.code}`,
        });
      }),
    });
  });
}
