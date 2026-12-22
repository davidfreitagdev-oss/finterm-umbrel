import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PUBLIC_DIR, listFiles, render } from '../tools/files-json.mjs';

test('public/files.json vyjmenovává přesně soubory ve složce public', t => {
  if (!fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) return t.skip('rozhraní zatím ve složce není');
  const listed = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'files.json'), 'utf8'));
  assert.deepEqual(listed, listFiles(), 'spusťte: node moje/tools/files-json.mjs');
});

test('seznam je seřazený, s lomítky, bez files.json a odmítne nevhodný název', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moje-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'js', 'core'), { recursive: true });
  for (const f of ['index.html', 'files.json', 'js/core/dom.js', 'js/app.js', 'app.css']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(listFiles(dir), ['app.css', 'index.html', 'js/app.js', 'js/core/dom.js']);
  assert.equal(render(['a']), '[\n "a"\n]\n');
  fs.writeFileSync(path.join(dir, 'žlutý.js'), 'x');
  assert.throws(() => listFiles(dir), /neumí vydat/);
});
