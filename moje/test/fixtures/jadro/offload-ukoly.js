// Funkce pro test ctx.offload (lib/offload.js): běží ve vlákně, data jsou vymyšlená.
export function echo(data) {
  return { got: data, double: data.n * 2 };
}

export function chunks(data, { send }) {
  for (let i = 0; i < data.count; i += 10) send(Array.from({ length: Math.min(10, data.count - i) }, (_, k) => i + k));
  return { done: true };
}

export function spin() {
  for (;;) { /* nikdy neskončí */ }
}

export function hog() {
  const keep = [];
  for (;;) keep.push(new Array(1e5).fill(Math.random()));
}

export function fail() {
  throw Object.assign(new Error('Obsah cizího souboru: Jana Vymyšlená'), { code: 'NOT_ICS' });
}

export function failPlain() {
  throw new Error('Obsah cizího souboru: Jana Vymyšlená');
}

export function bytes(data) {
  return data.length;
}

export const notFunction = 42;

/** Hodně malých dávek s krátkými přestávkami (zrušení uprostřed odesílání). */
export async function chatty(data, { send }) {
  for (let i = 0; i < data.n; i++) {
    send(i);
    if (i % 50 === 0) await new Promise(r => setTimeout(r, 1));
  }
  return 'done';
}

export async function slow(data) {
  await new Promise(r => setTimeout(r, data.ms));
  return 'slow';
}
