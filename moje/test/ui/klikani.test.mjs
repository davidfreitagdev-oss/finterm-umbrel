// Pomůcky testů rozhraní (test/ui/lib.mjs): klik jen na prvek, který myš opravdu trefí, a srozumitelná chyba u gone().
// Regrese: v cesty.test.mjs padl klik na tlačítko okna na clonu (okno mezitím změnilo velikost), clona otevřela
// „Zahodit rozepsané?“ a test skončil jen hláškou „nedočkal jsem se: zmizení .modal“.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBrowser, browserBin } from './lib.mjs';

const skip = browserBin() ? false : 'Edge ani Chrome není k dispozici (BROWSER_BIN)';
const PAGE = `<!doctype html><meta charset="utf-8"><title>klikání</title>
<button id="b" onclick="hits.push('b')">Přidat</button>
<button id="volne" onclick="hits.push('volne')">Volné</button>
<div id="clona" class="overlay" onclick="hits.push('clona')"></div>
<div class="modal"><h2 class="modal-t">Nová položka</h2></div>
<script>window.hits = [];</script>
<style>#b{position:absolute;left:20px;top:20px;width:120px;height:40px}#volne{position:absolute;left:20px;top:300px;width:120px;height:40px}
#clona{position:fixed;left:0;top:0;width:400px;height:200px;background:rgba(0,0,0,.4)}</style>`;

let b, p;
before(async () => {
  if (skip) return;
  b = await startBrowser();
  p = await b.page();
  await p.size(800, 600);
  await p.goto(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
});
after(async () => { await b?.stop(); });

test('klik na zakrytý prvek neklikne na to, co ho zakrývá, a řekne co ho zakrývá', { skip }, async () => {
  await assert.rejects(p.click('#b'), /nedočkal jsem se: prvek #b \(zakrývá ho div#clona\.overlay\)/);
  assert.deepEqual(await p.ev('hits'), [], 'clona klik nedostala');
  await p.click('#volne');
  assert.deepEqual(await p.ev('hits'), ['volne']);
  // po odkrytí klik projde
  await p.ev(`document.getElementById('clona').remove(); true`);
  await p.clickText('Přidat');
  assert.deepEqual(await p.ev('hits'), ['volne', 'b']);
});

test('gone() při vypršení vypíše otevřená okna', { skip }, async () => {
  await assert.rejects(p.gone('.modal', 300), /zmizení \.modal .*Nová položka/);
});
