// hooks/pre-start on temporary folders: the data folder of the private part and the sync of app/.
// Runs the real script in bash (Git Bash on Windows) with docker, id and chown replaced by stubs; nothing outside the
// temporary folder is touched. PRE_START tests another copy of the script, BASH_BIN picks the shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';

const WIN = process.platform === 'win32';
const SCRIPT = process.env.PRE_START || join(import.meta.dirname, '..', 'hooks', 'pre-start');

function findBash() {
  // not bash.exe from System32: that one starts WSL
  const git = WIN ? ['C:/Program Files/Git', 'C:/Program Files (x86)/Git', join(process.env.LOCALAPPDATA || 'C:/', 'Programs', 'Git')].map(d => join(d, 'usr', 'bin', 'bash.exe')) : ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'];
  return [process.env.BASH_BIN, ...git].filter(Boolean).find(b => fs.existsSync(b)) || null;
}
const BASH = findBash();
const opts = { skip: BASH ? false : 'bash not found' };

const STUBS = {
  docker: `#!/bin/bash
echo "docker $*" >> "$STUB_LOG"
if [[ "$1" == inspect ]]; then
  if [[ "$STUB_RUNNING" == none ]]; then echo "no such container" >&2; exit 1; fi
  echo "$STUB_RUNNING"
fi
`,
  id: '#!/bin/bash\necho "$STUB_UID"\n',
  chown: '#!/bin/bash\necho "chown $*" >> "$STUB_LOG"\nexit "$STUB_CHOWN"\n',
};

const put = (file, text, mode) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, text); if (mode) fs.chmodSync(file, mode); };
const manifest = v => `manifestVersion: 1\nid: finterm-terminal\nname: FinTerm\nversion: "${v}"\n`;

/** installed = what umbrelOS has in app-data at the moment it runs the hook, store = the app store checkout */
function sandbox(t, { installed = '1.6.0', code = 'new code', store = '1.6.0' } = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'finterm-prestart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app data', 'finterm-terminal'), repo = join(root, 'store', 'finterm-terminal'), bin = join(root, 'bin'), log = join(root, 'calls.txt');
  put(join(app, 'umbrel-app.yml'), manifest(installed));
  put(join(app, 'app', 'server.js'), code);
  put(join(app, 'app', 'public', 'index.html'), code);
  put(join(app, 'data', 'state.json'), '{"portfolio":[1]}');
  put(join(app, 'hooks', 'pre-start'), fs.readFileSync(SCRIPT), 0o755);
  if (store) {
    put(join(repo, 'umbrel-app.yml'), manifest(store));
    put(join(repo, 'app', 'server.js'), 'new code');
    put(join(repo, 'app', 'public', 'index.html'), 'new code');
  }
  for (const [name, text] of Object.entries(STUBS)) put(join(bin, name), text, 0o755);
  put(log, '');
  const moje = join(app, 'moje-data');
  return {
    root, app, repo, moje,
    code: () => [fs.readFileSync(join(app, 'app', 'server.js'), 'utf8'), fs.readFileSync(join(app, 'app', 'public', 'index.html'), 'utf8')],
    run({ uid = 1000, chown = 0, running = 'none', env = {} } = {}) {
      fs.writeFileSync(log, '');
      const all = {
        SystemRoot: process.env.SystemRoot, PATH: [bin, dirname(BASH), WIN ? '' : process.env.PATH].filter(Boolean).join(delimiter),
        APP_DATA_DIR: app, SCRIPT_APP_REPO_DIR: repo, APP_ID: 'finterm-terminal',
        STUB_LOG: log, STUB_RUNNING: running, STUB_UID: String(uid), STUB_CHOWN: String(chown), ...env,
      };
      for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k]; else if (WIN && k !== 'PATH' && k !== 'SystemRoot') all[k] = all[k].replaceAll('\\', '/');
      const r = spawnSync(BASH, [join(app, 'hooks', 'pre-start')], { env: all, encoding: 'utf8', timeout: 60000 });
      return { status: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) };
    },
  };
}
const slash = p => p.replaceAll('\\', '/');
const mode = p => fs.statSync(p).mode & 0o777;

/** Everything below dir: type, mode, size, time of the last change and content. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort().map(rel => {
    const s = fs.statSync(join(dir, rel));
    return [slash(rel), s.isDirectory(), s.mode, s.mtimeMs, s.isDirectory() ? null : fs.readFileSync(join(dir, rel)).toString('hex')];
  });
}
function vault(moje) {
  put(join(moje, 'vault.json'), '{"v":1}', 0o600);
  put(join(moje, 'blobs', 'ab', 'file'), Buffer.from([0, 13, 10, 255]), 0o640);
  put(join(moje, '.hidden'), 'x', 0o600);
  const old = new Date('2026-01-02T03:04:05Z');
  for (const f of ['vault.json', 'blobs/ab/file', '.hidden', 'blobs/ab', 'blobs']) fs.utimesSync(join(moje, f), old, old);
}

function assertFolder(s, r) {
  assert.ok(fs.statSync(s.moje).isDirectory(), 'moje-data');
  assert.deepEqual(fs.readdirSync(s.moje), []);
  if (WIN) return; // Git Bash cannot always change the mode, the script then reports a failure and goes on
  assert.equal(mode(s.moje), 0o700);
  if (r) assert.doesNotMatch(r.out, /could not/);
}

test('pre-start: script has LF line endings and never deletes or works recursively on moje-data', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(text.startsWith('#!/usr/bin/env bash\n'));
  assert.ok(!text.includes('\r'), 'CRLF would break the script on Linux');
  const code = text.replace(/^\s*#.*$/gm, '');
  assert.doesNotMatch(code, /\brm\b|\bch(?:own|mod)\s+(?:-\S*R|--recursive)/);
});

test('pre-start: new installation creates moje-data and leaves the current code alone', opts, t => {
  const s = sandbox(t), r = s.run();
  assert.equal(r.status, 0, r.out);
  assertFolder(s, r);
  assert.deepEqual(s.code(), ['new code', 'new code']);
  assert.deepEqual(r.calls, [], 'no docker and no chown without root');
});

test('pre-start: update from 1.5.0 creates moje-data, syncs app/ and keeps the FinTerm data', opts, t => {
  // umbrelOS has already copied the new manifest and hooks/, app/ is still the old code
  const s = sandbox(t, { code: 'code 1.5.0' }), before = snapshot(join(s.app, 'data'));
  const r = s.run({ running: 'true' });
  assert.equal(r.status, 0, r.out);
  assertFolder(s, r);
  assert.deepEqual(s.code(), ['new code', 'new code']);
  assert.deepEqual(snapshot(join(s.app, 'data')), before);
  assert.equal(r.calls.at(-1), 'docker restart finterm-terminal_web_1');
  assert.deepEqual(r.calls.filter(c => !c.startsWith('docker inspect')), ['docker restart finterm-terminal_web_1'], 'only the web container is restarted');
});

test('pre-start: containers that do not run are not restarted', opts, t => {
  for (const running of ['none', 'false']) {
    const s = sandbox(t, { code: 'code 1.5.0' }), r = s.run({ running });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(s.code(), ['new code', 'new code']);
    assert.deepEqual(r.calls.filter(c => c.startsWith('docker restart')), [], running);
  }
});

test('pre-start: same version and existing moje-data – a second start changes nothing', opts, t => {
  const s = sandbox(t);
  assert.equal(s.run().status, 0);
  vault(s.moje);
  const before = snapshot(s.app), r = s.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(r.out, '');
  assert.deepEqual(snapshot(s.app), before);
  assert.deepEqual(r.calls, []);
});

test('pre-start: missing store checkout still creates moje-data and keeps the installed code', opts, t => {
  for (const env of [{}, { SCRIPT_APP_REPO_DIR: undefined }, { SCRIPT_APP_REPO_DIR: '' }]) {
    const s = sandbox(t, { code: 'code 1.5.0', store: null }), r = s.run({ env });
    assert.equal(r.status, 0, r.out);
    assertFolder(s, r);
    assert.deepEqual(s.code(), ['code 1.5.0', 'code 1.5.0']);
    assert.deepEqual(r.calls, []);
  }
});

test('pre-start: an update that is not confirmed yet is not deployed, moje-data is created', opts, t => {
  const s = sandbox(t, { code: 'code 1.6.0', store: '1.7.0' }), r = s.run({ running: 'true' });
  assert.equal(r.status, 0, r.out);
  assertFolder(s, r);
  assert.deepEqual(s.code(), ['code 1.6.0', 'code 1.6.0']);
  assert.deepEqual(r.calls, []);
});

test('pre-start: content of moje-data stays the same in every scenario, also as root', opts, t => {
  for (const conf of [{}, { code: 'code 1.5.0' }, { store: null }, { store: '1.7.0' }]) for (const uid of [0, 1000]) {
    const s = sandbox(t, conf);
    vault(s.moje);
    const before = snapshot(s.moje), r = s.run({ uid });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(snapshot(s.moje), before, JSON.stringify({ ...conf, uid }));
  }
});

test('pre-start: as root the folder is handed to 1000:1000, also when Docker has already created it', opts, t => {
  for (const exists of [false, true]) {
    const s = sandbox(t);
    if (exists) fs.mkdirSync(s.moje, { mode: 0o755 });
    const r = s.run({ uid: 0 });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls, [`chown 1000:1000 ${slash(s.moje)}`]); // the folder only, no -R
    assertFolder(s, r);
  }
});

test('pre-start: a failure around moje-data does not stop the code sync', opts, t => {
  // chown refused
  const a = sandbox(t, { code: 'code 1.5.0' }), ra = a.run({ uid: 0, chown: 1, running: 'true' });
  assert.equal(ra.status, 0, ra.out);
  assert.match(ra.out, /moje-data could not be prepared/);
  assertFolder(a);
  assert.equal(ra.calls[0], `chown 1000:1000 ${slash(a.moje)}`);
  assert.deepEqual(a.code(), ['new code', 'new code']);
  assert.equal(ra.calls.at(-1), 'docker restart finterm-terminal_web_1');
  // something else has the name
  const b = sandbox(t, { code: 'code 1.5.0' });
  put(b.moje, 'a file');
  const rb = b.run({ uid: 0 });
  assert.equal(rb.status, 0, rb.out);
  assert.match(rb.out, /moje-data could not be prepared/);
  assert.equal(fs.readFileSync(b.moje, 'utf8'), 'a file');
  assert.deepEqual(b.code(), ['new code', 'new code']);
});

test('pre-start: a link instead of moje-data is left alone', { skip: opts.skip || (WIN && 'links need special rights on Windows') }, t => {
  const s = sandbox(t, { code: 'code 1.5.0' }), target = join(s.root, 'disk');
  fs.mkdirSync(target); fs.chmodSync(target, 0o750);
  fs.symlinkSync(target, s.moje);
  const r = s.run({ uid: 0 });
  assert.equal(r.status, 0, r.out);
  assert.equal(mode(target), 0o750);
  assert.deepEqual(r.calls.filter(c => c.startsWith('chown')), []);
  assert.deepEqual(s.code(), ['new code', 'new code']);
});

test('pre-start: without APP_DATA_DIR the folder of the script is used', opts, t => {
  const s = sandbox(t, { code: 'code 1.5.0' }), r = s.run({ env: { APP_DATA_DIR: undefined, APP_ID: undefined }, running: 'true' });
  assert.equal(r.status, 0, r.out);
  assertFolder(s, r);
  assert.deepEqual(s.code(), ['new code', 'new code']);
  assert.equal(r.calls.at(-1), 'docker restart finterm-terminal_web_1');
});
