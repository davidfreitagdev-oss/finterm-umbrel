// Vstup přes FinTerm. Port 8421 není za přihlášením do Umbrelu, proto server obsluhuje /api/* jen s propustkou:
// FinTerm (za přihlášením) vydá jednorázový lístek na 60 s, Moje ho vymění za propustku na 30 dní v hlavičce X-Moje-Vstup.
// Heslo trezoru je další, hlavní vrstva; propustka sama žádná data neotevře.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './util.js';

export const TICKET_MS = 60_000;
export const PASS_MS = 30 * 86_400_000;
const SEED_MIN = 32;
const SKEW_MS = 5_000; // drobná oprava hodin mezi vydáním a použitím; obě části běží na stejném stroji
const USED_MAX = 4_096;
const TRIES = 10;
const TRIES_MS = 60_000;

/** Klíč pro jeden účel ze společného tajemství aplikace (APP_SEED Umbrelu); null = tajemství chybí nebo je krátké. */
export function deriveKey(seed, purpose) {
  return typeof seed === 'string' && seed.length >= SEED_MIN ? Buffer.from(hkdfSync('sha256', seed, '', `finterm/moje/${purpose}/v1`, 32)) : null;
}

/** Tvar obou průkazů: <druh>.<konec platnosti v ms>.<16 náhodných bajtů>.<HMAC-SHA256 předchozího textu>. */
const PROOF = /^([a-z]1)\.(\d{13})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const sign = (key, text) => createHmac('sha256', key).update(text).digest('base64url');

function issue(key, kind, exp) {
  const text = `${kind}.${exp}.${randomBytes(16).toString('base64url')}`;
  return `${text}.${sign(key, text)}`;
}

/** → {exp, nonce}, nebo null. Podpis se porovnává jako text, takže jiný zápis stejných bajtů neprojde. */
function verify(key, kind, value) {
  const m = typeof value === 'string' && value.length <= 128 ? PROOF.exec(value) : null;
  if (!m || m[1] !== kind) return null;
  const [, , exp, nonce, mac] = m;
  return timingSafeEqual(Buffer.from(mac), Buffer.from(sign(key, `${kind}.${exp}.${nonce}`))) ? { exp: Number(exp), nonce } : null;
}

/**
 * Míří adresa na /api i v zápisu, který server neobsluhuje (//api, /API, /%61pi, /x/../api, http://host/api)? Bez propustky
 * dostane stejnou odpověď jako kanonická adresa; s propustkou skončí jako dřív chybou 400 nebo 404.
 */
export function aimsAtApi(target) {
  let p = String(target).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]*/i, '').split(/[?#]/, 1)[0];
  for (let i = 0; i < 3 && p.includes('%'); i++) p = p.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const parts = p.toLowerCase().split(/[/\\]+/).map(s => s.replace(/;.*$/, '').trim()).filter(s => s && s !== '.');
  const real = [];
  for (const s of parts) if (s === '..') real.pop(); else real.push(s);
  return parts[0] === 'api' || real[0] === 'api';
}

/**
 * Bez tajemství (vývoj, testy) se propustka nevyžaduje, jen když server poslouchá výhradně na loopbacku (`listen(true)`);
 * jinak se /api/* neobsluhuje vůbec. Dokud se `listen` nezavolá, platí přísnější možnost.
 */
export function createEntrance({ seed, clock = Date.now, log = () => {} } = {}) {
  const ticketKey = deriveKey(seed, 'listek'), passKey = deriveKey(seed, 'propustka');
  // Lístek vydaný před startem se odmítne: použité lístky jsou jen v paměti a po restartu by jinak prošel podruhé.
  let started = clock();
  const used = new Map(); // náhodná část použitého lístku → konec platnosti
  let open = false, fails = 0, failsUntil = 0;

  const denied = () => new HttpError(403, 'Lístek z FinTermu neplatí nebo už vypršel. Otevřete Moje znovu z FinTermu.', { code: 'LISTEK' });
  const busy = until => Object.assign(new HttpError(429, 'Příliš mnoho neplatných pokusů. Počkejte chvíli a otevřete Moje znovu z FinTermu.', { code: 'POKUSY' }), { extra: { retryAfter: Math.max(1, Math.ceil((until - clock()) / 1000)) } });

  /** Neplatný pokus. Počítadlo je společné; platný lístek projde i při vyčerpaných pokusech, takže majitele nikdo nezablokuje. */
  function fail() {
    const now = clock();
    if (now >= failsUntil || failsUntil - now > TRIES_MS) { fails = 0; failsUntil = now + TRIES_MS; }
    if (++fails <= TRIES) return denied();
    if (fails === TRIES + 1) log(`vstup: víc než ${TRIES} neplatných lístků za minutu`);
    return busy(failsUntil);
  }

  return {
    /** Start serveru: `loopback` = poslouchá jen na loopbacku. */
    listen(loopback) {
      open = !passKey && loopback;
      if (!passKey && !open) log('vstup: chybí FINTERM_SEED (aspoň 32 znaků), /api se neobsluhuje');
    },
    /** Smí požadavek s touto hlavičkou X-Moje-Vstup dál? */
    passes(header) {
      if (!passKey) return open;
      const p = verify(passKey, 'p1', header);
      return p !== null && p.exp > clock();
    },
    refusal: () => new HttpError(403, passKey ? 'Otevřete Moje přes FinTerm.' : 'Moje nedostala od Umbrelu tajný klíč (FINTERM_SEED), proto data nevydá. Restartujte FinTerm v Umbrelu.', { code: 'VSTUP' }),
    /** Vymění lístek za propustku. */
    exchange(ticket) {
      const now = clock();
      const t = ticketKey && verify(ticketKey, 'v1', ticket);
      if (now < started) started = now; // hodiny opravené zpět: jinak by se nové lístky odmítaly, dokud čas nedoběhne
      for (const [nonce, exp] of used) if (exp <= now - SKEW_MS) used.delete(nonce);
      if (!t || t.exp <= now || t.exp > now + TICKET_MS + SKEW_MS || t.exp - TICKET_MS <= started || used.has(t.nonce)) throw fail();
      // plnou paměť vyprázdní čas; zapomenout použitý lístek by ho pustilo podruhé
      if (used.size >= USED_MAX) throw busy(now + TICKET_MS);
      used.set(t.nonce, t.exp);
      const exp = now + PASS_MS;
      return { propustka: issue(passKey, 'p1', exp), do: new Date(exp).toISOString() };
    },
  };
}
