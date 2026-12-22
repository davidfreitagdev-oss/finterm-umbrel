// Dočasný profil prohlížeče pro testy rozhraní (B5-BEZP-UI-6): import z jiného profilu nesmí zůstat v TEMP ani v historii.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { startBrowser, browserBin, sleep } from './lib.mjs';

const skip = browserBin() ? false : 'chybí Edge/Chrome';
const importers = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('Importer_'));

test('B5-BEZP-UI-6: po stop() nezůstane Importer_* ani profil a historie profilu je bez file://', { skip, timeout: 60_000 }, async () => {
  const before = new Set(importers());
  const b = await startBrowser();
  // Edge zkouší import několik sekund po založení profilu
  await sleep(6000);
  const out = await b.stop();
  assert.deepEqual(out, { fileUrls: 0 });
  assert.equal(fs.existsSync(b.dir), false, 'profil smazaný');
  assert.deepEqual(importers().filter(n => !before.has(n)), []);
});
