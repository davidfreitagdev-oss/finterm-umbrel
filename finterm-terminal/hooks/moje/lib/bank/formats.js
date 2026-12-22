// XML a textové výpisy: camt.053 (standard ČBA), MONETA XML, ČSOB BB TXT (služba CEB).
import { account, cardText, cents, isoDate, joinTexts, kindOf, statement, symbol, symbolsInText, txn } from './text.js';
import { all, text } from './xml.js';

/** Kód transakce ČBA (11 číslic): 3 hlavní + 3 vedlejší + 2 společná + 3 individuální. */
export function kindCba(code, amount) {
  const main = code?.slice(0, 3), sub = code?.slice(3, 6), common = code?.slice(6, 8), own = code?.slice(8);
  if (main === '200') return sub === '001' ? 'vklad-hotovosti' : 'hotovost';
  if (main === '300') return sub === '001' ? (common === '03' ? 'vklad-hotovosti' : 'hotovost') : sub === '002' && common === '03' ? 'hotovost' : amount > 0 ? 'karta-vratka' : 'karta';
  if (main === '400') return 'poplatek';
  if (main === '500') return 'storno';
  if (main === '900' && sub === '002') return own === '002' ? 'dan' : 'urok';
  return main === '100' ? 'prevod' : null;
}

export function parseCamt(root) {
  return all(root, 'Document/BkToCstmrStmt/Stmt').map(s => {
    const sign = el => (text(el, 'CdtDbtInd') === 'DBIT' ? -1 : 1);
    const balance = code => {
      const b = all(s, 'Bal').find(x => text(x, 'Tp/CdOrPrtry/Cd') === code);
      const v = b ? cents(text(b, 'Amt')) : null;
      return v === null ? null : sign(b) * v;
    };
    const bankCode = text(s, 'Acct/Svcr/FinInstnId/Othr/Id');
    const from = isoDate(text(s, 'FrToDt/FrDtTm')), to = isoDate(text(s, 'FrToDt/ToDtTm'));
    const declared = Number(text(s, 'TxsSummry/TtlNtries/NbOfNtries'));
    const st = statement({
      bank: null, format: 'camt053', account: account(text(s, 'Acct/Id/IBAN')) ?? account(text(s, 'Acct/Id/Othr/Id'), bankCode), currency: text(s, 'Acct/Ccy'),
      opening: balance('PRCD') ?? balance('OPBD'), closing: balance('CLBD'), period: from && to ? { from, to } : null,
      expectedCount: Number.isInteger(declared) && declared > 0 ? declared : null,
    });
    all(s, 'Ntry').forEach((n, i) => {
      if (text(n, 'Sts') !== 'BOOK') { st.skipped.push({ row: i + 1, reason: 'nezauctovano' }); return; }
      const t = all(n, 'NtryDtls/TxDtls')[0] ?? { n: '', a: {}, d: [], t: '' }, z = sign(n), raw = cents(text(n, 'Amt'));
      const amount = raw === null ? null : z * raw;
      const side = z < 0 ? ['Cdtr', 'CdtrAcct', 'CdtrAgt'] : ['Dbtr', 'DbtrAcct', 'DbtrAgt'], rp = 'RltdPties/', code = text(n, 'BkTxCd/Prtry/Cd');
      const name = text(t, `${rp}${side[0]}/Nm`) ?? text(t, `${rp}${side[1]}/Nm`);
      const counter = account(text(t, `${rp}${side[1]}/Id/IBAN`)) ?? account(text(t, `${rp}${side[1]}/Id/Othr/Id`), text(t, `RltdAgts/${side[2]}/FinInstnId/Othr/Id`));
      const refs = all(t, 'RmtInf/Strd/CdtrRefInf/Ref').map(x => x.t).join(' ');
      const e2e = ['EndToEndId', 'PmtInfId', 'InstrId'].map(x => text(t, `Refs/${x}`) ?? '').join(' ');
      const sy = { ...symbolsInText(e2e), ...symbolsInText(refs) };
      const unstructured = all(t, 'RmtInf/Ustrd').map(x => x.t), extra = text(t, 'AddtlTxInf');
      const card = cardText(unstructured[0]) ?? cardText(extra);
      const reversal = text(n, 'RvslInd') === 'true';
      const kind = reversal ? 'storno' : kindCba(code, amount) ?? kindOf(extra, unstructured.join(' '), amount, counter);
      const cardish = /^karta|hotovost/.test(kind);
      const instructed = all(t, 'AmtDtls/InstdAmt/Amt')[0], foreign = instructed && instructed.a.Ccy !== st.currency;
      const row = txn({
        bankId: text(n, 'NtryRef') ?? text(t, 'Refs/AcctSvcrRef'), booked: isoDate(text(n, 'BookgDt/Dt') ?? text(n, 'BookgDt/DtTm')),
        executed: card?.day ?? isoDate(text(n, 'ValDt/Dt') ?? text(n, 'ValDt/DtTm')), amount, currency: all(n, 'Amt')[0]?.a.Ccy,
        origAmount: foreign ? cents(instructed.t.trim()) : null, origCurrency: foreign ? instructed.a.Ccy : null, kind, counterAccount: counter,
        counterName: cardish ? null : name, merchant: cardish ? card?.merchant ?? name ?? text(t, `${rp}Prtry/Pty/Nm`) : null,
        city: card?.city ?? (cardish ? text(t, `${rp}${side[0]}/PstlAdr/TwnNm`) : null),
        vs: sy.vs, ks: sy.ks, ss: sy.ss, message: joinTexts(...unstructured, extra), bankType: code,
      });
      if (row.amount === null || !row.booked) st.skipped.push({ row: i + 1, reason: 'castka' });
      else st.txns.push(row);
    });
    return st;
  });
}

/** MONETA: data v atributech; u karty je v other-account-number jméno obchodníka. */
export function parseMoneta(root) {
  const s = all(root, 'statement')[0], a = all(s, 'header/account')[0];
  if (!a) return [];
  const head = all(s, 'header/stmt')[0];
  const from = head?.a['date-previous'] ? isoDate(head.a['date-previous']) : null, to = head?.a.date ? isoDate(head.a.date) : null;
  const count = Number(head?.a['trn-cnt']);
  const st = statement({
    bank: 'moneta', format: 'moneta-xml', account: account(a.a.number), currency: a.a.currency ?? null, opening: cents(text(s, 'header/account/stm-bgn-bal')),
    period: from && to ? { from: nextDay(from), to } : null, expectedCount: Number.isInteger(count) && head?.a['trn-cnt'] ? count : null,
  });
  all(s, 'transactions/transaction').forEach((t, i) => {
    const amount = cents(t.a.amount);
    const lines = all(t, 'trn-messages').filter(x => x.a.type === 'description').flatMap(x => all(x, 'trn-message'))
      .sort((x, y) => Number(x.a.position) - Number(y.a.position)).map(x => x.t.replace(/\s+/g, ' ').trim());
    const other = t.a['other-account-number'], counter = account(other), kind = kindOf(lines.join(' '), '', amount), cardish = /^karta|hotovost/.test(kind);
    const row = txn({
      bankId: t.a.id, booked: isoDate(t.a['date-post']), executed: isoDate(t.a['date-eff']), amount, currency: a.a.currency, kind, counterAccount: counter,
      counterName: counter || cardish ? null : other, merchant: cardish ? other : null, vs: symbol(t.a['var-sym']), ks: symbol(t.a['con-sym']), ss: symbol(t.a['spec-sym']),
      message: lines.join(' | '), bankType: null,
    });
    if (row.amount === null || !row.booked) st.skipped.push({ row: i + 1, reason: 'castka' });
    else st.txns.push(row);
  });
  return [st];
}

function nextDay(day) {
  const t = new Date(`${day}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

export const isCsobTxt = textValue => textValue.startsWith('HLAVA|');

/** ČSOB BB TXT: řádky HLAVA, UC_POLOZKA (44 polí, znaménková částka v 18. poli), NEUC_POLOZKA. */
export function parseCsobTxt(source) {
  const out = [];
  let st = null;
  source.split(/\r?\n/).forEach((line, i) => {
    const p = line.split('|');
    if (p[0] === 'HLAVA') {
      const from = isoDate(p[6]), to = isoDate(p[8]);
      st = statement({ bank: 'csob', format: 'csob-txt', account: account(p[1], '0300'), currency: p[2] || null, opening: cents(p[7]), closing: cents(p[9]), period: from && to ? { from, to } : null });
      out.push(st);
    } else if (p[0] === 'UC_POLOZKA' && st) {
      const amount = cents(p[17]), reversal = (p[16] ?? '')[0] === 'R';
      const message = [...p.slice(29, 33), ...p.slice(37, 41)].join('');
      const kind = reversal ? 'storno' : kindOf(p[10], message, amount, account(p[25], p[21])), cardish = /^karta|hotovost/.test(kind);
      const row = txn({
        bankId: p[2] || null, booked: isoDate(p[15]), executed: isoDate(p[14]), amount, currency: p[18], origAmount: p[7] ? cents(p[6]) : null, origCurrency: p[7] || null,
        kind, counterAccount: account(p[25], p[21]), counterName: cardish ? null : p[26], merchant: cardish ? p[26] : null,
        vs: symbol(p[23]), ss: symbol(p[22]), ks: symbol(p[24]), message, bankType: p[10],
      });
      if (row.amount === null || !row.booked) st.skipped.push({ row: i + 1, reason: 'castka' });
      else st.txns.push(row);
    } else if (p[0] === 'NEUC_POLOZKA' && st) st.skipped.push({ row: i + 1, reason: 'neucetni' });
  });
  return out;
}
