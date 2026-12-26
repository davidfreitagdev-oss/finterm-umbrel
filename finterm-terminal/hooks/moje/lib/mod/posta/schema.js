// Schémata kolekcí a vstupů pošty. Obě kolekce jsou v části ops (MODULY.md kap. 4).

const str = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const opt = (maxLength, extra = {}) => ({ type: ['string', 'null'], maxLength, ...extra });
const int = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const optInt = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: ['integer', 'null'], minimum, maximum });
const bool = { type: 'boolean' };
const when = { type: ['string', 'null'], format: 'datetime' };
const day = { type: ['string', 'null'], format: 'date' };
const ID = '^[A-Za-z0-9_-]{1,120}$';

const address = { type: 'object', properties: { name: opt(200), addr: opt(320) } };
const addresses = n => ({ type: 'array', maxItems: n, items: address });

export const AI_STATES = ['vypnuto', 'ceka', 'bezi', 'hotovo', 'chyba'];
export const CATEGORIES = ['odpovedet', 'zaplatit', 'vyridit', 'termin', 'informace', 'newsletter', 'podezrele'];
export const MAIL_STATES = ['nova', 'odlozena', 'vyrizena'];
export const TONES = ['vykani', 'tykani', 'neutralni'];

// Výsledek AI zapisuje modul ai (MODULY.md kap. 1 a 5). Známá pole mají meze; pole navíc se snesou, aby nová verze
// modulu ai nezastavila zápis výsledku. Do části ops nesmí nic ze soukromé části, to hlídá modul ai i tento modul.
const UNSURE_MAX = 60;
const ai = {
  type: ['object', 'null'],
  additionalProperties: true,
  properties: {
    status: { type: 'string', enum: AI_STATES },
    model: opt(120), at: when, error: opt(300),
    // modul ai: 8 polí třídění, summary, action a u každé z nejvýš 5 cest až 7 polí (MODULY.md kap. 5) = 45
    unsure: { type: 'array', maxItems: UNSURE_MAX, items: str(120) },
    category: { type: ['string', 'null'], enum: [...CATEGORIES, null] },
    priority: optInt(1, 3),
    summary: opt(300), action: opt(160), deadline: opt(40),
    needsReply: { type: ['boolean', 'null'] },
    // aiInstruction: příznak (true = text dává pokyny pro AI); trip: položky cest podle schématu TRIAGE modulu ai (nejvýš 5)
    aiInstruction: { type: ['boolean', 'string', 'null'], maxLength: 1000 },
    invoice: { type: ['object', 'null'], additionalProperties: true },
    trip: { type: ['boolean', 'object', 'array', 'null'], additionalProperties: true, maxItems: 20 },
  },
};

const replies = {
  type: ['object', 'null'],
  additionalProperties: true,
  properties: {
    status: { type: 'string', enum: AI_STATES },
    items: { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: true, properties: { title: str(60), text: str(6000) } } },
    hint: opt(500), tone: { type: ['string', 'null'], enum: [...TONES, null] },
    at: when, model: opt(120), error: opt(300),
    unsure: { type: 'array', maxItems: UNSURE_MAX, items: str(120) },
  },
};

export const MAIL = {
  type: 'object',
  properties: {
    sourceId: str(120, { pattern: ID }),
    remoteId: str(300),
    threadId: str(400),
    messageId: opt(300),
    references: { type: 'array', maxItems: 30, items: str(300) },
    inReplyTo: opt(300),
    dir: { type: 'string', enum: ['in', 'out'] },
    from: address,
    to: addresses(50),
    cc: addresses(50),
    replyTo: addresses(10),
    subject: str(500),
    at: { type: 'string', format: 'datetime' },
    text: opt(64_000),
    quote: opt(20_000),
    signature: opt(2_000),
    quoteMode: opt(10),
    links: { type: 'array', maxItems: 100, items: { type: 'object', properties: { text: str(200), url: str(2000), host: str(253) } } },
    files: {
      type: 'array', maxItems: 50,
      items: { type: 'object', properties: { name: str(180), mime: str(100), size: int(), part: str(80), inline: bool, invoice: bool, docId: { type: ['string', 'null'], maxLength: 120, pattern: ID } } },
    },
    hints: { type: 'array', maxItems: 30, items: { type: 'object', properties: { code: str(40), level: { type: 'string', enum: ['info', 'warn', 'high'] }, text: str(300) } } },
    notes: { type: 'array', maxItems: 10, items: str(60) },
    bulk: bool,
    otp: bool,
    question: bool,
    lang: opt(5),
    size: int(),
    state: { type: 'string', enum: MAIL_STATES },
    snoozeUntil: when,
    doneAt: when,
    waitHidden: bool,
    textRemoved: bool,
    authserv: opt(100),
    ai,
    replies,
    invite: {
      type: ['object', 'null'],
      properties: {
        method: opt(20), uid: opt(300), sequence: int(0, 100000), summary: opt(300), location: opt(300), start: opt(30), end: opt(30), allDay: bool,
        organizer: opt(200), partstat: opt(30), status: opt(30),
      },
    },
    // verified: odesílatel ověřený důvěryhodnou hlavičkou (DMARC/DKIM); jen pak termín fikce vznikne sám
    datovka: { type: ['object', 'null'], properties: { delivered: day, fiction: day, verified: bool } },
    flow: { type: 'object', properties: { invoice: opt(20), trips: optInt(0, 50), datovka: opt(20) } },
    draft: { type: ['object', 'null'], properties: { at: when, uid: optInt(0) } },
  },
  required: ['sourceId', 'remoteId', 'threadId', 'dir', 'from', 'subject', 'at', 'state'],
};

const syncState = { type: ['object', 'null'], properties: { uidvalidity: int(0, 2 ** 32), lastUid: int(0, 2 ** 32) } };

export const SOURCE = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['gmail', 'imap'] },
    name: str(80),
    address: opt(320),
    host: opt(253),
    port: optInt(1, 65535),
    user: opt(320),
    password: opt(500),
    // null = nenastaveno (najde se samo), '' = uživatel zvolil „nevybráno“ (nenačítat odeslané / neukládat koncepty)
    folders: { type: 'object', properties: { inbox: opt(500), sent: opt(500), drafts: opt(500) } },
    sync: { type: 'object', properties: { in: syncState, out: syncState } },
    gmailAfter: optInt(0),
    trusted: { type: 'array', maxItems: 5, items: str(100) },
    folderList: { type: 'array', maxItems: 200, items: { type: 'object', properties: { raw: str(500), name: str(500) } } },
    state: { type: 'string', enum: ['pripojeno', 'chyba', 'heslo'] },
    lastSync: when,
    lastOk: when,
    error: { type: ['object', 'null'], properties: { code: str(40), message: str(300), at: when } },
    alerts: { type: 'array', maxItems: 5, items: str(300) },
    failures: int(0, 1000),
    nextTryAt: when,
    capabilities: { type: 'array', maxItems: 60, items: str(60) },
  },
  required: ['kind', 'name', 'state'],
};

/* ---------- vstupy tras ---------- */

export const IN_ADD_SOURCE = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['gmail', 'imap'] },
    name: opt(80),
    address: opt(320),
    host: opt(253),
    port: optInt(1, 65535),
    user: opt(320),
    password: opt(500),
  },
  required: ['kind'],
};

export const IN_UPDATE_SOURCE = {
  type: 'object',
  properties: {
    name: opt(80),
    address: opt(320),
    host: opt(253),
    port: optInt(1, 65535),
    user: opt(320),
    password: { type: ['string', 'object', 'null'], maxLength: 500, properties: { set: bool } },
    folders: { type: 'object', properties: { sent: opt(500), drafts: opt(500) } },
    trusted: { type: 'array', maxItems: 5, items: str(100, { pattern: '^[a-z0-9.-]{3,100}$' }) },
    untrust: str(100, { pattern: '^[a-z0-9.-]{3,100}$' }),
  },
};

export const IN_STATE = {
  type: 'object',
  properties: { state: { type: 'string', enum: MAIL_STATES }, snoozeUntil: when },
  required: ['state'],
};

export const IN_HIDE = { type: 'object', properties: { hide: bool }, required: ['hide'] };
export const IN_REPLIES = { type: 'object', properties: { hint: opt(500), tone: { type: ['string', 'null'], enum: [...TONES, null] } } };
export const IN_DRAFT = { type: 'object', properties: { text: str(8000, { minLength: 1 }), quote: bool }, required: ['text'] };

export const SETTINGS = {
  type: 'object',
  properties: {
    days: int(7, 90),
    autoReplies: bool,
    notifyUrgent: bool,
  },
};
export const SETTINGS_DEFAULTS = { days: 30, autoReplies: true, notifyUrgent: true };
