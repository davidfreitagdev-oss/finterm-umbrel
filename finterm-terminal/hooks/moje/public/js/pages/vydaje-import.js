// Výdaje → Import: nahrání výpisu, náhled (nové, už nahrané, možné duplicity, přeskočené), kontrola zůstatků,
// přiřazení sloupců u neznámého CSV, PDF přes AI počítač jako návrh, vlastní účty, historie, pravidla a nastavení.
import { h, mount, clear } from '../core/dom.js';
import { fmt, plural } from '../core/fmt.js';
import { api, isQuiet } from '../core/api.js';
import { card, table, button, notice, kv, form, modal, toast, ask, list, row, badge, aiBadge, fileDrop, progress, menu, errorText, reader, review } from '../core/ui.js';
import { href, refresh, routeExists } from '../core/router.js';
import { money } from './vydaje-spolecne.js';

const MAX = 10 * 1024 * 1024;
const CURRENCIES = ['CZK', 'EUR', 'USD', 'GBP', 'PLN', 'CHF', 'HUF'];
const ROLE_LABELS = [
  ['date', 'Datum (platby)'], ['booked', 'Datum zaúčtování'], ['amount', 'Částka'], ['debit', 'Výdaj (samostatný sloupec)'], ['credit', 'Příjem (samostatný sloupec)'],
  ['currency', 'Měna'], ['counterName', 'Protistrana nebo obchodník'], ['counterAccount', 'Protiúčet'], ['bankCode', 'Kód banky protiúčtu'], ['message', 'Zpráva nebo popis'],
  ['vs', 'Variabilní symbol'], ['ks', 'Konstantní symbol'], ['ss', 'Specifický symbol'], ['id', 'ID pohybu'], ['direction', 'Směr (příchozí/odchozí)'],
];
const BANKS = [
  ['Fio banka', 'CSV (výpis nebo pohyby), GPC i XML.'], ['Česká spořitelna (George)', 'CSV; při exportu zaškrtněte všechna pole a nechte výchozí nastavení.'],
  ['Komerční banka', 'CSV z KB+, nebo GPC z MojeBanky.'], ['Raiffeisenbank', 'CSV pohybů, nebo výpis ABO či XML.'], ['ČSOB', 'GPC nebo XML výpis (camt.053); u CSV jednou přiřadíte sloupce.'],
  ['Air Bank', 'CSV historie (číslo účtu v něm není, vyberete ho), ABO nebo XML.'], ['MONETA', 'XML výpis nebo ABO.'], ['mBank', 'CSV výpisu operací.'],
  ['UniCredit', 'CSV historie plateb.'], ['Partners Banka', 'CSV z mobilní aplikace.'], ['Revolut', 'CSV nebo Excel (XLSX) výpis.'], ['Wise', 'CSV výpis zůstatku.'], ['Trinity Bank', 'GPC; u CSV jednou přiřadíte sloupce.'],
];

const czk = c => money(c / 100);

export async function renderImport(root, { signal }) {
  const [stav, accounts, imports] = await Promise.all([api.get('/vydaje/stav', { signal }), api.get('/vydaje/ucty-vlastni', { signal }), api.get('/vydaje/importy', { signal })]);
  if (signal.aborted) return;
  const out = h('div.col', { 'aria-live': 'polite' });

  async function upload(file) {
    if (file.size > MAX) { mount(out, notice(`Soubor „${file.name}“ je větší než 10 MB. Stáhněte z bankovnictví kratší období.`, { tone: 'bad' })); return; }
    const bar = progress(0, { label: 'Nahrávání výpisu' });
    mount(out, card('Čtu výpis…', { icon: 'upload' }, bar));
    try {
      const p = await api.upload(file, { comp: 'private', path: '/vydaje/import', signal, onProgress: v => bar.set(v) });
      show(p);
    } catch (e) {
      if (isQuiet(e)) return;
      mount(out, notice(errorText(e), { tone: 'bad', title: 'Výpis nejde přečíst:' }));
    }
  }
  function show(p) {
    mount(out, p.type === 'mapping' ? mappingCard(p, show) : p.type === 'pdf' ? pdfCard(p, stav) : previewCard(p, out, reloadLists));
    out.querySelector('h2')?.setAttribute('tabindex', '-1');
    out.querySelector('h2')?.focus();
  }

  const drop = fileDrop({
    accept: '.csv,.txt,.gpc,.abo,.xml,.xlsx,.pdf,text/csv,text/plain,application/xml,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    multiple: false, camera: false, voice: false, label: 'Přetáhněte sem výpis z banky', hint: 'CSV, GPC (ABO), XML (camt.053, MONETA), XLSX nebo PDF, nejvýš 10 MB', onFiles: files => upload(files[0]),
  });

  // účty a historie pod výsledkem: po uložení výpisu se načtou znovu (nový import jde hned vrátit)
  const lists = h('div.col');
  const drawLists = (acc, imp) => mount(lists, accountsCard(acc), historyCard(imp.filter(i => i.state === 'hotovo')));
  drawLists(accounts, imports);
  async function reloadLists() {
    try {
      const [acc, imp] = await Promise.all([api.get('/vydaje/ucty-vlastni', { signal }), api.get('/vydaje/importy', { signal })]);
      if (!signal.aborted) drawLists(acc, imp);
    } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  }

  const waiting = imports.filter(i => ['navrh', 'ceka-ai', 'chyba'].includes(i.state));
  mount(root,
    card('Nahrát výpis', { icon: 'upload' }, drop,
      h('p.help', 'Soubor se přečte a nejdřív ukáže náhled: kolik pohybů je nových, kolik už bylo nahraných a co se přeskočí. Uloží se až po potvrzení; původní soubor se neukládá.'),
      !stav.ai ? notice('PDF výpisy umí přečíst jen AI počítač. CSV, GPC, XML a XLSX aplikace přečte sama i bez něj.', { tone: 'info' }) : null),
    out,
    waiting.length ? proposalsCard(waiting) : null,
    lists,
    h('div.grid.g2', await rulesCard(signal), settingsCard()),
    card('Jak stáhnout výpis', { icon: 'info' }, list(BANKS, ([b, t]) => row({ title: b, sub: t }), { divided: true })));
}

/* ---------- náhled výpisu ---------- */

function checkNotice(s) {
  const out = [];
  if (s.check.balance === true) out.push(notice(`Zůstatky sedí: počáteční ${czk(s.opening)} + pohyby = konečný ${czk(s.closing)}.`, { tone: 'good' }));
  else if (s.check.balance === false) out.push(notice(`Počáteční zůstatek ${czk(s.opening)} a pohyby nedávají konečný zůstatek ${czk(s.closing)} (rozdíl ${czk(s.check.diff)}). Výpis je neúplný nebo poškozený, proto ho nejde uložit. Stáhněte ho z bankovnictví znovu.`, { tone: 'bad', title: 'Import se zastaví:' }));
  else out.push(notice('Soubor zůstatky neuvádí, součet proto nejde zkontrolovat.', { tone: 'info' }));
  if (s.check.count === false) out.push(notice('Počet pohybů neodpovídá počtu uvedenému v hlavičce výpisu. Zkontrolujte, zda je soubor celý.', { tone: 'warn' }));
  if (s.check.running === false) out.push(notice('Průběžné zůstatky v souboru nesedí na pohyby. Zkontrolujte, zda je soubor celý.', { tone: 'warn' }));
  if (s.continuity && !s.continuity.ok) out.push(notice(s.continuity.text, { tone: 'warn', title: 'Navazující výpis:' }));
  return out;
}

function countsView(s) {
  const c = s.counts;
  return h('div.col',
    h('p', h('b', plural(c.fresh, 'nový pohyb', 'nové pohyby', 'nových pohybů')), ` · už nahrané ${c.known} · možné duplicity ${c.possibleDup} · přeskočené ${c.skipped}`),
    s.skipped.length ? h('ul.plain', s.skipped.map(x => h('li', `Přeskočeno ${x.count}: ${x.text}`))) : null,
    s.fresh.length ? table([
      { key: 'booked', label: 'Datum', render: t => fmt.date(t.executed ?? t.booked) },
      { key: 'name', label: 'Popis', primary: true },
      { key: 'amount', label: 'Částka', num: true, render: t => money(t.amount / 100, t.currency) },
    ], s.fresh, { sort: false, caption: 'Nové pohyby (prvních 20)' }) : null,
    s.possibleDups.length ? notice(h('span', 'Možné duplicity (stejná částka, ±3 dny a stejný obchodník, protiúčet nebo VS z jiného formátu téhož účtu): ', s.possibleDups.map(t => `${fmt.date(t.booked)} ${t.name ?? ''} ${money(t.amount / 100, t.currency)}`).join('; '), '.'), { tone: 'warn' }) : null);
}

function previewCard(p, out, onSaved) {
  const accounts = p.accounts ?? [];
  const multi = p.statements.length > 1;
  const counts = p.statements.map(s => h('div', countsView(s)));
  // Výpisy téhož účtu (stejné číslo a měna) v jednom souboru patří do jednoho účtu: účet se vybírá jen u prvního.
  const leader = new Map(), firstOf = new Map();
  for (const s of p.statements) {
    const key = s.account ? `${s.account}|${s.currencyFromAccount ? '' : s.currency ?? ''}` : null;
    if (key && firstOf.has(key)) leader.set(s.index, firstOf.get(key));
    else if (key) firstOf.set(key, s.index);
  }
  const lead = i => leader.get(i) ?? i;
  const fields = [];
  const value = { dup: false };
  for (const s of p.statements) {
    const i = s.index, follows = leader.has(i);
    const fit = accounts.filter(a => s.currencyFromAccount || a.currency === s.currency);
    if (multi) fields.push({ name: `inc${i}`, label: `Uložit výpis ${i + 1}`, type: 'check' });
    if (follows) {
      fields.push({ type: 'section', label: `Výpis ${i + 1}: ${s.account}`, help: `Stejný účet jako výpis ${lead(i) + 1}, uloží se do něj.` });
    } else {
      fields.push(
        { type: 'section', label: multi ? `Výpis ${i + 1}: ${s.account ?? 'účet neuveden'}` : 'Kam výpis patří', help: s.account ? `Číslo účtu ve výpisu: ${s.account}` : 'Soubor číslo účtu neobsahuje, vyberte účet.' },
        { name: `acc${i}`, label: 'Účet', type: 'select', required: true, options: [...fit.map(a => ({ value: a.id, label: `${a.name}${a.number ? ` (${a.number})` : ''}` })), { value: 'new', label: 'Nový účet…' }] },
        { name: `name${i}`, label: 'Název nového účtu', maxLength: 80, when: v => v[`acc${i}`] === 'new', required: true, placeholder: 'např. Běžný účet' },
        { name: `cur${i}`, label: 'Měna účtu', type: 'select', options: CURRENCIES, when: v => v[`acc${i}`] === 'new' && s.currencyFromAccount },
      );
      Object.assign(value, {
        [`acc${i}`]: s.suggestedAccountId ?? 'new', [`name${i}`]: s.bankName || s.account ? [s.bankName, s.account, s.currency].filter(Boolean).join(' ').slice(0, 80) : '', [`cur${i}`]: s.currency ?? 'CZK',
      });
    }
    fields.push(
      { name: `from${i}`, label: 'Výpis pokrývá od', type: 'date', help: 'Celé dny, za které soubor obsahuje všechny pohyby. Podle toho se pozná neúplný měsíc.' },
      { name: `to${i}`, label: 'do', type: 'date' },
    );
    Object.assign(value, { [`inc${i}`]: s.check.balance !== false, [`from${i}`]: s.period?.from ?? s.dates?.from ?? null, [`to${i}`]: s.period?.to ?? s.dates?.to ?? null });
  }
  if (p.statements.some(s => s.counts.possibleDup)) fields.push({ name: 'dup', label: 'Vložit i možné duplicity', type: 'check', help: 'Výchozí je nevkládat: stejná platba z jiného formátu výpisu by se započítala dvakrát.' });
  const assign = v => ({
    statements: p.statements.map(s => {
      const i = s.index, L = lead(i), isNew = v[`acc${L}`] === 'new';
      return { index: i, include: multi ? !!v[`inc${i}`] : true, accountId: isNew ? null : v[`acc${L}`], account: isNew ? { name: v[`name${L}`] || 'Můj účet', currency: s.currencyFromAccount ? v[`cur${L}`] ?? 'CZK' : s.currency ?? 'CZK' } : null, from: v[`from${i}`], to: v[`to${i}`] };
    }),
    possibleDup: v.dup ? 'add' : 'skip',
  });
  const choice = v => JSON.stringify(p.statements.map(s => v[`acc${lead(s.index)}`]));
  let last = choice(value);
  const f = form(fields, value, {
    layout: 'grid', submit: 'Uložit pohyby', submitIcon: 'check', cancel: 'Zrušit', onCancel: () => clear(out),
    onChange: async v => {
      const now = choice(v);
      if (now === last) return;
      last = now;
      try {
        const fresh = await api.post(`/vydaje/import/${p.id}/nahled`, { statements: assign(v).statements.map(({ index, accountId }) => ({ index, accountId })) });
        fresh.statements.forEach((s, k) => mount(counts[k], countsView(s)));
      } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
    },
    onSubmit: async v => {
      const r = await api.post(`/vydaje/import/${p.id}/ulozit`, assign(v));
      f.markSaved();
      const month = r.months?.sort().at(-1);
      mount(out, card('Výpis je uložený', { icon: 'check' },
        notice(`Přidáno ${plural(r.added, 'nový pohyb', 'nové pohyby', 'nových pohybů')}, už nahraných ${r.known}${r.possibleDup ? `, nevloženo možných duplicit ${r.possibleDup}` : ''}${r.skipped ? `, přeskočeno ${r.skipped}` : ''}.`, { tone: 'good' }),
        h('div.row', month ? button('Zobrazit měsíc', { kind: 'primary', href: href('vydaje', 'mesic', { m: month }) }) : null, button('Pohyby', { href: href('vydaje', 'pohyby', month ? { m: month } : {}) }), button('Nahrát další výpis', { onclick: () => clear(out) }))));
      toast('Výpis je uložený.', 'good');
      onSaved();
    },
  });
  return card(`Náhled: ${p.fileName}`, { icon: 'dokumenty', meta: [p.statements[0]?.bankName, p.statements[0]?.formatName].filter(Boolean).join(' · ') },
    p.sameFile ? notice(`Stejný soubor už jste nahráli ${fmt.dateTime(p.sameFile.at)}. Opakované uložení nic nezdvojí.`, { tone: 'info' }) : null,
    ...p.statements.map((s, k) => h('div.col',
      multi ? h('h3', `Výpis ${s.index + 1}`) : null,
      kv([
        ['Období', s.period ? `${fmt.date(s.period.from)} – ${fmt.date(s.period.to)}` : s.dates ? `pohyby ${fmt.date(s.dates.from)} – ${fmt.date(s.dates.to)}` : null],
        ['Měna', s.currencyFromAccount ? 'podle účtu (soubor ji neuvádí)' : s.currency],
        ['Příjmy ve výpisu', czk(s.sums.in)], ['Výdaje ve výpisu', czk(-s.sums.out)],
      ]),
      ...checkNotice(s), counts[k])),
    f);
}

/* ---------- neznámý CSV ---------- */

function mappingCard(p, show) {
  const cols = p.header.map((name, i) => ({ value: String(i), label: name || `Sloupec ${i + 1}` }));
  const opts = [{ value: '', label: '– nepoužít –' }, ...cols];
  const value = Object.fromEntries(ROLE_LABELS.map(([role]) => [role, p.suggestion[role] !== undefined ? String(p.suggestion[role]) : '']));
  Object.assign(value, { dateOrder: 'dmy', decimal: ',', expense: p.suggestion.debit !== undefined && p.suggestion.amount === undefined ? 'two' : 'sign', currency: 'CZK', save: true, name: p.fileName.replace(/\.[^.]+$/, '').slice(0, 80), outValue: '' });
  const sample = table(p.header.map((name, i) => ({ key: String(i), label: name || `Sloupec ${i + 1}`, sort: false, primary: i === 0 })), p.sample.map(r => Object.fromEntries(r.map((c, i) => [String(i), c]))), { sort: false, caption: 'Prvních 5 řádků souboru' });
  const f = form([
    { type: 'section', label: 'Co je ve kterém sloupci', help: 'Povinné je datum a částka (nebo dva sloupce výdaj a příjem).' },
    ...ROLE_LABELS.map(([role, label]) => ({ name: role, label, type: 'select', options: opts, when: role === 'debit' || role === 'credit' ? v => v.expense === 'two' : role === 'amount' ? v => v.expense !== 'two' : role === 'direction' ? v => v.expense === 'direction' : undefined })),
    { type: 'section', label: 'Jak číst hodnoty' },
    { name: 'dateOrder', label: 'Pořadí v datu', type: 'select', options: [{ value: 'dmy', label: 'den.měsíc.rok (31.12.2026)' }, { value: 'ymd', label: 'rok-měsíc-den (2026-12-31)' }, { value: 'mdy', label: 'měsíc/den/rok (12/31/2026)' }] },
    { name: 'decimal', label: 'Desetinný znak', type: 'select', options: [{ value: ',', label: 'čárka (1 234,50)' }, { value: '.', label: 'tečka (1,234.50)' }] },
    { name: 'expense', label: 'Jak poznat výdaj', type: 'select', options: [{ value: 'sign', label: 'záporná částka' }, { value: 'direction', label: 'sloupec se směrem' }, { value: 'two', label: 'dva sloupce: výdaj a příjem' }] },
    { name: 'outValue', label: 'Text, který znamená výdaj', placeholder: 'např. Odchozí', when: v => v.expense === 'direction', maxLength: 60 },
    { name: 'currency', label: 'Měna, když ji soubor neuvádí', type: 'select', options: CURRENCIES },
    { name: 'save', label: 'Zapamatovat pro příští soubory se stejnou hlavičkou', type: 'check' },
    { name: 'name', label: 'Název formátu', maxLength: 80, when: v => v.save },
  ], value, {
    layout: 'grid', submit: 'Přečíst podle přiřazení',
    onSubmit: async v => {
      const columns = Object.fromEntries(ROLE_LABELS.map(([role]) => [role, v[role]]).filter(([, x]) => typeof x === 'string' && /^\d+$/.test(x)).map(([role, x]) => [role, Number(x)]));
      const r = await api.post(`/vydaje/import/${p.id}/prirazeni`, { columns, dateOrder: v.dateOrder, decimal: v.decimal, expense: v.expense, outValue: v.outValue || null, currency: v.currency, save: !!v.save, name: v.name || null });
      f.markSaved();
      show(r);
    },
  });
  return card(`Přiřazení sloupců: ${p.fileName}`, { icon: 'filter' },
    notice('Tento formát aplikace nezná. Přiřaďte sloupce jednou; když ho uložíte, příště se soubor přečte sám.', { tone: 'info' }),
    sample, f);
}

/* ---------- PDF ---------- */

function pdfCard(p, stav) {
  if (!p.ai || !p.documents) {
    return card(`PDF: ${p.fileName}`, { icon: 'dokumenty' },
      notice('PDF výpis umí přečíst jen AI počítač (přečte text a navrhne pohyby ke kontrole). Bez něj stáhněte z bankovnictví CSV, GPC (ABO) nebo XML, ty aplikace přečte sama.', { tone: 'info' }),
      !stav.ai && routeExists('nastaveni', 'ai') ? button('Připojit AI počítač', { href: '#/nastaveni/ai' }) : null);
  }
  const box = h('div.col');
  mount(box, button('Přečíst výpis AI počítačem', {
    kind: 'primary', icon: 'cpu', onclick: async () => {
      await api.post(`/vydaje/import/${p.id}/pdf`, {});
      mount(box, notice('Výpis se čte. Návrh pohybů se objeví v části „Výpisy z PDF ke kontrole“ a v Dnes; uložit půjde, až zkontrolujete součet.', { tone: 'ai' }));
    },
  }));
  return card(`PDF: ${p.fileName}`, { icon: 'dokumenty' }, notice('PDF se uloží do Dokumentů a přečte ho AI počítač. Výsledek je jen návrh: zkontrolujete ho a uloží se, až když sedí zůstatky.', { tone: 'ai' }), box);
}

function proposalsCard(waiting) {
  const discard = i => async () => { await api.post(`/vydaje/importy/${i.id}/zahodit`, {}); refresh(); };
  return card('Výpisy z PDF ke kontrole', { icon: 'cpu' }, list(waiting, i => row({
    title: i.fileName ?? 'Výpis', icon: 'dokumenty',
    sub: i.state === 'ceka-ai' ? 'AI počítač výpis čte…' : i.state === 'chyba' ? i.error : `AI navrhla ${plural(i.proposal?.count ?? 0, 'pohyb', 'pohyby', 'pohybů')}`,
    meta: i.state === 'navrh' ? aiBadge() : i.state === 'chyba' ? badge('chyba', 'bad') : badge('čeká', 'info'),
    end: h('span.row', i.state === 'navrh' ? button('Zkontrolovat', { size: 'sm', kind: 'primary', onclick: () => reviewProposal(i.id) }) : null, button('Zahodit', { size: 'sm', onclick: discard(i) })),
  })));
}

// „Najít v originálu“: datum a částka tak, jak je výpisy píšou (3. 6. 2026, 03.06.2026; 1 234,50).
function dateEvidence(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v ?? '');
  return m ? new RegExp(`${v}|0?${Number(m[3])}\\.\\s?0?${Number(m[2])}\\.\\s?${m[1]}`) : null;
}
function amountEvidence(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const [int, dec = '00'] = Math.abs(n).toFixed(2).split('.');
  return new RegExp(`${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',').split(',').join('[\\s\\u00a0.]?')}[,.]${dec}`);
}

/** Originál vedle návrhu: text přečtený z PDF (jen jako text) a odkaz na dokument v Dokumentech. */
function originalOf(imp) {
  const link = imp.source?.docId && routeExists('dokumenty') ? button('Otevřít PDF v Dokumentech', { size: 'sm', icon: 'dokumenty', href: href('dokumenty', 'vse', imp.source.docId) }) : null;
  if (!imp.source?.text) return h('div.col', notice('Text výpisu není k dispozici. Porovnejte údaje s PDF v Dokumentech.', { tone: 'info' }), link);
  const rd = reader(imp.source.text, { title: imp.fileName ?? 'Výpis', meta: 'Text přečtený z PDF', find: true, label: 'Originál', headingLevel: 4 });
  const box = h('div.col', link, rd);
  box.highlight = t => rd.highlight(t);
  return box;
}

async function reviewProposal(id) {
  const imp = await api.get(`/vydaje/importy/${encodeURIComponent(id)}`);
  const p = imp.proposal, ccy = p.currency ?? 'CZK';
  const uns = new Set(p.unsure ?? []);
  let m;
  const acc = form([
    { name: 'acc', label: 'Účet', type: 'select', required: true, options: [...imp.accounts.filter(a => a.currency === ccy).map(a => ({ value: a.id, label: a.name })), { value: 'new', label: 'Nový účet…' }] },
    { name: 'name', label: 'Název nového účtu', when: v => v.acc === 'new', maxLength: 80 },
  ], { acc: 'new', name: p.account ?? 'Účet z PDF' }, { layout: 'grid' });
  const kc = c => (c === null || c === undefined ? null : c / 100);
  const fields = [
    { name: 'opening', label: 'Počáteční zůstatek', type: 'number', unit: ccy, value: kc(p.opening), unsure: uns.has('statement.opening'), evidence: amountEvidence(kc(p.opening)) },
    { name: 'closing', label: 'Konečný zůstatek', type: 'number', unit: ccy, value: kc(p.closing), unsure: uns.has('statement.closing'), evidence: amountEvidence(kc(p.closing)) },
    { name: 'from', label: 'Období od', type: 'date', value: p.from, unsure: uns.has('statement.from'), evidence: dateEvidence(p.from) },
    { name: 'to', label: 'Období do', type: 'date', value: p.to, unsure: uns.has('statement.to'), evidence: dateEvidence(p.to) },
  ];
  // nejistý pohyb bez určení pole = celý pohyb ke kontrole
  const groups = p.txns.map((t, i) => {
    const u = f => (t.unsureFields?.length ? t.unsureFields.includes(f) : !!t.unsure);
    // řádek, kterému AI datum nebo částku vůbec neuvedla, může být mezisoučet: jde odškrtnout (Zapsat) a vynechat
    return { name: 'txns', title: `Pohyb ${i + 1}`, optional: !!t.partial, fields: [
      { name: 'booked', label: 'Datum', type: 'date', value: t.booked, unsure: u('booked'), evidence: dateEvidence(t.booked) },
      { name: 'amount', label: 'Částka', type: 'number', unit: ccy, value: kc(t.amount), unsure: u('amount'), evidence: amountEvidence(kc(t.amount)) },
      { name: 'counterName', label: 'Protistrana', value: t.counterName, unsure: u('counterName'), evidence: t.counterName ? t.counterName.slice(0, 60) : null },
      { name: 'vs', label: 'Variabilní symbol', value: t.vs, unsure: u('vs'), evidence: t.vs },
    ] };
  });
  const rv = review({
    title: 'Navržené pohyby', source: originalOf(imp), fields, groups, submit: 'Uložit pohyby', rejectLabel: 'Zahodit návrh',
    onSubmit: async v => {
      const a = acc.value();
      const kept = [...(v.txns ?? [])];
      const target = a.acc === 'new' ? { account: { name: a.name || p.account || 'Účet z PDF', currency: ccy } } : { accountId: a.acc };
      const r = await api.post(`/vydaje/importy/${encodeURIComponent(id)}/ulozit`, {
        ...target, opening: v.opening, closing: v.closing, from: v.from, to: v.to,
        txns: groups.map(g => (g.include === false ? { skip: true } : kept.shift())).map(t => (t.skip ? t : { booked: t.booked, amount: t.amount, counterName: t.counterName, vs: t.vs === null || t.vs === undefined ? null : String(t.vs) })),
      });
      acc.markSaved();
      m.close(true);
      toast(`Uloženo ${plural(r.added, 'pohyb', 'pohyby', 'pohybů')}.`, 'good');
      refresh();
    },
    onReject: async () => { await api.post(`/vydaje/importy/${encodeURIComponent(id)}/zahodit`, {}); acc.markSaved(); m.close(true); refresh(); },
  });
  const check = imp.check.missing ? notice(`U ${plural(imp.check.missing, 'pohybu', 'pohybů', 'pohybů')} AI nepřečetla datum nebo částku spolehlivě. Doplňte je z originálu; řádek, který pohyb není (třeba mezisoučet), vynechte odškrtnutím Zapsat. Uložit půjde, až součet sedí se zůstatky.`, { tone: 'warn' })
    : imp.check.balance === true ? notice(`Součet podle návrhu sedí: ${czk(p.opening)} + pohyby = ${czk(p.closing)}. Přesto zkontrolujte data a protistrany proti originálu.`, { tone: 'good' })
    : imp.check.balance === false ? notice(`Součet podle návrhu nesedí (rozdíl ${czk(imp.check.diff)}). AI některou částku přečetla špatně: najděte ji v originálu a opravte; uložit půjde, až součet sedí. Jinak stáhněte z bankovnictví CSV nebo GPC.`, { tone: 'bad' })
      : notice('V návrhu chybí počáteční nebo konečný zůstatek. Doplňte ho z originálu, jinak součet nejde zkontrolovat a návrh nejde uložit.', { tone: 'warn' });
  m = modal('Výpis z PDF ke kontrole', h('div.col',
    h('p.row', aiBadge(), ` Účet ${p.account ?? 'neuveden'}, ${p.from ? `${fmt.date(p.from)} – ${fmt.date(p.to)}` : 'období neuvedeno'}, ${plural(p.txns.length, 'pohyb', 'pohyby', 'pohybů')}`),
    check, acc, rv), { size: 'wide' });
}

/* ---------- vlastní účty, historie, pravidla, nastavení ---------- */

function editAccount(a) {
  let m;
  const f = form([
    { name: 'name', label: 'Název', required: true, maxLength: 80 },
    { name: 'number', label: 'Číslo účtu nebo IBAN', maxLength: 40, placeholder: 'např. 2900000001/2010' },
    a ? null : { name: 'currency', label: 'Měna', type: 'select', options: CURRENCIES },
    { name: 'own', label: 'Je to můj účet (platby mezi mými účty se nepočítají jako výdaj ani příjem)', type: 'check' },
  ].filter(Boolean), a ?? { currency: 'CZK', own: true }, {
    submit: a ? 'Uložit' : 'Přidat účet', cancel: 'Zrušit', onCancel: () => m.close(),
    onSubmit: async v => {
      if (a) await api.put(`/vydaje/ucty-vlastni/${a.id}`, { rev: a.rev, name: v.name, number: v.number, own: v.own });
      else await api.post('/vydaje/ucty-vlastni', v);
      m.close(true);
      refresh();
    },
  });
  m = modal(a ? 'Upravit účet' : 'Přidat vlastní účet', h('div.col', a ? null : h('p.help', 'Přidejte i účty, ze kterých výpisy nenahráváte (spořicí, investiční). Převody na ně se pak poznají samy.'), f), { size: 'narrow' });
}

function accountsCard(accounts) {
  const remove = a => async () => {
    if (!(await ask(`Smazat účet „${a.name}“?`, `Smaže se i ${plural(a.count, 'jeho pohyb', 'jeho pohyby', 'jeho pohybů')}. Nejde to vrátit; výpisy můžete nahrát znovu.`, { ok: 'Smazat natrvalo', danger: true }))) return;
    try { await api.del(`/vydaje/ucty-vlastni/${a.id}`); toast('Účet je smazaný.', 'good'); refresh(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  };
  return card('Vlastní účty', { icon: 'user', actions: [button('Přidat účet', { size: 'sm', icon: 'plus', onclick: () => editAccount(null) })] },
    accounts.length ? table([
      { key: 'name', label: 'Účet', primary: true },
      { key: 'number', label: 'Číslo', render: a => a.number ?? a.iban },
      { key: 'currency', label: 'Měna' },
      { key: 'to', label: 'Výpisy do', value: a => a.coverage?.at(-1)?.to ?? null, render: a => fmt.date(a.coverage?.at(-1)?.to ?? null) },
      { key: 'count', label: 'Pohybů', num: true },
      { key: 'act', label: 'Akce', sort: false, render: a => menu([{ label: 'Upravit', icon: 'edit', onclick: () => editAccount(a) }, null, { label: 'Smazat i s pohyby', icon: 'trash', danger: true, onclick: remove(a) }], { label: `Akce pro účet ${a.name}` }) },
    ], accounts, { sort: false, caption: 'Vlastní účty' }) : h('p.help', 'Účty se založí samy z hlaviček výpisů. Podle vlastních účtů se poznají převody, které se nepočítají do výdajů ani příjmů.'));
}

function historyCard(done) {
  const undo = i => async () => {
    if (!(await ask('Vrátit import?', `${i.added === 1 ? 'Smaže se 1 pohyb přidaný' : i.added >= 2 && i.added <= 4 ? `Smažou se ${i.added} pohyby přidané` : `Smaže se ${i.added} pohybů přidaných`} tímto importem. Nejde to vrátit; soubor můžete nahrát znovu.`, { ok: 'Vrátit import', danger: true }))) return;
    try { await api.del(`/vydaje/importy/${i.id}`); toast('Import je vrácený.', 'good'); refresh(); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); }
  };
  return card('Historie importů', { icon: 'clock', flush: true }, table([
    { key: 'createdAt', label: 'Nahráno', primary: true, render: i => fmt.dateTime(i.createdAt) },
    { key: 'fileName', label: 'Soubor' },
    { key: 'added', label: 'Přidáno', num: true },
    { key: 'known', label: 'Už bylo', num: true, hideOnCard: true },
    { key: 'act', label: 'Akce', sort: false, render: i => button('Vrátit', { size: 'sm', kind: 'ghost', onclick: undo(i) }) },
  ], done, { sort: false, limit: 10, empty: 'Zatím žádný import.', caption: 'Historie importů' }));
}

async function rulesCard(signal) {
  const [rules, profiles] = await Promise.all([api.get('/vydaje/pravidla', { signal }), api.get('/vydaje/profily', { signal })]);
  const del = (path, text) => async () => { await api.del(path); toast(text, 'good'); refresh(); };
  return card('Pravidla a formáty', { icon: 'tag' },
    h('h3', 'Pravidla kategorií'),
    list(rules, r => row({ title: r.label ?? r.value, sub: `${r.match === 'account' ? 'protiúčet' : 'obchodník'} → ${r.categoryName}`, end: button('Smazat', { size: 'sm', kind: 'ghost', onclick: del(`/vydaje/pravidla/${r.id}`, 'Pravidlo je smazané.') }) }),
      { empty: 'Pravidlo vznikne, když u pohybu změníte kategorii a zaškrtnete „Použít pro všechny platby“. Má přednost před výchozími kategoriemi i před návrhem AI.' }),
    h('h3', 'Uložené formáty CSV'),
    list(profiles, x => row({ title: x.name, end: button('Smazat', { size: 'sm', kind: 'ghost', onclick: del(`/vydaje/profily/${x.id}`, 'Formát je smazaný.') }) }), { empty: 'Formát se uloží při přiřazení sloupců neznámého CSV.' }));
}

function settingsCard() {
  const box = h('div');
  api.get('/nastaveni').then(all => {
    const s = all.vydaje ?? { monthBy: 'provedeno', notifyRecurring: true, aiCategorize: true };
    mount(box, form([
      { name: 'monthBy', label: 'Do měsíce počítat platbu podle', type: 'select', options: [{ value: 'provedeno', label: 'dne platby (nákup 31. 5. zaúčtovaný 2. 6. patří do května)' }, { value: 'zauctovano', label: 'dne zaúčtování bankou' }] },
      { name: 'notifyRecurring', label: 'Upozornit na zdražení a novou pravidelnou platbu', type: 'check', help: 'Upozornění neobsahuje názvy ani částky.' },
      { name: 'aiCategorize', label: 'Nechat AI počítač navrhnout kategorii neznámých obchodníků', type: 'check', help: 'Posílají se jen názvy obchodníků, žádné částky ani data.' },
    ], s, { submit: 'Uložit nastavení', success: 'Nastavení je uložené.', onSubmit: async v => { await api.put('/nastaveni', { vydaje: v }); } }));
  }).catch(e => { if (!isQuiet(e)) mount(box, notice(errorText(e), { tone: 'bad' })); });
  return card('Nastavení přehledu', { icon: 'nastaveni' }, box);
}
