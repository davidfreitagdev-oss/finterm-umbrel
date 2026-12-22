// Balíček pro Umbrel: manifest, compose a názvy souborů. Jen čte soubory.
// Windows velikost písmen v názvech nerozlišuje, kontejner s Linuxem ano: chybný import by se projevil až po instalaci.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const FINTERM = path.join(REPO, 'finterm-terminal');
const APP = path.join(FINTERM, 'hooks', 'moje');
const PUBLIC = path.join(APP, 'public');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

/** Hodnota klíče na nejvyšší úrovni jednoduchého YAML, bez uvozovek. */
function top(yml, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(yml);
  assert.ok(m, `v umbrel-app.yml chybí ${key}`);
  return m[1].trim().replace(/^(["'])(.*)\1$/, '$2');
}

/** Řádky bloku `name:` s daným odsazením, bez komentářů a prázdných řádků. */
function block(yml, name, indent) {
  const lines = yml.split('\n').filter(l => l.trim() && !/^\s*#/.test(l));
  const from = lines.indexOf(`${' '.repeat(indent)}${name}:`);
  assert.notEqual(from, -1, `v docker-compose.yml chybí ${name}`);
  const rest = lines.slice(from + 1), end = rest.findIndex(l => l.search(/\S/) <= indent);
  return (end < 0 ? rest : rest.slice(0, end)).map(l => l.trimEnd());
}
const value = (lines, key) => lines.map(l => l.trim()).find(l => l.startsWith(`${key}:`))?.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
const items = (lines, key, indent) => block(lines.join('\n'), key, indent).map(l => l.trim().replace(/^- /, '').replace(/^(["'])(.*)\1$/, '$2'));
/** Klíče přímo na daném odsazení, seřazené. */
const keys = (lines, indent) => lines.filter(l => l.search(/\S/) === indent).map(l => /^\s*([\w-]+):/.exec(l)?.[1] ?? l.trim()).sort();

/** Jak se soubor na disku opravdu jmenuje: null, když existuje; jinak popis rozdílu. */
const listings = new Map();
function exactProblem(root, rel) {
  let dir = root;
  for (const part of rel.split('/')) {
    if (!listings.has(dir)) listings.set(dir, fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir) : []);
    const names = listings.get(dir);
    if (!names.includes(part)) {
      const similar = names.find(n => n.toLowerCase() === part.toLowerCase());
      return similar ? `na disku je „${similar}“, ne „${part}“` : `„${part}“ na disku není`;
    }
    dir = path.join(dir, part);
  }
  return null;
}

function walk(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    .flatMap(e => { const p = rel ? `${rel}/${e.name}` : e.name; return e.isDirectory() ? walk(dir, p) : [p]; });
}

const manifest = () => read(FINTERM, 'umbrel-app.yml');
const compose = () => read(FINTERM, 'docker-compose.yml');
/** Vícenásobný text (>-) z manifestu bez odsazení. */
function text(yml, key) {
  const m = new RegExp(`^${key}: >-\\n((?:(?:  .*)?\\n)+)`, 'm').exec(yml);
  assert.ok(m, `v umbrel-app.yml chybí ${key}`);
  return m[1].replace(/^ {2}/gm, '').trim();
}

test('jedna verze: manifest, VERSION FinTermu a package.json části Moje', () => {
  const pkg = JSON.parse(read(APP, 'package.json'));
  const code = /^const VERSION = '([^']+)';$/m.exec(read(FINTERM, 'app', 'server.js'));
  assert.ok(code, 'v server.js chybí VERSION');
  const version = top(manifest(), 'version');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual({ server: code[1], moje: pkg.version }, { server: version, moje: version });
  assert.equal(pkg.name, 'finterm-moje');
  assert.equal(top(manifest(), 'id'), 'finterm-terminal');
});

test('manifest: jediná aplikace v obchodě a texty podle ní', () => {
  const apps = fs.readdirSync(REPO, { withFileTypes: true }).filter(e => e.isDirectory() && fs.existsSync(path.join(REPO, e.name, 'umbrel-app.yml'))).map(e => e.name);
  assert.deepEqual(apps, ['finterm-terminal'], 'obchod nabízí každou složku s umbrel-app.yml');
  const yml = manifest(), description = text(yml, 'description'), notes = text(yml, 'releaseNotes');
  assert.ok(top(yml, 'tagline').length <= 100, 'tagline');
  assert.ok(description.length <= 4000, `description ${description.length}`);
  assert.ok(notes.length <= 2000, `releaseNotes ${notes.length}`);
  for (const t of [description, notes]) {
    for (const part of ['Finance | Moje', '8421', 'záchranný klíč', 'Daně', 'umbrelOS 2.0 nebo novější']) assert.ok(t.replace(/\s+/g, ' ').includes(part), `chybí ${part}`);
    assert.doesNotMatch(t, /finterm-moje|aplikac\S* Moje|ob(?:ě|ěma) aplikace|ftk_|klíč pro /i, 'Moje není samostatná aplikace a nic se do ní ručně nekopíruje');
  }
});

test('ikona z manifestu FinTermu existuje', () => {
  for (const app of [FINTERM]) {
    const m = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/main\/(.+)$/.exec(top(read(app, 'umbrel-app.yml'), 'icon'));
    assert.ok(m, 'ikona není v tomto repozitáři');
    assert.equal(exactProblem(REPO, m[1]), null, m[1]);
  }
});

test('compose: jen služby app_proxy, web a moje, bez závislostí mezi nimi', () => {
  const services = block(compose(), 'services', 0);
  assert.deepEqual(keys(services, 2), ['app_proxy', 'moje', 'web']);
  const lines = compose().split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  // když jedna část spadne, druhá běží dál
  assert.doesNotMatch(lines, /depends_on/);
});

test('brána: port a název kontejneru, žádná cesta bez přihlášení', () => {
  const proxy = block(compose(), 'app_proxy', 2), env = block(proxy.join('\n'), 'environment', 4);
  assert.deepEqual(keys(proxy, 4), ['environment']);
  // PROXY_AUTH_WHITELIST ani PROXY_AUTH_ADD: finanční část je za přihlášením do Umbrelu celá
  assert.deepEqual(keys(env, 6), ['APP_HOST', 'APP_PORT']);
  assert.equal(value(env, 'APP_HOST'), `${top(manifest(), 'id')}_web_1`);
  assert.equal(value(env, 'APP_PORT'), '8420');
  assert.equal(top(manifest(), 'port'), '8420');
});

const HARDENED = ['cap_drop', 'command', 'environment', 'healthcheck', 'image', 'init', 'read_only', 'restart', 'security_opt', 'stop_grace_period', 'tmpfs', 'user', 'volumes', 'working_dir'];

/** Omezení společná oběma kontejnerům. Přesný seznam klíčů: síť hostitele, privileged, cap_add, devices nebo pid by se sem jinak vloudily. */
function checkContainer(name, { port, health, volumes, extra = [] }) {
  const c = block(compose(), name, 2), env = block(c.join('\n'), 'environment', 4);
  assert.deepEqual(keys(c, 4), [...HARDENED, ...extra].sort(), name);
  assert.equal(value(c, 'image'), 'node:22-alpine');
  assert.equal(value(c, 'user'), '1000:1000');
  assert.equal(value(c, 'read_only'), 'true');
  assert.equal(value(c, 'init'), 'true');
  assert.equal(value(c, 'restart'), 'on-failure');
  assert.equal(value(c, 'stop_grace_period'), '20s');
  assert.equal(value(c, 'working_dir'), '/app');
  assert.equal(value(c, 'command'), '["node", "server.js"]');
  assert.deepEqual(items(c, 'cap_drop', 4), ['ALL']);
  assert.deepEqual(items(c, 'security_opt', 4), ['no-new-privileges:true']);
  assert.deepEqual(items(c, 'volumes', 4), volumes);
  for (const m of items(c, 'tmpfs', 4)) assert.match(m, /^\/tmp:(?=.*\bsize=\d+m\b)(?=.*\bnoexec\b)(?=.*\bnosuid\b)/);
  assert.equal(value(env, 'PORT'), port);
  assert.equal(value(env, 'DATA_DIR'), '/data');
  // stejný základ v obou kontejnerech, jinak by Moje lístky FinTermu nepoznala; hodnotu dodá umbrelOS
  assert.equal(value(env, 'FINTERM_SEED'), '${APP_SEED}');
  assert.ok(value(c, 'test').includes(`http://127.0.0.1:${port}${health}`), `${name}: healthcheck`);
  return { c, env };
}

test('kontejner moje: omezení, port, svazky a kontrola zdraví', () => {
  const { c, env } = checkContainer('moje', {
    port: '8421', health: '/healthz', extra: ['ports'],
    volumes: ['${APP_DATA_DIR}/hooks/moje:/app:ro', '${APP_DATA_DIR}/moje-data:/data'], // data FinTermu nevidí
  });
  assert.deepEqual(items(c, 'ports', 4), ['8421:8421']);
  assert.deepEqual(keys(env, 6), ['DATA_DIR', 'FINTERM_SEED', 'NODE_ENV', 'PORT', 'TZ']);
  // server se ukončuje sám do STOP_MS + 500 ms, teprve potom ho smí ukončit Docker
  const stopMs = Number(/^const STOP_MS = ([\d_]+);/m.exec(read(APP, 'server.js'))[1].replaceAll('_', ''));
  assert.ok(parseInt(value(c, 'stop_grace_period'), 10) * 1000 > stopMs + 500, 'stop_grace_period');
});

test('kontejner web: chování FinTermu 1.5.0 zůstává, do dat Moje nevidí a nemá zveřejněný port', () => {
  const { env } = checkContainer('web', {
    port: '8420', health: '/api/status',
    volumes: ['${APP_DATA_DIR}/app:/app:ro', '${APP_DATA_DIR}/data:/data'],
  });
  assert.deepEqual(keys(env, 6), ['BITCOIN_RPC_HOST', 'BITCOIN_RPC_PASS', 'BITCOIN_RPC_PORT', 'BITCOIN_RPC_USER', 'DATA_DIR', 'FINTERM_SEED', 'MOJE_URL', 'NODE_ENV', 'PORT', 'TZ']);
  assert.equal(value(env, 'MOJE_URL'), `http://${top(manifest(), 'id')}_moje_1:8421`);
  assert.equal(value(env, 'BITCOIN_RPC_HOST'), '${APP_BITCOIN_NODE_IP}');
  for (const k of ['PORT', 'USER', 'PASS']) assert.equal(value(env, `BITCOIN_RPC_${k}`), `\${APP_BITCOIN_RPC_${k}}`);
});

test('složky, které kontejnery připojují, jsou v repozitáři nebo je založí pre-start', () => {
  assert.equal(exactProblem(FINTERM, 'app/server.js'), null);
  assert.equal(exactProblem(FINTERM, 'hooks/moje/server.js'), null);
  assert.equal(exactProblem(FINTERM, 'data/.gitkeep'), null, 'bez složky data by ji Docker založil pro uživatele root');
  // moje-data v repozitáři není: aktualizace ji nekopíruje, zakládá ji háček (chování ověřuje finterm-terminal/test/pre-start.test.mjs)
  assert.match(read(FINTERM, 'hooks', 'pre-start'), /^prepare_moje_data \|\| /m);
  assert.ok(read(FINTERM, 'hooks', 'pre-start').includes('"${APP_ROOT_DIR}/moje-data"'));
});

test('hooks/moje: importy a adresy souborů přesně odpovídají názvům na disku', () => {
  const problems = [], unknown = [];
  let checked = 0;
  const check = (file, spec, base) => {
    checked++;
    const target = path.posix.normalize(path.posix.join(base, spec.replace(/[?#].*$/, '')));
    const p = target.startsWith('..') ? 'míří mimo hooks/moje' : exactProblem(APP, target);
    if (p) problems.push(`${file}: ${spec} – ${p}`);
  };
  for (const file of walk(APP).filter(f => /\.m?js$/.test(f))) {
    // bez řádků s komentářem: příklady v nich nejsou skutečné cesty
    const code = read(APP, file).replace(/^\s*(?:\/\/|\/?\*).*$/gm, ''), dir = path.posix.dirname(file);
    // import … from '…', export … from '…' (i přes víc řádků) a import '…'
    for (const m of code.matchAll(/(?:\bfrom|^\s*import)\s*(["'])([^"'\s]+)\1/gm)) {
      if (/^\.{0,2}\//.test(m[2])) check(file, m[2], dir);
      else if (!m[2].startsWith('node:')) unknown.push(`${file}: ${m[2]}`); // balíčky z npm aplikace nemá
    }
    for (const m of code.matchAll(/\bimport\s*\(\s*([^)]*?)\s*\)/g)) {
      const lit = /^(["'`])(\.{1,2}\/[^"'`$]+)\1$/.exec(m[1]);
      if (lit) check(file, lit[2], dir);
      else if (!/^(["'])node:[\w/]+\1$/.test(m[1])) unknown.push(`${file}: import(${m[1]})`);
    }
    for (const m of code.matchAll(/\bnew URL\(\s*([^,()]+?)\s*,\s*import\.meta\.url\s*\)/g)) {
      const lit = /^(["'`])([^"'`$]+)\1$/.exec(m[1]);
      if (lit) check(file, lit[2], dir); else unknown.push(`${file}: new URL(${m[1]})`);
    }
    // práce mimo hlavní vlákno: 'ical/job.js#parseIcal' se načítá podle textu, relativně k lib
    if (file.startsWith('lib/')) for (const m of code.matchAll(/(["'`])([\w-]+(?:\/[\w-]+)*\.js)#[A-Za-z_$][\w$]*\1/g)) check(file, m[2], 'lib');
  }
  assert.deepEqual(problems, []);
  // jediný import podle proměnné: adresu mu ověřuje offload.js; cokoli dalšího by tento test nezkontroloval
  assert.deepEqual(unknown, ['lib/offload-worker.js: import(url)']);
  assert.ok(checked > 300, `zkontrolováno jen ${checked} odkazů`);
});

test('public: files.json, index.html a manifest odkazují na skutečné soubory', () => {
  const list = JSON.parse(read(PUBLIC, 'files.json'));
  assert.ok(list.length > 10);
  const refs = [...read(PUBLIC, 'index.html').matchAll(/\b(?:src|href)="([^"#:]+)"/g)].map(m => m[1]);
  assert.ok(refs.length >= 3);
  const icons = JSON.parse(read(PUBLIC, 'manifest.webmanifest')).icons.map(i => i.src);
  const problems = [...list, ...refs, ...icons].map(f => [f, exactProblem(PUBLIC, f)]).filter(([, p]) => p).map(([f, p]) => `${f}: ${p}`);
  assert.deepEqual(problems, []);
  assert.deepEqual([...refs, ...icons].filter(f => !list.includes(f)), [], 'server vydává jen soubory z files.json');
});
