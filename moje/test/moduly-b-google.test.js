// Opravy revize modulů (část B) – Google: google.request jen na hostitele své služby. Falešný fetch, vymyšlené údaje.
import test from 'node:test';
import assert from 'node:assert/strict';
import google from '../../finterm-terminal/hooks/moje/lib/mod/google.js';
import { createTestApp, fakeClock, fakeFetch } from './helpers.js';

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const S = 'https://www.googleapis.com/auth/googlehealth.';

test('M4-G1: google.request nepustí přístupový token na oauth2.googleapis.com (tokeninfo, revoke) u žádné služby', async t => {
  const sent = [];
  const fetchImpl = fakeFetch(async (url, init) => {
    const u = new URL(url);
    sent.push(`${init.method ?? 'GET'} ${u.host}${u.pathname}`);
    if (u.href === 'https://oauth2.googleapis.com/token') return json(200, { access_token: 'ya29.vymysleny', refresh_token: '1//vymysleny', expires_in: 3599, scope: ['activity_and_fitness', 'health_metrics_and_measurements', 'sleep', 'settings'].map(x => `${S}${x}.readonly`).join(' ') });
    return json(200, {});
  });
  const a = await createTestApp({ modules: [google], fetchImpl, clock: fakeClock(Date.parse('2026-12-21T09:00:00+01:00')) });
  t.after(a.close);
  await a.setup();
  const s = await a.post('/api/google/health/zacit', { clientId: '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com', clientSecret: 'GOCSPX-vymysleny' });
  const st = new URL(s.json.url).searchParams.get('state');
  await a.sudo(); assert.equal((await a.post('/api/google/health/dokoncit', { url: `http://127.0.0.1:8421/?state=${st}&code=4/abc` })).status, 200);
  const G = a.ctx.api.google;
  // povolený hostitel služby dál funguje
  assert.equal((await G.request('health', 'https://health.googleapis.com/v4/users/me/identity')).status, 200);
  sent.length = 0;
  for (const [service, url] of [['health', 'https://oauth2.googleapis.com/tokeninfo'], ['health', 'https://oauth2.googleapis.com/revoke?token=x'],
    ['calendar', 'https://oauth2.googleapis.com/tokeninfo'], ['mail', 'https://oauth2.googleapis.com/revoke?token=x']]) {
    await assert.rejects(G.request(service, url), e => e.code === 'HOST', `${service} ${url}`);
  }
  assert.deepEqual(sent, [], 'na oauth2.googleapis.com nic neodešlo');
});
