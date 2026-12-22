// Stránka Zařízení v bezhlavém Edge/Chrome: dotažení delší historie po dokončeném kratším, text po opakované chybě
// Googlu a karta Cvičení, na kterou vede výsledek hledání. Google je falešný, hodiny pevné (21. 12. 2026).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowser, browserBin, until, sleep, SMALL_TARGETS } from './lib.mjs';
import { startApp, PASSWORD } from './app.mjs';
import { request, fakeClock, fakeFetch } from '../helpers.js';
import google from '../../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { createZarizeni } from '../../../finterm-terminal/hooks/moje/lib/mod/zarizeni.js';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'zarizeni');
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-ukazkovyTajnyKlic000000000';
const S = 'https://www.googleapis.com/auth/googlehealth.';
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

/** Falešný Google: OAuth a Google Health API bez dat (součty i seznamy prázdné). */
const fetchImpl = fakeFetch(async url => {
  const u = new URL(url);
  if (u.href === 'https://oauth2.googleapis.com/token') return json(200, { access_token: 'ya29.ui', expires_in: 3599, refresh_token: '1//rui', scope: ['activity_and_fitness', 'health_metrics_and_measurements', 'sleep', 'settings'].map(s => `${S}${s}.readonly`).join(' ') });
  if (u.hostname !== 'health.googleapis.com') return json(404, {});
  if (u.pathname.endsWith('/identity')) return json(200, { healthUserId: '111' });
  if (u.pathname.endsWith('/pairedDevices')) return json(200, { pairedDevices: [{ deviceType: 'TRACKER', deviceVersion: 'Fitbit Air', batteryLevel: 80, lastSyncTime: '2026-12-21T07:05:00Z' }] });
  if (/:(daily)?[rR]ollUp$/.test(u.pathname)) return json(200, { rollupDataPoints: [] });
  return json(200, { dataPoints: [], nextPageToken: '' });
});

let a, b, p;
before(async () => {
  if (skip) return;
  a = await startApp({ modules: [google, createZarizeni({ historyPauseMs: 0, historyChunkDays: 30 })], fetchImpl, clock: fakeClock(Date.parse('2026-12-21T09:00:00+01:00')) });
  b = await startBrowser();
  p = await b.page();
  await p.size(1440, 900);
});
after(async () => { await b?.stop(); await a?.stop(); });

const api = (method, url, body) => p.ev(`(async()=>{const r=await fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers:{'Content-Type':'application/json',Authorization:'Bearer '+sessionStorage.getItem('moje.token')},body:${body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))}});return {status:r.status, json: await r.json().catch(()=>null)}})()`);
const state = () => a.app.ctx.col('zarizeniState').get('state');
const show = async (hash, text) => {
  await p.ev(`location.hash=${JSON.stringify(hash)}`);
  await p.waitText('#main', text, 10_000);
  await sleep(200);
};
const choices = () => p.ev(`[...document.querySelectorAll('#main [role=radiogroup] [role=radio]')].map(e=>e.textContent.trim())`);

test('po dotažení 90 dní jde dotáhnout delší historii; po roce už jen 2 roky', { skip }, async () => {
  await p.goto(a.url, `!!document.querySelector('.lock-card')`);
  assert.ok(await p.ev(`fetch('/api/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:${JSON.stringify(PASSWORD)}})}).then(r=>r.json()).then(j=>{sessionStorage.setItem('moje.token', j.token); return !!j.token})`));
  await p.goto(`${a.url}?znovu=1#/zarizeni`, `!!document.querySelector('#nav')`);
  const start = await api('POST', '/api/google/health/zacit', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const st = new URL(start.json.url).searchParams.get('state');
  assert.equal((await api('POST', '/api/potvrdit', { password: PASSWORD })).status, 200);
  assert.equal((await api('POST', '/api/google/health/dokoncit', { url: `http://127.0.0.1:8421/?state=${st}&code=4/0Akod` })).status, 200);
  await until(() => state()?.google?.lastOkAt, 10_000, 'první synchronizace');

  await show('#/zarizeni/prehled', 'Zdroje dat');
  assert.deepEqual(await choices(), ['90 dní', 'rok', '2 roky']);
  await p.clickText('90 dní', '#main [role=radiogroup]');
  await p.clickText('Dotáhnout historii', '#main');
  await until(() => state()?.history?.status === 'hotovo', 20_000, 'historie 90 dní');
  await show('#/zarizeni/spanek', 'Spánek');
  await show('#/zarizeni/prehled', 'Historie od');
  assert.equal(state().history.from, '2026-09-22');
  assert.match(await p.text('#main'), /Dotáhnout delší historii/);
  assert.deepEqual(await choices(), ['rok', '2 roky'], 'jen delší období, než je stažené');

  await p.clickText('Dotáhnout delší historii', '#main');
  await until(() => state()?.history?.status === 'hotovo' && state().history.from === '2025-12-21', 20_000, 'historie rok');
  await show('#/zarizeni/spanek', 'Spánek');
  await show('#/zarizeni/prehled', 'Historie od');
  assert.deepEqual(await choices(), ['2 roky']);
  assert.deepEqual(p.errors, []);
});

test('opakovaně nedostupný Google: text řekne, že se dotahování samo nenaváže a co udělat', { skip }, async () => {
  const cur = state();
  await a.app.ctx.col('zarizeniState').patch('state', { history: { ...cur.history, status: 'chyba', done: 2, total: 13, error: { code: 'TEMP', at: '2026-12-21T08:00:00.000Z', retryAt: '2026-12-21T08:01:00.000Z' } } });
  await show('#/zarizeni/spanek', 'Spánek');
  await show('#/zarizeni/prehled', 'Dotahování skončilo chybou');
  const text = await p.text('#main');
  assert.match(text, /Klepněte znovu na Dotáhnout historii, naváže se/);
  assert.doesNotMatch(text, /zkusí se to znovu/);
  assert.deepEqual(await choices(), ['90 dní', 'rok', '2 roky']);
  assert.deepEqual(p.errors, []);
});

test('cvičení: karta na Přehledu a odkaz z hledání na ni', { skip }, async () => {
  assert.equal((await api('POST', '/api/potvrdit', { password: PASSWORD })).status, 200);
  const token = (await api('POST', '/api/zarizeni/telefon')).json.token;
  const body = fs.readFileSync(path.join(FIX, '01-prvni-sync-vse.json'), 'utf8');
  const r = await request(a.port, 'POST', '/ingest/hc', { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  assert.equal(r.status, 200, r.text);
  const found = (await api('GET', `/api/hledat?q=${encodeURIComponent('večerní běh')}`)).json.items.find(i => i.title === 'Večerní běh');
  assert.equal(found?.link, '#/zarizeni/prehled?cviceni=2026-12-20');
  for (const [w, hgt] of [[360, 760], [1440, 900]]) {
    await p.size(w, hgt);
    await show('#/zarizeni/spanek', 'Spánek');
    await show(found.link, 'Cvičení');
    await p.waitText('#zarizeni-cviceni', 'Večerní běh', 10_000);
    const card = await p.text('#zarizeni-cviceni');
    assert.match(card, /Běh/);
    assert.match(card, /5,2\s*km/);
    assert.match(card, /zdroj: telefon/);
    assert.match(card, /3[45]\s*min/);
    assert.equal(await p.ev(`(()=>{const d=document.documentElement,m=document.querySelector('#main');return Math.max(d.scrollWidth-innerWidth, m.scrollWidth-m.clientWidth)})()`), 0, `posouvání do strany při ${w} px`);
    if (w < 400) assert.deepEqual(await p.ev(SMALL_TARGETS), [], 'dotykové cíle');
  }
  // starší okno bez cvičení: prázdný stav s vysvětlením
  await show('#/zarizeni/prehled?cviceni=2026-11-01', 'Cvičení');
  assert.match(await p.text('#zarizeni-cviceni'), /žádné cvičení.*na náramku stačí spustit záznam/s);
  assert.deepEqual(p.errors, []);
});
