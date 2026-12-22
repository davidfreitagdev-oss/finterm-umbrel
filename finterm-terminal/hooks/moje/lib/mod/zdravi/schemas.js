// Schémata kolekcí a vstupů zdraví. Vše leží v části private trezoru.

const str = (max, extra = {}) => ({ type: ['string', 'null'], maxLength: max, ...extra });
const req = (max, extra = {}) => ({ type: 'string', minLength: 1, maxLength: max, ...extra });
const day = { type: ['string', 'null'], format: 'date' };
const num = (minimum, maximum) => ({ type: ['number', 'null'], minimum, maximum });
const int = (minimum, maximum) => ({ type: ['integer', 'null'], minimum, maximum });
const bool = { type: 'boolean' };
const obj = (properties, extra = {}) => ({ type: 'object', properties, ...extra });
const nobj = (properties, extra = {}) => ({ type: ['object', 'null'], properties, ...extra });
const arr = (items, maxItems) => ({ type: 'array', items, maxItems });
const PHONE = { pattern: '^[+0-9 ()./-]{0,40}$', patternMessage: 'Telefon smí mít jen číslice, mezery a znaky + ( ) / . -, například +420 123 456 789. Jméno nebo poznámku napište jinam' };

export const source = nobj({
  type: req(40),
  ref: str(200),
  keys: arr({ type: 'string', maxLength: 80 }, 5000),
});

// Výstup AI zapisuje modul ai; tvar si určuje on, proto je objekt otevřený. Rozhraní z něj čte jen známá pole.
const aiState = { type: ['object', 'null'], additionalProperties: true };

export const EVENT_TYPES = ['navsteva', 'vysetreni', 'hospitalizace', 'operace', 'nemoc', 'uraz', 'jine'];

const schedule = nobj({
  rano: num(0, 100), poledne: num(0, 100), vecer: num(0, 100), noc: num(0, 100),
  everyDays: int(1, 365), text: str(300),
});

export const profile = obj({
  name: str(120),
  birthDate: day,
  sex: { type: ['string', 'null'], enum: ['F', 'M', null] },
  heightCm: num(40, 260),
  bloodType: { type: ['string', 'null'], enum: ['0+', '0-', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', null] },
  bloodTypeSource: str(200),
  bloodTypeDate: day,
  insurer: str(80),
  gp: nobj({ name: str(200), phone: str(40, PHONE), address: str(300) }),
  dentist: nobj({ name: str(200), phone: str(40, PHONE), address: str(300) }),
  gyn: nobj({ name: str(200), phone: str(40, PHONE), address: str(300) }),
  contacts: arr(obj({ name: req(120), relation: str(60), phone: str(40, PHONE) }, { required: ['name'] }), 5),
  allergiesNone: bool,
  allergies: arr(obj({ name: req(120), reaction: str(200), severity: { type: ['string', 'null'], enum: ['mirna', 'stredni', 'tezka', null] } }, { required: ['name'] }), 30),
  diagnoses: arr(obj({ name: req(200), code: str(16), since: str(20), critical: { type: ['boolean', 'null'] } }, { required: ['name'] }), 30),
  implants: arr(obj({ name: req(200), note: str(300) }, { required: ['name'] }), 20),
  medsNone: bool,
  smoking: nobj({ state: { type: ['string', 'null'], enum: ['nikdy', 'byvaly', 'kurak', null] }, packYears: num(0, 300) }),
  menopauseYear: int(1900, 2100),
  pregnant: bool,
  donor: str(200),
  wishes: str(1000),
  emergencyNote: str(1000),
  reviewedAt: day,
  card: nobj({
    fields: obj(Object.fromEntries(['name', 'birthDate', 'insurer', 'allergies', 'diagnoses', 'meds', 'implants', 'bloodType', 'contacts', 'gp', 'note', 'donor', 'wishes', 'pregnant'].map(k => [k, bool]))),
    qr: bool,
  }),
});

export const event = obj({
  date: { type: 'string', format: 'date' },
  endDate: day,
  type: { type: 'string', enum: EVENT_TYPES },
  title: req(200),
  doctor: str(200),
  facility: str(200),
  specialty: str(120),
  diagnoses: arr(obj({ code: str(16), name: str(300) }), 40),
  text: str(20000),
  meds: arr(obj({ name: str(200), dose: str(120), schedule: str(200) }), 40),
  followUp: nobj({ date: day, text: str(500) }),
  procedures: arr(obj({ code: str(16), name: str(300), count: num(-100000, 100000), amount: num(-1e9, 1e9) }), 300),
  amount: num(-1e9, 1e9),
  docIds: arr({ type: 'string', format: 'id' }, 30),
  source,
}, { required: ['date', 'type', 'title'] });

export const med = obj({
  name: req(200),
  substance: str(200),
  form: str(60),
  dose: str(120),
  schedule,
  since: day,
  until: day,
  reason: str(300),
  prescribedBy: str(200),
  stock: nobj({ count: num(0, 100000), at: day }),
  history: arr(obj({ date: day, dose: str(120), schedule, note: str(200) }), 100),
  note: str(2000),
  source,
}, { required: ['name'] });

export const cabinet = obj({
  name: req(200),
  count: num(0, 100000),
  unit: str(30),
  expires: day,
  place: str(120),
  note: str(1000),
}, { required: ['name'] });

export const lab = obj({
  date: { type: 'string', format: 'date' },
  code: str(20),
  name: req(200),
  value: num(-1e9, 1e9),
  valueText: str(200),
  unit: str(40),
  lo: num(-1e9, 1e9),
  hi: num(-1e9, 1e9),
  refText: str(120),
  flag: str(20),
  lab: str(200),
  docId: { type: ['string', 'null'], format: 'id' },
  eventId: { type: ['string', 'null'], format: 'id' },
  note: str(1000),
  source,
}, { required: ['date', 'name'] });

export const vaccination = obj({
  date: { type: 'string', format: 'date' },
  code: str(20),
  disease: req(120),
  product: req(120),
  batch: str(60),
  doseNo: int(1, 20),
  booster: bool,
  place: str(200),
  by: str(200),
  note: str(1000),
  source,
}, { required: ['date', 'disease', 'product'] });

export const prevention = obj({
  code: req(20, { pattern: '^[A-Z0-9_]+$' }),
  lastDone: day,
  never: bool,
  confirmed: bool,
  disabled: bool,
  nextDate: day,
  result: num(0, 100000),
  note: str(1000),
}, { required: ['code'] });

/** Vstup PUT /api/zdravi/prevence/:kod (kód je v adrese). */
export const preventionInput = obj({
  lastDone: day, never: bool, confirmed: bool, disabled: bool, nextDate: day, result: num(0, 100000), note: str(1000),
});

export const diary = obj({
  date: { type: 'string', format: 'date' },
  at: { type: ['string', 'null'], format: 'datetime' },
  mood: int(1, 5),
  energy: int(1, 5),
  pain: int(0, 10),
  symptoms: arr(obj({ name: req(80), severity: { type: 'integer', minimum: 1, maximum: 3 } }, { required: ['name', 'severity'] }), 20),
  tags: arr(req(40), 20),
  note: str(4000),
  // původ zápisu z jiného modulu ({type:'poznamka', ref}); zapisuje jen zdravi.addDiary
  source,
}, { required: ['date'] });

export const visitPrep = obj({
  date: day,
  doctor: str(200),
  specialty: str(120),
  reason: req(2000),
  include: nobj({ meds: bool, allergies: bool, diagnoses: bool, labs: bool, diary: bool, timeline: bool }),
  questions: arr(req(500), 30),
  timeline: arr(obj({ date: str(20), text: req(500) }, { required: ['text'] }), 20),
  note: str(4000),
  done: bool,
  ai: aiState,
}, { required: ['reason'] });

const importGroup = obj({
  id: req(40),
  kind: { type: 'string', enum: ['udalost', 'ockovani', 'nalez'] },
  type: { type: ['string', 'null'], enum: [...EVENT_TYPES, null] },
  date: { type: 'string', format: 'date' },
  title: str(300),
  provider: str(300),
  icp: str(20),
  specialty: str(300),
  // state: novy = nové řádky, znamy = už zapsané, storno = oprava dříve zapsaného výkonu; parts = řádky souboru s klíči
  procedures: arr(obj({
    code: str(16), name: str(300), count: num(-100000, 100000), amount: num(-1e9, 1e9),
    state: { type: 'string', enum: ['novy', 'znamy', 'storno'] },
    parts: arr(obj({ key: req(80), count: num(-100000, 100000), amount: num(-1e9, 1e9) }, { required: ['key'] }), 500),
  }), 300),
  amount: num(-1e9, 1e9),
  keys: arr({ type: 'string', maxLength: 80 }, 2000),
  known: { type: 'integer', minimum: 0 },
  already: bool,
  correction: bool,
  trashed: bool,
  prevention: arr({ type: 'string', maxLength: 20 }, 30),
  product: str(300), disease: str(300), batch: str(60), doseNo: int(1, 50),
  name: str(300), value: num(-1e12, 1e12), valueText: str(200), unit: str(40), lo: num(-1e12, 1e12), hi: num(-1e12, 1e12), refText: str(120), flag: str(20),
});

export const careImport = obj({
  at: { type: 'string', format: 'datetime' },
  insurer: str(80),
  fileName: str(200),
  blobId: { type: ['string', 'null'], format: 'id' },
  format: { type: 'string', enum: ['csv', 'fhir'] },
  columns: arr(str(300), 60),
  mapping: { type: ['object', 'null'], additionalProperties: { type: 'integer', minimum: -1, maximum: 60 } },
  rows: { type: 'integer', minimum: 0 },
  skipped: obj({ bezData: { type: 'integer' }, zvlastni: { type: 'integer' }, opravy: { type: 'integer' }, duplicity: { type: 'integer' } }),
  groups: arr(importGroup, 5000),
  state: { type: 'string', enum: ['navrh', 'potvrzeno', 'zahozeno'] },
  confirmedAt: { type: ['string', 'null'], format: 'datetime' },
  created: nobj({ events: { type: 'integer' }, vaccinations: { type: 'integer' }, labs: { type: 'integer' }, cancelled: { type: 'integer' } }),
}, { required: ['at', 'format', 'state'] });

const mappingInput = nobj(Object.fromEntries(['headerRow', 'date', 'icp', 'provider', 'specialty', 'code', 'name', 'count', 'amount', 'kind'].map(k => [k, int(-1, 59)])));

export const importInput = obj({
  blobId: { type: 'string', format: 'id' },
  insurer: str(80),
  fileName: str(200),
  mapping: mappingInput,
}, { required: ['blobId'] });

export const confirmInput = obj({ groups: arr(req(40), 5000) }, { required: ['groups'] });
export const stockInput = obj({ add: num(0, 100000), count: num(0, 100000) });
export const takeMedInput = obj({ name: req(200) }, { required: ['name'] });
export const takeQuestionsInput = obj({ questions: arr(req(500), 30), timeline: arr(obj({ date: str(20), text: req(500) }, { required: ['text'] }), 20) });

export const settings = obj({ terminy: bool });
