// Schémata kolekcí a vstupů modulu Výdaje. Všechny objekty bez dalších polí, texty a seznamy s mezemi.
const str = (max, extra = {}) => ({ type: 'string', maxLength: max, ...extra });
const ostr = (max, extra = {}) => ({ type: ['string', 'null'], maxLength: max, ...extra });
const day = { type: ['string', 'null'], format: 'date' };
const money = { type: ['number', 'null'], minimum: -1e11, maximum: 1e11 };
const ccy = { type: 'string', pattern: '^[A-Z]{3}$' };
const id = { type: 'string', format: 'id' };
const oid = { type: ['string', 'null'], format: 'id' };
const range = { type: 'object', properties: { from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } }, required: ['from', 'to'] };

export const CATEGORY_ID = { type: 'string', pattern: '^[a-z][a-z-]{1,30}$' };

export const ACCOUNT = {
  type: 'object',
  properties: {
    name: str(80, { minLength: 1 }), bank: ostr(40), number: ostr(40), iban: ostr(40), currency: ccy, own: { type: 'boolean' },
    coverage: { type: 'array', maxItems: 400, items: range },
    lastBalance: { type: ['object', 'null'], properties: { date: { type: 'string', format: 'date' }, amount: { type: 'number' } }, required: ['date', 'amount'] },
    note: ostr(500),
  },
  required: ['name', 'currency', 'own'],
};

export const TXN = {
  type: 'object',
  properties: {
    accountId: id, key: str(64), n: { type: 'integer', minimum: 1, maximum: 100000 }, bankId: ostr(120),
    date: { type: 'string', format: 'date' }, booked: { type: 'string', format: 'date' },
    amount: { type: 'number', minimum: -1e11, maximum: 1e11 }, currency: ccy, czk: money, rate: { type: ['number', 'null'], minimum: 0, maximum: 1e6 },
    rateSource: { type: ['string', 'null'], enum: ['vypis', 'cnb', null] }, rateDate: day,
    origAmount: money, origCurrency: { type: ['string', 'null'], pattern: '^[A-Z]{3}$' },
    counterName: ostr(300), counterAccount: ostr(60), vs: ostr(10), ks: ostr(10), ss: ostr(10), message: ostr(2000), type: ostr(200),
    kind: { type: 'string', enum: ['prevod', 'karta', 'karta-vratka', 'hotovost', 'vklad-hotovosti', 'poplatek', 'dan', 'urok', 'smena', 'dobiti', 'storno'] },
    merchant: ostr(300), city: ostr(120), category: CATEGORY_ID, by: { type: ['string', 'null'], enum: ['pravidlo', 'uzivatel', 'ai', null] },
    ruleId: oid, unsure: { type: 'boolean' }, pairId: oid, pairRejected: { type: 'array', maxItems: 20, items: id }, billId: oid, note: ostr(1000),
    importId: id, excluded: { type: 'boolean' }, possibleDup: { type: 'boolean' },
  },
  required: ['accountId', 'key', 'n', 'date', 'booked', 'amount', 'currency', 'kind', 'category', 'importId'],
};

export const RULE = {
  type: 'object',
  properties: { match: { type: 'string', enum: ['merchant', 'account'] }, value: str(200, { minLength: 1 }), label: ostr(200), category: CATEGORY_ID },
  required: ['match', 'value', 'category'],
};

export const BUDGET = { type: 'object', properties: { category: CATEGORY_ID, amount: { type: 'number', minimum: 1, maximum: 1e9 } }, required: ['category', 'amount'] };

const STMT_INFO = {
  type: 'object',
  properties: {
    accountId: id, currency: ccy, from: day, to: day, opening: money, closing: money, count: { type: 'integer', minimum: 0, maximum: 1e6 },
  },
  required: ['accountId', 'currency'],
};

/** Údaje pohybu z PDF, které uživatel v návrhu kontroluje a smí opravit. */
export const PROPOSAL_FIELDS = ['booked', 'amount', 'counterName', 'vs'];

const PROPOSAL_TXN = {
  type: 'object',
  properties: {
    // null = AI údaj nepřečetla spolehlivě (není v textu výpisu); uživatel ho doplní před uložením
    booked: day, amount: { type: ['integer', 'null'], minimum: -1e13, maximum: 1e13 }, counterName: ostr(300), counterAccount: ostr(60),
    vs: ostr(10), ks: ostr(10), ss: ostr(10), message: ostr(2000), unsure: { type: 'boolean' },
    unsureFields: { type: 'array', maxItems: 4, items: { type: 'string', enum: PROPOSAL_FIELDS } },
    // AI datum nebo částku vůbec neuvedla a součet zůstatků neukázal, zda jde o pohyb (třeba mezisoučet): uživatel
    // údaj doplní, nebo řádek při kontrole vynechá ({skip:true} v PROPOSAL_SAVE)
    partial: { type: 'boolean' },
  },
  required: ['booked', 'amount'],
};

export const IMPORT = {
  type: 'object',
  properties: {
    format: str(40), bank: ostr(40), encoding: ostr(40), fileName: ostr(200), sha256: ostr(64),
    state: { type: 'string', enum: ['hotovo', 'ceka-ai', 'navrh', 'chyba', 'odmitnuto'] },
    statements: { type: 'array', maxItems: 100, items: STMT_INFO },
    added: { type: 'integer', minimum: 0 }, known: { type: 'integer', minimum: 0 }, skipped: { type: 'integer', minimum: 0 }, possibleDup: { type: 'integer', minimum: 0 },
    docId: oid, error: ostr(300),
    proposal: {
      type: ['object', 'null'],
      properties: {
        account: ostr(60), currency: { type: ['string', 'null'], pattern: '^[A-Z]{3}$' }, opening: { type: ['integer', 'null'] }, closing: { type: ['integer', 'null'] },
        from: day, to: day, txns: { type: 'array', maxItems: 3000, items: PROPOSAL_TXN }, unsure: { type: 'array', maxItems: 50, items: str(60) },
      },
    },
  },
  required: ['format', 'state'],
};

export const PROFILE = {
  type: 'object',
  properties: {
    fingerprint: str(64, { pattern: '^[0-9a-f]{16,64}$' }), name: str(80, { minLength: 1 }), delimiter: { type: 'string', enum: [';', ',', '\t', '|'] },
    columns: { type: 'object', properties: Object.fromEntries(['date', 'booked', 'amount', 'debit', 'credit', 'currency', 'counterAccount', 'bankCode', 'counterName', 'message', 'vs', 'ks', 'ss', 'id', 'direction'].map(r => [r, { type: 'integer', minimum: 0, maximum: 500 }])) },
    dateOrder: { type: 'string', enum: ['dmy', 'ymd', 'mdy'] }, decimal: { type: 'string', enum: [',', '.'] }, expense: { type: 'string', enum: ['sign', 'direction', 'two'] },
    outValue: ostr(60), currency: ccy, accountId: oid,
  },
  required: ['fingerprint', 'name', 'delimiter', 'columns', 'dateOrder', 'decimal', 'expense', 'currency'],
};

export const RECURRING = {
  type: 'object',
  properties: {
    key: str(240), name: ostr(300), counterAccount: ostr(60), category: CATEGORY_ID, period: { type: 'integer', minimum: 1, maximum: 400 },
    lastDate: { type: 'string', format: 'date' }, nextDate: { type: 'string', format: 'date' }, firstDate: { type: 'string', format: 'date' },
    lastAmount: { type: 'number' }, prevAmount: { type: 'number' }, monthly: { type: 'number' }, changePct: { type: ['number', 'null'] }, changeCzk: { type: 'number' },
    rise: { type: 'boolean' }, drop: { type: 'boolean' }, state: { type: 'string', enum: ['aktivni', 'skoncilo', 'neaktivni'] }, cycles: { type: 'integer', minimum: 0 },
    isNew: { type: 'boolean' }, ignored: { type: 'boolean' }, seen: ostr(64), notified: ostr(64), queued: ostr(64), riseTxnId: ostr(64), riseSeen: ostr(64), lastTxnId: str(64), accountId: str(64),
    history: { type: 'array', maxItems: 12, items: { type: 'object', properties: { date: { type: 'string', format: 'date' }, amount: { type: 'number' } }, required: ['date', 'amount'] } },
    settlements: { type: 'array', maxItems: 6, items: { type: 'object', properties: { date: { type: 'string', format: 'date' }, amount: { type: 'number' } }, required: ['date', 'amount'] } },
    compare: { type: ['object', 'null'], properties: { currency: ccy, last: { type: 'number' }, prev: { type: 'number' } }, required: ['currency', 'last', 'prev'] },
  },
  required: ['key', 'period', 'lastDate', 'lastAmount', 'state'],
};

export const MONTH_SUMMARY = {
  type: 'object',
  properties: {
    month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' }, income: { type: 'number' }, expenses: { type: 'number' }, left: { type: 'number' },
    count: { type: 'integer', minimum: 0 }, complete: { type: 'boolean' }, computedAt: { type: 'string', format: 'datetime' },
  },
  required: ['month', 'income', 'expenses', 'left', 'count', 'complete'],
};

/* ---------- vstupy tras ---------- */

const NEW_ACCOUNT = { type: ['object', 'null'], properties: { name: str(80, { minLength: 1 }), currency: ccy, own: { type: 'boolean' }, number: ostr(40) }, required: ['name'] };

export const ASSIGN = {
  type: 'object',
  properties: {
    statements: {
      type: 'array', maxItems: 100,
      items: { type: 'object', properties: { index: { type: 'integer', minimum: 0, maximum: 99 }, include: { type: 'boolean' }, accountId: oid, account: NEW_ACCOUNT, from: day, to: day }, required: ['index'] },
    },
    possibleDup: { type: 'string', enum: ['skip', 'add'] },
  },
};

export const MAPPING = {
  type: 'object',
  properties: {
    columns: PROFILE.properties.columns, dateOrder: PROFILE.properties.dateOrder, decimal: PROFILE.properties.decimal, expense: PROFILE.properties.expense,
    outValue: ostr(60), currency: ccy, save: { type: 'boolean' }, name: ostr(80),
  },
  required: ['columns', 'dateOrder', 'decimal', 'expense', 'currency'],
};

// Opravy z kontroly vedle originálu: zůstatky a pohyby ve stejném pořadí jako v návrhu (vynechaný údaj = null).
export const PROPOSAL_SAVE = {
  type: 'object',
  properties: {
    accountId: oid, account: NEW_ACCOUNT, from: day, to: day, opening: money, closing: money,
    txns: {
      type: 'array', maxItems: 3000,
      // skip:true = řádek návrhu s partial:true není pohyb; ostatní řádky musí mít datum i částku (kontroluje proposalStatement)
      items: { type: 'object', properties: { booked: day, amount: money, counterName: ostr(300), vs: ostr(20), skip: { type: 'boolean' } } },
    },
  },
};

export const TXN_EDIT = {
  type: 'object',
  properties: { rev: { type: 'integer', minimum: 1 }, category: CATEGORY_ID, note: ostr(1000), excluded: { type: 'boolean' }, applyToSimilar: { type: 'boolean' } },
};

export const ACCOUNT_EDIT = {
  type: 'object',
  properties: { rev: { type: 'integer', minimum: 1 }, name: str(80, { minLength: 1 }), number: ostr(40), currency: ccy, own: { type: 'boolean' }, note: ostr(500), bank: ostr(40) },
};

export const EMPTY = { type: 'object', properties: {} };
export const PAIR = { type: 'object', properties: { out: id, in: id, accept: { type: 'boolean' } }, required: ['out', 'in', 'accept'] };
export const RECURRING_EDIT = { type: 'object', properties: { ignored: { type: 'boolean' }, seen: { type: 'boolean' } } };
export const BUDGET_SET = { type: 'object', properties: { category: CATEGORY_ID, amount: { type: ['number', 'null'], minimum: 1, maximum: 1e9 } }, required: ['category', 'amount'] };
export const RULE_NEW = { type: 'object', properties: { match: RULE.properties.match, value: str(200, { minLength: 1 }), category: CATEGORY_ID }, required: ['match', 'value', 'category'] };
