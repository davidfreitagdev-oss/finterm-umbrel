// Výdaje → Účty k úhradě: návrhy z e-mailu a dokumentů ke kontrole (jiné číslo účtu = výrazné varování
// a potvrzení zvlášť), účty k úhradě, návrhy párování s výpisem a zaplacené. Aplikace neplatí ani nevytváří platební příkaz.
import { h, mount } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, table, button, notice, empty, kv, form, modal, toast, ask, list, row, badge, copyButton, menu, collapse, errorText } from '../core/ui.js';
import { href, go, refresh, routeExists } from '../core/router.js';
import { money } from './vydaje-spolecne.js';

const STATE = { navrh: ['k potvrzení', 'warn'], kuhrade: ['k úhradě', 'info'], zaplaceno: ['zaplaceno', 'good'], zruseno: ['zrušeno', 'neutral'] };
const SOURCE = { mail: 'e-mail', dokument: 'dokument', dokumenty: 'dokument', rucne: 'zadáno ručně', datovka: 'datová schránka' };
const NO_PAY = 'Aplikace nic neplatí ani nevytváří platební příkaz nebo QR platbu. Údaje zadejte v bankovnictví sami.';

/** Součet po měnách a počet účtů bez částky: „celkem 2 530,00 Kč + 49,90 € (1 účet bez částky)“. */
function totalText(bills) {
  const sums = new Map();
  for (const b of bills) if (b.amount !== null) sums.set(b.currency, (sums.get(b.currency) ?? 0) + Math.round(b.amount * 100));
  const parts = [...sums].sort(([a], [b]) => Number(b === 'CZK') - Number(a === 'CZK') || a.localeCompare(b)).map(([c, x]) => money(x / 100, c));
  const none = bills.filter(b => b.amount === null).length;
  const noAmount = none ? `${plural(none, 'účet', 'účty', 'účtů')} bez částky` : null;
  return parts.length ? `celkem ${parts.join(' + ')}${noAmount ? ` (${noAmount})` : ''}` : noAmount;
}

const billMoney = b => (b.amount === null ? 'částka neuvedena' : money(b.amount, b.currency));
const dueText = b => (b.due ? `splatnost ${fmt.rel(b.due)}` : 'bez splatnosti');
const stateBadge = b => badge(...(STATE[b.state] ?? [b.state, 'neutral']));

const BILL_FIELDS = [
  { name: 'vendor', label: 'Dodavatel', required: true, maxLength: 200 },
  { name: 'amount', label: 'Částka', type: 'money', currency: 'currency', currencies: ['CZK', 'EUR', 'USD'] },
  { name: 'due', label: 'Splatnost', type: 'date' },
  { name: 'issued', label: 'Vystaveno', type: 'date' },
  { name: 'vs', label: 'Variabilní symbol', inputmode: 'numeric', maxLength: 10, help: 'Jen číslice, nejvýš 10. Podle něj se účet spáruje s výpisem.' },
  { name: 'account', label: 'Číslo účtu', placeholder: 'např. 19-2000145399/0800 nebo IBAN', maxLength: 60 },
  { name: 'note', label: 'Poznámka', type: 'textarea', rows: 2, full: true, maxLength: 1000 },
];

function editBill(bill) {
  let m;
  const f = form(BILL_FIELDS, bill ?? { currency: 'CZK' }, {
    layout: 'grid', submit: bill ? 'Uložit změny' : 'Přidat účet', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      const body = { vendor: v.vendor, amount: v.amount, currency: v.currency ?? 'CZK', due: v.due, issued: v.issued, vs: v.vs, account: v.account, note: v.note };
      if (bill) await api.put(`/ucty/${bill.id}`, { ...body, rev: bill.rev }); else {
        const r = await api.post('/ucty', body);
        if (r.duplicate) toast('Stejný účet už je uložený.', 'info');
      }
      m.close(true);
      refresh();
    },
  });
  m = modal(bill ? 'Upravit účet' : 'Nový účet k úhradě', h('div.col', f, h('p.help', NO_PAY)), { size: 'wide' });
}

async function confirmBill(b) {
  if (!b.warnings.some(w => w.code === 'JINY_UCET')) {
    await api.post(`/ucty/${b.id}/potvrdit`, {});
    toast('Účet je potvrzený a čeká na úhradu.', 'good');
    refresh();
    return;
  }
  let m;
  const f = form([
    { type: 'info', text: b.warnings.find(w => w.code === 'JINY_UCET').text },
    { name: 'accountVerified', label: 'Nové číslo účtu jsem ověřil(a) u dodavatele jinou cestou (telefon z jeho webu, osobně)', type: 'check', required: true },
  ], {}, {
    submit: 'Potvrdit účet', danger: true, cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => { await api.post(`/ucty/${b.id}/potvrdit`, { accountVerified: v.accountVerified }); m.close(true); toast('Účet je potvrzený.', 'good'); refresh(); },
  });
  m = modal('Jiné číslo účtu než dříve', h('div.col', notice(`Účet: ${b.account}`, { tone: 'bad', title: 'Pozor, podvodné faktury často mění jen číslo účtu.' }), f), { size: 'narrow' });
}

const act = (label, fn, o = {}) => button(label, { size: 'sm', ...o, onclick: async () => { try { await fn(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); } } });

function billRow(b) {
  const warn = b.warnings.find(w => w.level === 'high') ?? b.warnings[0];
  const end = b.state === 'navrh' ? act('Potvrdit', () => confirmBill(b), { kind: b.warnings.some(w => w.code === 'JINY_UCET') ? 'danger' : 'primary' })
    : b.state === 'kuhrade' ? act('Zaplaceno', async () => { await api.post(`/ucty/${b.id}/zaplaceno`); toast('Označeno jako zaplacené.', 'good'); refresh(); }) : null;
  return row({
    title: b.vendor, href: href('vydaje', 'ucty', b.id), icon: 'receipt', tone: warn?.level === 'high' ? 'bad' : null,
    sub: [dueText(b), b.vs ? `VS ${b.vs}` : null, warn ? warn.text.split('.')[0] : null].filter(Boolean).join(' · '),
    meta: billMoney(b), end,
  });
}

export async function renderUcty(root, { params, signal, header }) {
  let bills;
  try { bills = await api.get('/ucty', { signal }); } catch (e) {
    if (e?.status === 404) { mount(root, card(null, {}, empty('Účty k úhradě nejsou k dispozici', 'Modul účtů v této verzi aplikace chybí.'))); return; }
    throw e;
  }
  if (params.id) { await detail(root, params.id, { signal, header }); return; }
  header.actions(button('Přidat účet', { kind: 'primary', icon: 'plus', onclick: () => editBill(null) }));
  const by = s => bills.filter(b => b.state === s);
  const pending = by('navrh'), toPay = by('kuhrade').sort((a, b) => (a.due ?? '9999') < (b.due ?? '9999') ? -1 : 1), cancelled = by('zruseno').sort((a, b) => ((a.updatedAt ?? '') < (b.updatedAt ?? '') ? 1 : -1)), paid = by('zaplaceno').sort((a, b) => ((a.paidAt ?? '') < (b.paidAt ?? '') ? 1 : -1));
  let pairs = [];
  try { pairs = await api.get('/ucty/parovani', { signal }); } catch (e) { if (isQuiet(e)) throw e; }
  if (signal.aborted) return;
  if (!bills.length) {
    mount(root, card(null, {}, empty('Zatím žádné účty k úhradě', 'Faktury a vyúčtování se sem dostanou z Pošty a Dokumentů (po přečtení AI počítačem jako návrh ke kontrole), nebo je přidáte ručně. Před splatností připomene termín, po nahrání výpisu se zaplacený účet spáruje sám podle variabilního symbolu.', { label: 'Přidat účet', icon: 'plus', onclick: () => editBill(null) }),
      notice(NO_PAY, { tone: 'info' })));
    return;
  }
  mount(root,
    pending.length ? card('K potvrzení', { icon: 'alert', meta: plural(pending.length, 'návrh', 'návrhy', 'návrhů') },
      pending.some(b => b.warnings.some(w => w.code === 'JINY_UCET')) ? notice('U některého účtu je jiné číslo účtu, než dodavatel používal dříve. Než zaplatíte, ověřte ho u dodavatele jinou cestou.', { tone: 'bad', title: 'Pozor:' }) : null,
      list(pending, billRow)) : null,
    card('K úhradě', { icon: 'receipt', meta: toPay.length ? totalText(toPay) : null },
      list(toPay, billRow, { empty: 'Nic nečeká na úhradu.' }), h('p.help', NO_PAY)),
    pairs.length ? card('Spárovat s výpisem?', { icon: 'refresh', meta: 'stejná částka a dodavatel do 10 dní od splatnosti' },
      list(pairs, p => row({
        title: `${p.vendor} ↔ ${p.txn.name ?? 'platba'}`, sub: `platba ${fmt.date(p.txn.date)}${p.txn.vs ? `, VS ${p.txn.vs}` : ''}, ${dueText(p)}`, meta: money(p.amount, p.currency),
        end: act('Spárovat', async () => { await api.post(`/ucty/${p.billId}/sparovat`, { txnId: p.txn.id }); toast('Účet je spárovaný se zaplacenou platbou.', 'good'); refresh(); }),
      }))) : null,
    card('Zaplacené', { icon: 'check', meta: paid.length > 20 ? `posledních 20 z ${paid.length}` : null },
      table([
        { key: 'vendor', label: 'Dodavatel', primary: true },
        { key: 'paidAt', label: 'Zaplaceno', render: b => fmt.date(b.paidAt) },
        { key: 'how', label: 'Jak', render: b => (b.paidBy === 'vypis' ? 'podle výpisu' : 'ručně'), sort: false },
        { key: 'amount', label: 'Částka', num: true, render: b => billMoney(b) },
      ], paid.slice(0, 20), { href: b => href('vydaje', 'ucty', b.id), sort: false, empty: 'Zatím nic.' })),
    cancelled.length ? collapse(`Zrušené (${cancelled.length})`, [h('p.help', 'Účty, které jste označili „nebudu platit“. Otevřením účtu ho můžete vrátit mezi účty k úhradě.'),
      list(cancelled, b => row({ title: b.vendor, sub: dueText(b), meta: billMoney(b), icon: 'receipt', href: href('vydaje', 'ucty', b.id) }), { label: 'Zrušené účty' })]) : null);
}

/** Zrušený účet zpět mezi účty k úhradě; server při tom znovu projde kontroly (číslo účtu, duplicita). */
async function uncancel(b) {
  const r = await api.post(`/ucty/${b.id}/vratit`);
  const twin = r.warnings.some(w => w.code === 'DUPLICITA');
  toast(r.state === 'navrh' ? 'Účet je zpátky, čeká na potvrzení čísla účtu.' : twin ? 'Účet je zpátky mezi účty k úhradě, ale podobný už je uložený. Zkontrolujte, zda nejde o tentýž.' : 'Účet je zpátky mezi účty k úhradě.', r.state === 'navrh' || twin ? 'warn' : 'good');
  go(href('vydaje', 'ucty', b.id));
}

async function detail(root, id, { signal, header }) {
  const b = await api.get(`/ucty/${encodeURIComponent(id)}`, { signal });
  if (signal.aborted) return;
  header.title(b.vendor);
  header.sub(billMoney(b));
  const source = b.source?.type ? SOURCE[b.source.type] ?? b.source.type : null;
  const actions = [
    b.state === 'navrh' ? act('Potvrdit', () => confirmBill(b), { kind: 'primary' }) : null,
    b.state === 'kuhrade' ? act('Zaplaceno', async () => { await api.post(`/ucty/${b.id}/zaplaceno`); refresh(); }, { kind: 'primary' }) : null,
    b.state === 'zruseno' ? act('Vrátit mezi účty k úhradě', () => uncancel(b), { kind: 'primary' }) : null,
    b.state === 'zaplaceno' ? act('Vrátit mezi nezaplacené', async () => { await api.post(`/ucty/${b.id}/nezaplaceno`); refresh(); }) : null,
    menu([
      { label: 'Upravit', icon: 'edit', onclick: () => editBill(b) },
      ...(b.state !== 'zruseno' ? [{ label: 'Zrušit (nebudu platit)', icon: 'x', onclick: async () => { await api.post(`/ucty/${b.id}/zrusit`); toast('Účet je zrušený, najdete ho dole na stránce Účty k úhradě v části Zrušené.', 'info', { action: { label: 'Vrátit', onclick: () => uncancel(b) } }); refresh(); } }] : []),
      null,
      { label: 'Přesunout do koše', icon: 'trash', danger: true, onclick: async () => { if (!(await ask('Přesunout účet do koše?', 'Půjde 30 dní obnovit v Nastavení → Koš.', { ok: 'Přesunout' }))) return; await api.del(`/ucty/${b.id}`); toast('Účet je v koši.', 'info', { action: { label: 'Vrátit', onclick: () => api.post(`/ucty/${b.id}/obnovit`).then(() => go(href('vydaje', 'ucty', b.id))) } }); go(href('vydaje', 'ucty')); } },
    ]),
  ].filter(Boolean);
  mount(root,
    h('div.toolbar', button('Zpět na účty', { icon: 'left', href: href('vydaje', 'ucty') })),
    ...b.warnings.map(w => notice(w.text, { tone: w.level === 'high' ? 'bad' : w.level === 'warn' ? 'warn' : 'info' })),
    h('div.grid.g2',
      card('Účet', { icon: 'receipt', meta: stateBadge(b), actions },
        kv([
          ['Dodavatel', b.vendor], ['IČO', b.ico], ['Částka', b.amount === null ? null : h('span.row', money(b.amount, b.currency), copyButton(String(b.amount).replace('.', ','), { size: 'sm', label: 'Kopírovat částku' }))],
          ['Splatnost', b.due ? fmt.withRel(b.due) : null], ['Vystaveno', fmt.date(b.issued)],
          ['Variabilní symbol', b.vs ? h('span.row', b.vs, copyButton(b.vs, { size: 'sm', label: 'Kopírovat VS' })) : null],
          ['Číslo účtu', b.account ? h('span.row', h('span.mono', b.account), copyButton(b.account, { size: 'sm', label: 'Kopírovat číslo účtu' })) : null],
          ['Stav', b.state === 'zaplaceno' ? `zaplaceno ${fmt.date(b.paidAt)}${b.paidBy === 'vypis' ? ' (podle výpisu)' : ''}` : STATE[b.state]?.[0]],
          ['Zdroj', source], ['Poznámka', b.note],
        ]),
        b.txnId && routeExists('vydaje', 'pohyby') ? button('Platba ve výpisu', { size: 'sm', href: href('vydaje', 'pohyby', b.txnId) }) : null,
        b.docId && routeExists('dokumenty') ? button('Otevřít dokument', { size: 'sm', href: href('dokumenty', 'vse', b.docId) }) : null,
        h('p.help', NO_PAY)),
      card('Dřívější účty dodavatele', { icon: 'clock' },
        b.vendorInfo?.accounts?.length ? kv([['Ověřená čísla účtů', b.vendorInfo.accounts.filter(a => a.ok).map(a => a.account).join(', ') || null]]) : null,
        list(b.history, x => row({ title: billMoney(x), sub: [x.due ? fmt.date(x.due) : null, x.account].filter(Boolean).join(' · '), meta: stateBadge(x), href: href('vydaje', 'ucty', x.id) }), { empty: 'Od tohoto dodavatele je to první účet.' }))));
}
