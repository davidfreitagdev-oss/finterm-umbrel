// Hledání nad otevřenými částmi trezoru. Index je jen v paměti a s uzavřením části zmizí.
import { cleanText, normText } from './util.js';

const K1 = 1.2;
const B = 0.75;
const TITLE_WEIGHT = 3;
const STEM_WEIGHT = 0.8;
const PREFIX_WEIGHT = 0.6;
const FRESH_GAIN = 0.5;
const FRESH_DAYS = 180;
const DAY_MS = 86_400_000;

const MAX_TEXT = 200_000;
const MAX_QUERY = 200;
const MAX_WORDS = 8;
const MAX_EXPANSION = 5000;
const SNIPPET = 200;
const SNIPPET_LEAD = 40;
const SLICE_MS = 8;

const WORD = /[\p{L}\p{N}]+/gu;
// Slovo v původním textu včetně kombinujících znamének a neviditelných znaků, které normText vypouští.
const RAW_WORD = /[\p{L}\p{N}\p{M}\u00ad\u200b-\u200d\u2060\ufeff]+/gu;
const ENDING = /(?<=^.{3,})(?:atech|atum|etem|ami|emi|imi|ymi|ovi|ove|ach|ech|ich|ych|eho|emu|iho|imu|ou|em|um|am|om|im|ym|mi|a|e|i|o|u|y)$/;
const SOFTENED = { c: 'k', z: 'h' };
const HARDENED = { k: 'c', h: 'z', g: 'z' };

const words = (s) => normText(s).match(WORD) ?? [];
const str = (v) => (typeof v === 'string' ? v : '');
const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;

// Tvary, podle kterých se poznají skloňovaná slova: faktura/faktuře, Praha/Praze, účet/účtu, nájem/nájmu.
function stems(word) {
  const out = new Set([word]);
  if (!/^[a-z]{3,}$/.test(word)) return out;
  const base = word.replace(ENDING, '');
  out.add(base);
  const last = base.at(-1);
  if (SOFTENED[last] && word === `${base}e`) out.add(base.slice(0, -1) + SOFTENED[last]);
  if (/[^aeiouy]e[kctnrlvm]$/.test(word) && word.length > 3) out.add(word.slice(0, -2) + word.at(-1));
  return out;
}

class Index {
  docs = new Map();
  postings = new Map();
  totalLength = 0;
  #vocab = [];
  #dirty = false;

  put(id, { title, text, date, kind }) {
    this.remove(id);
    const tf = new Map();
    const head = words(title);
    const body = words(str(text).slice(0, MAX_TEXT));
    for (const w of head) tf.set(w, (tf.get(w) ?? 0) + TITLE_WEIGHT);
    for (const w of body) tf.set(w, (tf.get(w) ?? 0) + 1);
    for (const [w, n] of tf) {
      let list = this.postings.get(w);
      if (!list) {
        this.postings.set(w, list = new Map());
        this.#dirty = true;
      }
      list.set(id, n);
    }
    const length = head.length + body.length;
    const at = Date.parse(str(date));
    this.docs.set(id, { length, kind: str(kind) || null, at: Number.isFinite(at) ? at : null, terms: [...tf.keys()] });
    this.totalLength += length;
  }

  remove(id) {
    const doc = this.docs.get(id);
    if (!doc) return;
    for (const w of doc.terms) {
      const list = this.postings.get(w);
      list.delete(id);
      if (!list.size) {
        this.postings.delete(w);
        this.#dirty = true;
      }
    }
    this.totalLength -= doc.length;
    this.docs.delete(id);
  }

  * #range(prefix) {
    if (this.#dirty) {
      this.#vocab = [...this.postings.keys()].sort();
      this.#dirty = false;
    }
    const v = this.#vocab;
    let lo = 0;
    let hi = v.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (v[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    for (let n = 0; lo < v.length && n < MAX_EXPANSION && v[lo].startsWith(prefix); lo++, n++) yield v[lo];
  }

  /** Slova indexu odpovídající slovu dotazu a jejich váha: přesně, jiný tvar, začátek slova. */
  expand(word) {
    const out = new Map();
    if (word.length > 1) for (const w of this.#range(word)) out.set(w, PREFIX_WEIGHT);
    if (/^[a-z]{4,}$/.test(word)) {
      const wanted = stems(word);
      const starts = new Set();
      for (const s of wanted) {
        const last = s.at(-1);
        starts.add(s);
        if (HARDENED[last]) starts.add(s.slice(0, -1) + HARDENED[last]);
        if (/[^aeiouy][kctnrlvm]$/.test(s)) starts.add(`${s.slice(0, -1)}e${last}`);
      }
      for (const start of starts) {
        if (start.length < 3) continue;
        for (const w of this.#range(start)) {
          if (w.length > start.length + 5) continue;
          for (const s of stems(w)) {
            if (!wanted.has(s)) continue;
            out.set(w, STEM_WEIGHT);
            break;
          }
        }
      }
    }
    if (this.postings.has(word)) out.set(word, 1);
    return out;
  }
}

/** Najde slova textu, která odpovídají dotazu. `known` je mezipaměť platná pro jedno hledání. */
function matches(text, hits, known, max) {
  const out = [];
  for (const m of text.matchAll(RAW_WORD)) {
    let word = known.get(m[0]);
    if (word === undefined) known.set(m[0], word = hits.get(normText(m[0])) ?? -1);
    if (word < 0) continue;
    out.push({ start: m.index, end: m.index + m[0].length, word });
    if (out.length >= max) break;
  }
  return out;
}

// Bez řídicích znaků směru (cleanText), aby pozice shod v úryvku platily i po čištění v /api/hledat.
const tidy = (s) => cleanText(s).replace(/[\p{Cc}\s]+/gu, ' ').trim();

function marked(text, found) {
  return { text, marks: found.map((m) => [m.start, m.end]) };
}

/** Úsek s nejvíc různými slovy dotazu. Vrací prostý text a pozice shod v něm, nikdy HTML. */
function snippet(source, hits, known) {
  const text = tidy(source.slice(0, MAX_TEXT));
  const found = matches(text, hits, known, 300);
  let best = null;
  for (let i = 0; i < found.length; i++) {
    const seen = new Set();
    let j = i;
    for (; j < found.length && found[j].end - found[i].start <= SNIPPET - SNIPPET_LEAD; j++) seen.add(found[j].word);
    const value = seen.size * 100 + (j - i);
    if (!best || value > best.value) best = { value, start: found[i].start, end: found[Math.max(i, j - 1)].end };
  }

  let from = best ? Math.max(0, best.start - SNIPPET_LEAD) : 0;
  if (from > 0) {
    const space = text.indexOf(' ', from);
    if (space !== -1 && space < best.start) from = space + 1;
    else if (isLow(text.charCodeAt(from))) from -= 1;
  }
  let to = Math.min(text.length, from + SNIPPET);
  if (to < text.length) {
    const space = text.lastIndexOf(' ', to);
    if (space > Math.max(from, best?.end ?? 0)) to = space;
    else if (isLow(text.charCodeAt(to))) to += 1;
  }
  const lead = from > 0 ? '…' : '';
  const shift = lead.length - from;
  return marked(
    `${lead}${text.slice(from, to)}${to < text.length ? '…' : ''}`,
    found.filter((m) => m.start >= from && m.end <= to).map((m) => ({ start: m.start + shift, end: m.end + shift })),
  );
}

export function createSearch(ctx) {
  const { clock, vault } = ctx;
  const sources = new Map();
  let pump = null;

  const isLocked = (err) => err?.code === 'LOCKED';
  const logError = (source, err) => ctx.log(`search: ${source.name} ${err?.code ?? err?.name ?? 'ERR'}`);

  function drop(source) {
    source.index = null;
    source.queue.clear();
  }

  function compOf(source) {
    source.comp ??= ctx.col(source.name)?.comp ?? null;
    return source.comp;
  }

  /** Připraví index otevřené kolekce. false = část je zavřená. */
  function load(source) {
    try {
      const comp = compOf(source);
      if (comp && vault.info()[comp] !== 'open') {
        drop(source);
        return false;
      }
      if (source.index) return true;
      const list = ctx.col(source.name).list();
      source.index = new Index();
      for (const rec of list) source.queue.add(rec.id);
      schedule();
      return true;
    } catch (err) {
      if (!isLocked(err)) logError(source, err);
      drop(source);
      return false;
    }
  }

  function view(source, id) {
    const rec = ctx.col(source.name).get(id);
    if (!rec || rec.deletedAt) return null;
    const v = source.fn(rec);
    return v && typeof v === 'object' ? { ...v, title: str(v.title), text: str(v.text) } : null;
  }

  function refresh(source, id) {
    source.queue.delete(id);
    try {
      const v = view(source, id);
      if (v) source.index.put(id, v);
      else source.index.remove(id);
    } catch (err) {
      if (isLocked(err)) {
        drop(source);
        return;
      }
      // Jeden vadný záznam nesmí vyřadit hledání ve zbytku kolekce.
      source.index?.remove(id);
      logError(source, err);
    }
  }

  function settle(source) {
    for (const id of source.queue) refresh(source, id);
  }

  // Indexuje na pozadí po krátkých úsecích, aby start s tisíci záznamů nezablokoval ostatní požadavky.
  function schedule() {
    if (pump) return;
    pump = setImmediate(() => {
      pump = null;
      const until = performance.now() + SLICE_MS;
      for (const source of sources.values()) {
        for (const id of source.queue) {
          if (performance.now() >= until) {
            schedule();
            return;
          }
          refresh(source, id);
        }
      }
    });
  }

  function searchable(collection, fn) {
    if (typeof collection !== 'string' || !collection || typeof fn !== 'function') throw new TypeError('search: chybí kolekce nebo funkce');
    if (sources.has(collection)) throw new TypeError(`search: kolekce ${collection} už je zapojená`);
    const source = { name: collection, fn, comp: null, index: null, queue: new Set() };
    sources.set(collection, source);
    ctx.on(`change:${collection}`, ({ id }) => {
      if (!source.index) return;
      source.queue.add(id);
      schedule();
    });
    const { ops, private: priv } = vault.info();
    if (ops === 'open' || priv === 'open') load(source);
  }

  /**
   * Přepočítá index kolekce (modul změnil, co ze záznamu do hledání posílá). Starý index platí, dokud se záznamy
   * na pozadí znovu neprojdou. true = přepočet naplánován, false = část je zavřená (index vznikne při otevření).
   */
  function reindex(collection) {
    const source = sources.get(collection);
    if (!source) throw new TypeError(`search: kolekce ${collection} není zapojená`);
    if (!source.index) return load(source);
    try {
      for (const rec of ctx.col(source.name).list({ fields: ['id'] })) source.queue.add(rec.id);
    } catch (err) {
      if (!isLocked(err)) logError(source, err);
      drop(source);
      return false;
    }
    for (const id of source.index.docs.keys()) source.queue.add(id);
    schedule();
    return true;
  }

  function search(q, { limit = 20, kinds = null, comp = null } = {}) {
    const query = [...new Set(words(str(q).slice(0, MAX_QUERY)))].slice(0, MAX_WORDS);
    const top = Math.min(100, Math.max(1, Math.trunc(limit) || 20));
    if (!query.length) return [];

    const open = [];
    for (const source of sources.values()) {
      if (!load(source) || (comp && compOf(source) !== comp)) continue;
      settle(source);
      if (source.index) open.push({ source, index: source.index, hits: new Map(), scores: new Map() });
    }
    let total = 0;
    let length = 0;
    for (const { index } of open) {
      total += index.docs.size;
      length += index.totalLength;
    }
    if (!total) return [];
    const average = length / total || 1;

    query.forEach((word, n) => {
      const found = [];
      let df = 0;
      for (const part of open) {
        const tf = new Map();
        for (const [term, weight] of part.index.expand(word)) {
          if (!part.hits.has(term)) part.hits.set(term, n);
          for (const [id, count] of part.index.postings.get(term)) tf.set(id, (tf.get(id) ?? 0) + weight * count);
        }
        df += tf.size;
        found.push([part, tf]);
      }
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      for (const [part, tf] of found) {
        for (const [id, f] of tf) {
          const { length: len } = part.index.docs.get(id);
          const s = part.scores.get(id) ?? { score: 0, words: 0 };
          s.score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * len / average));
          s.words += 1;
          part.scores.set(id, s);
        }
      }
    });

    const allowed = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
    let list = [];
    for (const part of open) {
      for (const [id, { score, words: matched }] of part.scores) {
        const doc = part.index.docs.get(id);
        if (allowed && !allowed.has(doc.kind)) continue;
        const age = doc.at === null ? null : Math.max(0, (clock() - doc.at) / DAY_MS);
        const fresh = age === null ? 1 : 1 + FRESH_GAIN * Math.exp(-age / FRESH_DAYS);
        list.push({ part, id, at: doc.at ?? -Infinity, matched, score: score * fresh });
      }
    }
    // Všechna slova dotazu; když je žádný záznam nemá, ty s nejvyšším počtem shod.
    const most = list.reduce((m, r) => Math.max(m, r.matched), 0);
    list = list.filter((r) => r.matched === most);
    list.sort((a, b) => b.score - a.score || (b.at > a.at ? 1 : b.at < a.at ? -1 : 0) || (a.id < b.id ? -1 : 1));

    const known = new Map(open.map((part) => [part, new Map()]));
    const out = [];
    for (const { part, id, score } of list) {
      if (out.length >= top) break;
      const v = view(part.source, id);
      if (!v) continue;
      const seen = known.get(part);
      const title = tidy(v.title).slice(0, 300);
      out.push({
        ref: `${part.source.name}/${id}`,
        title,
        titleMarks: marked(title, matches(title, part.hits, seen, 50)).marks,
        snippet: snippet(v.text, part.hits, seen),
        date: str(v.date) || null,
        kind: str(v.kind) || null,
        link: str(v.link).startsWith('#/') ? v.link : null,
        score: Math.round(score * 1e4) / 1e4,
      });
    }
    return out;
  }

  function onClose(closed) {
    for (const source of sources.values()) {
      if (source.comp && closed !== 'all' && source.comp !== closed) continue;
      drop(source);
    }
  }

  for (const comp of ['ops', 'private']) {
    ctx.on(`open:${comp}`, () => { for (const source of sources.values()) load(source); });
    ctx.on(`close:${comp}`, () => onClose(comp));
  }
  ctx.on('close:all', () => onClose('all'));

  return {
    searchable,
    search,
    reindex,
    status: () => [...sources.values()].map((s) => ({ collection: s.name, open: Boolean(s.index), docs: s.index?.docs.size ?? 0, waiting: s.queue.size })),
    stop() {
      clearImmediate(pump);
      pump = null;
      for (const source of sources.values()) drop(source);
    },
  };
}
