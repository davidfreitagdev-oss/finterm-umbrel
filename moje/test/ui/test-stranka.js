// Testovací stránka (jen v kopii public/ při testech): formulář proti serveru, citlivá akce a náhled souboru.
import { h, mount } from '../core/dom.js';
import { api } from '../core/api.js';
import { card, form, button, toast } from '../core/ui.js';
import { registerPage } from '../core/router.js';

registerPage({
  id: 'test', label: 'Test', icon: 'star', group: 'prehled',
  async render(root, { signal }) {
    const items = await api.get('/testy', { signal });
    let rec = items[0] ?? null;
    const f = form([
      { name: 'title', label: 'Název', required: true },
      { name: 'amount', label: 'Částka', type: 'number' },
      { name: 'due', label: 'Termín', type: 'date' },
    ], rec ?? {}, {
      id: 'test-form', submit: 'Uložit záznam', success: 'Uloženo',
      onSubmit: async v => { rec = rec ? await api.put(`/testy/${rec.id}`, { ...v, rev: rec.rev }) : await api.post('/testy', v); window.__rec = rec; },
    });
    const img = h('img#test-img', { alt: 'Náhled', width: 40, height: 40 });
    mount(root,
      card('Záznam', {}, f, h('p#rec-info', rec ? `rev ${rec.rev}` : 'nový')),
      card('Citlivé', {}, button('Citlivá akce', { id: 'sudo-btn', onclick: async () => { await api.post('/testy-citlive'); toast('Citlivá akce provedena', 'good'); } })),
      card('Soubor', {}, button('Nahrát obrázek', {
        id: 'blob-btn',
        onclick: async () => {
          const c = document.createElement('canvas');
          c.width = c.height = 8;
          const blob = await new Promise(r => c.toBlob(r, 'image/png'));
          const up = await api.upload(blob, { comp: 'private', name: 'test.png' });
          const url = await api.blobUrl(up.blobId);
          img.src = url;
          window.__blobUrl = url;
        },
      }), img));
  },
});
