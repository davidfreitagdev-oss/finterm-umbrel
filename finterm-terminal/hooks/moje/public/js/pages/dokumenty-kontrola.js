// Dokumenty → K potvrzení: návrh AI vedle originálu (review z jádra), přečtený text v reader(), obrázky náhledem,
// PDF jen ke stažení (CSP nedovolí vložený prohlížeč). Po potvrzení server údaje rozešle podle druhu dokumentu.
import { h, mount } from '../core/dom.js';
import { api, isQuiet, ApiError } from '../core/api.js';
import { button, notice, reader, review, toast, modal, form, errorText, ask } from '../core/ui.js';
import { go, href } from '../core/router.js';
import { refreshBadges } from '../core/shell.js';

export const KINDS = [['zdravotni', 'Zdravotní zpráva'], ['faktura', 'Faktura'], ['uctenka', 'Účtenka'], ['smlouva', 'Smlouva'], ['doklad', 'Doklad'], ['zaruka', 'Záruční list'], ['pojistka', 'Pojistka'], ['vypis', 'Výpis'], ['datovka', 'Datová zpráva'], ['jine', 'Jiné']];
export const KIND_OPTIONS = KINDS.map(([value, label]) => ({ value, label }));
export const kindLabel = k => KINDS.find(x => x[0] === k)?.[1] ?? null;
const IMAGE = /^image\/(jpeg|png|webp|gif)$/;
const SKIPPED = { zdravi: 'Zdraví', ucty: 'Účty', terminy: 'Termíny' };
const HEALTH_NOTE = 'Přehled vašich záznamů, ne lékařské hodnocení.';

/** Text, podle kterého review() najde údaj v originálu: datum i v českém zápisu, číslo s mezerami i bez. */
function dateEvidence(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v ?? '');
  return m ? new RegExp(`${v}|0?${Number(m[3])}\\.\\s?0?${Number(m[2])}\\.\\s?${m[1]}`) : null;
}
function numberEvidence(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const [int, dec] = String(Math.abs(n)).split('.');
  const groups = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',').split(',');
  return new RegExp(`${groups.join('[\\s\\u00a0.]?')}${dec ? `[,.]${dec}` : ''}`);
}
const textEvidence = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : null);
const digits = v => (v === null || v === undefined ? null : String(v).replace(/\D/g, '') || null);
// stejně jako server (dokumenty/potvrdit.js): zdravotní zprávu bez jediného vyplněného údaje do Zdraví nezapisuje
const blank = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const someValue = o => !!o && Object.values(o).some(v => !blank(v));

/** Náhledy obrázků (adresy blob: zruší zamčení samo), jinak tlačítko ke stažení. */
export function originalView(d, { signal }) {
  const blobs = d.parts?.length ? d.parts : [d.blobId];
  const box = h('div.col');
  if (IMAGE.test(d.mime ?? '')) {
    blobs.forEach((id, i) => {
      const slot = h('div', h('p.help', blobs.length > 1 ? `Strana ${i + 1} – načítám náhled…` : 'Načítám náhled…'));
      box.append(slot);
      api.blobUrl(id, { signal }).then(url => {
        mount(slot, h('img.doc-img', { src: url, alt: blobs.length > 1 ? `Strana ${i + 1} dokumentu ${d.title}` : `Náhled dokumentu ${d.title}`, loading: 'lazy' }), blobs.length > 1 ? h('p.help', `Strana ${i + 1}`) : null);
      }).catch(e => { if (!isQuiet(e)) slot.replaceChildren(h('p.help', 'Náhled se nepodařilo načíst.')); });
    });
  } else {
    box.append(h('p.help', d.mime === 'application/pdf' ? 'PDF se v aplikaci z bezpečnostních důvodů nezobrazuje vložené. Stáhněte ho a otevřete v prohlížeči souborů.' : 'Tento soubor se v aplikaci nezobrazuje. Stáhněte ho a otevřete v příslušném programu.'));
  }
  box.append(h('div.row', blobs.map((id, i) => button(blobs.length > 1 ? `Stáhnout stranu ${i + 1}` : 'Stáhnout originál', {
    icon: 'download', size: 'sm',
    onclick: async () => { try { await api.download(`/blobs/${id}`, { name: d.fileName ?? undefined, signal }); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); } },
  }))));
  return box;
}

/** Nabídka přiřadit účtenku nebo záruční list k věci v Majetku. Vrací slib, který se splní po zavření okna. */
export async function assetDialog(d) {
  let r;
  try { r = await api.get('/dokumenty/majetek'); } catch (e) { if (!isQuiet(e)) toast(errorText(e), 'bad'); return false; }
  if (!r.available) { toast('Modul Majetek není k dispozici.', 'info'); return false; }
  if (!r.items.length) { toast('V Majetku zatím nemáte žádnou věc. Přidejte ji tam a dokument přiřaďte později.', 'info'); return false; }
  let m;
  const f = form([{ name: 'assetId', label: 'Věc', type: 'select', required: true, options: r.items.map(a => ({ value: a.id, label: a.name })) }], { assetId: r.items[0].id }, {
    submit: 'Přiřadit', cancel: 'Teď ne', onCancel: () => m.close(false),
    onSubmit: async v => { await api.post(`/dokumenty/${d.id}/majetek`, { assetId: v.assetId }); toast('Dokument je přiřazený k věci v Majetku.', 'good'); m.close(true); },
  });
  m = modal('Přiřadit k majetku', [h('p', 'Účtenku nebo záruční list můžete přiřadit k věci, které se týká. Záruka a doklad pak budou po ruce u věci.'), f], { size: 'narrow' });
  return m.closed;
}

const MANUAL_ROWS = 3;
/** Kostra ruční kontroly: co o dokumentu už víme (název, druh, datum), ostatní prázdné. Zdravotní zpráva má i oddíl Zpráva. */
function manualData(d) {
  return {
    title: d.title, kind: d.kind ?? null, date: d.date ?? null, issuer: d.issuer ?? null, summary: null, validTo: d.validTo ?? null,
    health: d.kind === 'zdravotni' ? { visitDate: d.date ?? null, doctor: null, facility: d.issuer ?? null, specialty: null, followUp: null, diagnoses: [], meds: [], labs: [], recommendations: [] } : null,
    invoice: null, deadlines: [],
  };
}
/** Proč je kontrola ruční: stav čtení AI srozumitelně. */
export function manualText(d) {
  const st = d.ai?.status;
  if (st === 'ceka' || st === 'bezi') return 'Čeká na AI počítač – můžete zkontrolovat ručně. Když údaje potvrdíte sami, pozdější návrh AI už nic nezmění.';
  if (st === 'chyba') return 'AI počítač dokument nepřečetl – údaje vyplňte ručně.';
  return 'AI počítač není připojený nebo je vypnutý – údaje vyplňte ručně.';
}

export async function reviewView(root, { signal, header, id }) {
  const d = await api.get(`/dokumenty/${encodeURIComponent(id)}`, { signal });
  if (d.id !== id) { go(href('dokumenty', 'potvrdit', d.id), { replace: true }); return; }
  header.title(d.title);
  if (d.state !== 'navrh') {
    mount(root, notice('Tento dokument je už potvrzený.', { action: button('Otevřít dokument', { href: href('dokumenty', 'vse', d.id), size: 'sm' }) }));
    return;
  }
  // Bez návrhu AI (AI počítač je offline, vypnutý nebo dokument nepřečetl) jde dokument zkontrolovat ručně: stejná kontrola
  // vedle originálu, jen pole začínají prázdná a vyplní se přes Upravit. U zdravotní zprávy i výsledky a léky.
  const manual = !d.ai?.data;
  const text = d.textState === 'hotovo' ? await api.get(`/dokumenty/${d.id}/text`, { signal }) : { pages: [] };
  if (signal.aborted) return;
  const data = manual ? manualData(d) : d.ai.data;
  const uns = new Set(manual ? [] : d.ai.unsure ?? []);
  const u = p => uns.has(p);

  const pages = (text.pages ?? []).map((p, i) => ({ n: i + 1, text: p.text }));
  const rd = pages.length ? reader('', { pages, title: d.fileName ?? d.title, find: true, label: 'Originál', headingLevel: 4 }) : null;
  const src = h('div.col', IMAGE.test(d.mime ?? '') || !rd ? originalView(d, { signal }) : null, rd ?? h('p.help', 'Přečtený text chybí, porovnejte údaje s náhledem nebo staženým originálem.'));
  if (rd) src.highlight = t => rd.highlight(t);

  const inv = data.invoice;
  const hl = data.health;
  const fields = [
    { name: 'title', label: 'Název', value: data.title, unsure: u('title'), evidence: textEvidence(data.title) },
    { name: 'kind', label: 'Druh', type: 'select', options: KIND_OPTIONS, value: data.kind },
    { name: 'date', label: 'Datum', type: 'date', value: data.date, unsure: u('date'), evidence: dateEvidence(data.date) },
    { name: 'issuer', label: 'Vydal', value: data.issuer, unsure: u('issuer'), evidence: textEvidence(data.issuer) },
    { name: 'summary', label: 'Shrnutí', type: 'textarea', value: data.summary, unsure: u('summary') },
    { name: 'validTo', label: 'Platí do', type: 'date', value: data.validTo, unsure: u('validTo'), evidence: dateEvidence(data.validTo) },
  ];
  const groups = [];
  if (inv) {
    groups.push({ title: 'Platba', fields: [
      { name: 'inv_vendor', label: 'Dodavatel', value: inv.vendor, unsure: u('invoice.vendor'), evidence: textEvidence(inv.vendor) },
      { name: 'inv_ico', label: 'IČO', value: inv.ico, unsure: u('invoice.ico'), evidence: inv.ico },
      { name: 'inv_amount', label: 'Částka', type: 'number', unit: inv.currency ?? 'CZK', value: inv.amount, unsure: u('invoice.amount'), evidence: numberEvidence(inv.amount) },
      { name: 'inv_currency', label: 'Měna', value: inv.currency, unsure: u('invoice.currency') },
      { name: 'inv_issued', label: 'Vystaveno', type: 'date', value: inv.issued, unsure: u('invoice.issued'), evidence: dateEvidence(inv.issued) },
      { name: 'inv_due', label: 'Splatnost', type: 'date', value: inv.due, unsure: u('invoice.due'), evidence: dateEvidence(inv.due) },
      { name: 'inv_vs', label: 'Variabilní symbol', value: inv.vs, unsure: u('invoice.vs'), evidence: inv.vs },
      { name: 'inv_account', label: 'Číslo účtu', value: inv.account, unsure: u('invoice.account'), evidence: inv.account },
    ] });
  }
  if (hl) {
    groups.push({ title: 'Zpráva', fields: [
      { name: 'h_visitDate', label: 'Datum vyšetření', type: 'date', value: hl.visitDate, unsure: u('health.visitDate'), evidence: dateEvidence(hl.visitDate) },
      { name: 'h_doctor', label: 'Lékař', value: hl.doctor, unsure: u('health.doctor'), evidence: textEvidence(hl.doctor) },
      { name: 'h_facility', label: 'Zařízení', value: hl.facility, unsure: u('health.facility'), evidence: textEvidence(hl.facility) },
      { name: 'h_specialty', label: 'Obor', value: hl.specialty, unsure: u('health.specialty') },
      { name: 'h_fuDate', label: 'Další kontrola', type: 'date', value: hl.followUp?.date ?? null, unsure: u('health.followUp.date'), evidence: dateEvidence(hl.followUp?.date) },
      { name: 'h_fuText', label: 'Kontrola – poznámka', value: hl.followUp?.text ?? null },
    ] });
    (hl.diagnoses ?? []).forEach((x, i) => groups.push({ name: 'diagnoses', title: `Diagnóza: ${x.name ?? x.code ?? i + 1}`, optional: true, fields: [
      { name: 'code', label: 'Kód', value: x.code, unsure: u(`health.diagnoses[${i}].code`), evidence: x.code },
      { name: 'name', label: 'Název', value: x.name, evidence: textEvidence(x.name) },
    ] }));
    (hl.meds ?? []).forEach((x, i) => groups.push({ name: 'meds', title: `Lék: ${x.name ?? i + 1}`, optional: true, fields: [
      { name: 'name', label: 'Lék', value: x.name, unsure: u(`health.meds[${i}].name`), evidence: textEvidence(x.name) },
      { name: 'dose', label: 'Síla', value: x.dose, unsure: u(`health.meds[${i}].dose`), evidence: textEvidence(x.dose) },
      { name: 'schedule', label: 'Dávkování', value: x.schedule },
    ] }));
    (hl.labs ?? []).forEach((x, i) => groups.push({ name: 'labs', title: `Výsledek: ${x.name ?? i + 1}`, optional: true, fields: [
      { name: 'name', label: 'Vyšetření', value: x.name, unsure: u(`health.labs[${i}].name`), evidence: textEvidence(x.name) },
      { name: 'value', label: 'Hodnota', type: 'number', unit: x.unit ?? undefined, value: x.value, unsure: u(`health.labs[${i}].value`), evidence: numberEvidence(x.value) },
      { name: 'valueText', label: 'Hodnota slovy', value: x.valueText },
      { name: 'unit', label: 'Jednotka', value: x.unit },
      { name: 'lo', label: 'Dolní mez', type: 'number', value: x.lo, unsure: u(`health.labs[${i}].lo`), evidence: numberEvidence(x.lo) },
      { name: 'hi', label: 'Horní mez', type: 'number', value: x.hi, unsure: u(`health.labs[${i}].hi`), evidence: numberEvidence(x.hi) },
      { name: 'refText', label: 'Referenční meze', value: x.refText, evidence: textEvidence(x.refText) },
    ] }));
    (hl.recommendations ?? []).forEach((x, i) => groups.push({ name: 'recommendations', title: `Doporučení ${i + 1}`, optional: true, fields: [
      { name: 'text', label: 'Text ze zprávy', type: 'textarea', value: x, unsure: u(`health.recommendations[${i}]`), evidence: textEvidence(x) },
    ] }));
  }
  (data.deadlines ?? []).forEach((x, i) => groups.push({ name: 'deadlines', title: `Lhůta ${i + 1}`, optional: true, fields: [
    { name: 'date', label: 'Datum', type: 'date', value: x.date, unsure: u(`deadlines[${i}].date`), evidence: dateEvidence(x.date) },
    { name: 'text', label: 'Co', value: x.text },
  ] }));

  const build = v => ({
    title: (v.title ?? '').trim() || d.title, kind: v.kind || null, date: v.date ?? null, issuer: v.issuer ?? null, summary: v.summary ?? null, validTo: v.validTo ?? null,
    invoice: inv ? { vendor: v.inv_vendor ?? null, ico: digits(v.inv_ico), amount: v.inv_amount ?? null, currency: v.inv_currency ? String(v.inv_currency).trim().toUpperCase() : null, issued: v.inv_issued ?? null, due: v.inv_due ?? null, vs: digits(v.inv_vs), account: v.inv_account ?? null } : null,
    health: hl ? {
      visitDate: v.h_visitDate ?? null, doctor: v.h_doctor ?? null, facility: v.h_facility ?? null, specialty: v.h_specialty ?? null,
      diagnoses: v.diagnoses ?? [], meds: v.meds ?? [], recommendations: (v.recommendations ?? []).map(r => r.text).filter(Boolean),
      labs: (v.labs ?? []).map(l => ({ name: l.name ?? null, value: l.value ?? null, valueText: l.valueText ?? null, unit: l.unit ?? null, lo: l.lo ?? null, hi: l.hi ?? null, refText: l.refText ?? null, flag: null })),
      followUp: v.h_fuDate || v.h_fuText ? { date: v.h_fuDate ?? null, text: v.h_fuText ?? null } : null,
    } : null,
    deadlines: (v.deadlines ?? []).filter(x => x.date).map(x => ({ date: x.date, text: x.text ?? null })),
  });

  if (manual && hl) {
    // prázdné řádky k vyplnění; zapíšou se jen zaškrtnuté („Zapsat“) a vyplněné
    for (let i = 0; i < MANUAL_ROWS; i++) groups.push({ name: 'labs', title: `Výsledek ${i + 1}`, optional: true, include: false, fields: [
      { name: 'name', label: 'Vyšetření', value: null }, { name: 'value', label: 'Hodnota', type: 'number', value: null }, { name: 'valueText', label: 'Hodnota slovy', value: null },
      { name: 'unit', label: 'Jednotka', value: null }, { name: 'lo', label: 'Dolní mez', type: 'number', value: null }, { name: 'hi', label: 'Horní mez', type: 'number', value: null },
    ] });
    for (let i = 0; i < MANUAL_ROWS; i++) groups.push({ name: 'meds', title: `Lék ${i + 1}`, optional: true, include: false, fields: [
      { name: 'name', label: 'Lék', value: null }, { name: 'dose', label: 'Síla', value: null }, { name: 'schedule', label: 'Dávkování', value: null },
    ] });
  }

  const el = review({
    title: data.title || d.title,
    source: src,
    fields, groups,
    proposal: manual ? { source: 'rucne', label: 'ruční kontrola', intro: 'Návrh AI zatím není. Údaje opište z originálu tlačítkem Upravit u každého pole; nic se nezapíše, dokud nepotvrdíte.' } : undefined,
    notices: manual ? [notice(manualText(d), { tone: 'info', icon: 'clock' })] : [],
    submit: 'Potvrdit a uložit',
    onSubmit: async v => {
      const body = build(v);
      // Zpráva bez údajů se do Zdraví nezapíše a přestane čekat na kontrolu. U ruční kontroly je to výchozí stav,
      // proto se nejdřív zeptá; uložit jen dokument jde dál (zpráva bez čeho zapsat, třeba potvrzení o návštěvě).
      const emptyHealth = body.kind === 'zdravotni' && !someValue(body.health);
      if (emptyHealth && !(await ask('Potvrdit bez údajů zprávy?', 'Nevyplnili jste žádný údaj zprávy (datum vyšetření, lékař, výsledky ani léky), takže se do Zdraví nezapíše žádná událost. Dokument se uloží jako potvrzený a přestane čekat na kontrolu.', { ok: 'Potvrdit bez údajů', cancel: 'Vyplnit údaje' }))) {
        throw new ApiError('Potvrzení zrušeno.', { code: 'CANCELLED' });
      }
      const r = await api.post(`/dokumenty/${d.id}/potvrdit`, { data: body });
      const skipped = (r.skipped ?? []).map(k => SKIPPED[k] ?? k);
      const failed = (r.failed ?? []).map(k => SKIPPED[k] ?? k);
      toast(['Dokument je potvrzený.', emptyHealth ? 'Údaje zprávy nejsou vyplněné, do Zdraví se nic nezapsalo.' : null, skipped.length ? `Část ${skipped.join(', ')} v aplikaci není, údaje zůstaly v dokumentu.` : null, failed.length ? `Do části ${failed.join(', ')} se údaje zapsat nepodařilo.` : null].filter(Boolean).join(' '), failed.length ? 'warn' : 'good');
      refreshBadges();
      delete el.dataset.unsaved;
      if (r.offerAsset) await assetDialog(d);
      go(href('dokumenty', 'vse', d.id));
    },
    onReject: manual ? null : async () => {
      await api.post(`/dokumenty/${d.id}/zahodit`, {});
      toast('Návrh je zahozený, dokument zůstal uložený.', 'info');
      refreshBadges();
      delete el.dataset.unsaved;
      go(href('dokumenty', 'vse', d.id));
    },
  });
  mount(root,
    (data.kind === 'zdravotni' || hl) ? notice(HEALTH_NOTE) : null,
    uns.size ? notice('Údaje označené jako nejisté AI nenašla v textu dokumentu, nebo je přečetla jen zčásti. Před uložením je přijměte, opravte nebo vynechte.', { tone: 'warn' }) : null,
    data.validTo || (data.deadlines ?? []).length ? h('p.help', 'Platnost a lhůty se zapíšou do Termínů jen s obecným názvem; podrobnosti uvidíte po odemčení v dokumentu.') : null,
    el);
}
