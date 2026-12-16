'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  profileRows, profileColumn, classifyValue, flattenRow, isPhone, isCard, isEmail
} = require('../lib/profiler');

/* ---------- regressions for bugs verified in the shared code ---------- */

test('V1: identifier-like digit strings are never converted to numbers', () => {
  for (const s of ['00123', '08031234567', '2348031234567', '1234567890']) {
    const c = classifyValue(s);
    assert.equal(c.t, 'text', s + ' must stay text');
    assert.equal(c.identifier, true, s + ' must be flagged as an identifier');
  }
});

test('V1: nan, inf and underscore numbers are text, not numbers', () => {
  for (const s of ['nan', 'NaN', 'Inf', 'infinity', '-Infinity', '1_000']) {
    assert.equal(classifyValue(s).t, 'text', s);
  }
});

test('V1: negative integers stay integers', () => {
  const c = classifyValue('-5');
  assert.equal(c.t, 'integer');
  assert.equal(c.n, -5);
});

test('V2: Nigerian local and international phone numbers are detected', () => {
  assert.equal(isPhone('08031234567'), true);
  assert.equal(isPhone('0703 123 4567'), true);
  assert.equal(isPhone('+2348031234567'), true);
  assert.equal(isPhone('2348031234567'), true);
  assert.equal(isPhone('+14155552671'), true);
});

test('V2: plain IDs and short numbers are not phones', () => {
  assert.equal(isPhone('1234567890'), false);
  assert.equal(isPhone('0803123456'), false);
  assert.equal(isPhone('378282246310005'), false);
  assert.equal(isPhone('12345'), false);
});

test('V2: cards need a valid Luhn checksum', () => {
  assert.equal(isCard('4111111111111111'), true);
  assert.equal(isCard('4111 1111 1111 1111'), true);
  assert.equal(isCard('378282246310005'), true);
  assert.equal(isCard('4000000000000001'), false);
  assert.equal(isCard('1234567890'), false);
});

/* ---------- value classification ---------- */

test('numbers with separators, decimals, exponents and currency', () => {
  assert.deepEqual([classifyValue('1,000.50').t, classifyValue('1,000.50').n], ['decimal', 1000.5]);
  assert.equal(classifyValue('12.50').t, 'decimal');
  assert.equal(classifyValue('1e5').t, 'decimal');
  assert.equal(classifyValue('$12.50').currency, '$');
  const naira = classifyValue('₦5,000');
  assert.equal(naira.t, 'decimal');
  assert.equal(naira.n, 5000);
  assert.equal(naira.currency, '₦');
});

test('dates: valid ISO accepted, invalid and ambiguous formats are not guessed', () => {
  assert.equal(classifyValue('2026-12-09').t, 'date');
  assert.equal(classifyValue('2026-02-30').t, 'text');
  assert.equal(classifyValue('2026-12-09T10:00:00Z').noTz, false);
  assert.equal(classifyValue('2026-12-09 10:00').noTz, true);
  assert.equal(classifyValue('2026-12-09T25:00:00Z').t, 'text');
  const amb = classifyValue('12/05/2026');
  assert.equal(amb.t, 'text');
  assert.equal(amb.ambiguousDate, true);
});

test('booleans, nulls, native types', () => {
  assert.equal(classifyValue('true').t, 'boolean');
  assert.equal(classifyValue('No').t, 'boolean');
  assert.equal(classifyValue(true).t, 'boolean');
  assert.equal(classifyValue(null).t, 'null');
  assert.equal(classifyValue('   ').t, 'null');
  assert.equal(classifyValue(5).t, 'integer');
  assert.equal(classifyValue(5.5).t, 'decimal');
  assert.equal(classifyValue(NaN).t, 'text');
  assert.equal(classifyValue({ a: 1 }).t, 'json');
  assert.equal(classifyValue(new Date()).t, 'datetime');
  assert.equal(classifyValue(10n).t, 'integer');
});

/* ---------- column profiling ---------- */

test('leading-zero ZIP codes stay text, nominal, with no numeric stats', () => {
  const p = profileColumn('zip_code', ['00123', '00456', '00789']);
  assert.equal(p.structuralType, 'text');
  assert.equal(p.identifier, true);
  assert.equal(p.measurementLevel, 'nominal');
  assert.equal(p.stats, null);
});

test('numeric id columns are nominal and get no statistics', () => {
  const p = profileColumn('customer_id', [1, 2, 3, 4, 5]);
  assert.equal(p.structuralType, 'integer');
  assert.equal(p.identifier, true);
  assert.equal(p.measurementLevel, 'nominal');
  assert.equal(p.stats, null);
});

test('camelCase column names are understood', () => {
  const p = profileColumn('customerId', [10, 20, 30]);
  assert.equal(p.identifier, true);
});

test('amounts are continuous ratio data with stats', () => {
  const p = profileColumn('amount', [100, 250.5, 0, 75]);
  assert.equal(p.structuralType, 'decimal');
  assert.equal(p.measurementLevel, 'ratio');
  assert.equal(p.numericKind, 'continuous');
  assert.equal(p.needsConfirmation, false);
  assert.equal(p.stats.min, 0);
  assert.equal(p.stats.max, 250.5);
  assert.ok(p.suggested.analyses.includes('coefficient of variation'));
  assert.ok(p.suggested.tests.includes('KS test'));
});

test('counts are discrete ratio data', () => {
  const p = profileColumn('quantity', [1, 2, 3, 2]);
  assert.equal(p.structuralType, 'integer');
  assert.equal(p.numericKind, 'discrete');
  assert.equal(p.measurementLevel, 'ratio');
  assert.ok(p.suggested.tests.includes('Poisson regression'));
});

test('unknown non-negative numbers are proposed as ratio but need confirmation', () => {
  const p = profileColumn('foo', [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(p.measurementLevel, 'ratio');
  assert.equal(p.needsConfirmation, true);
  assert.equal(p.levelConfidence, 'low');
});

test('negative values with no hint are interval and need confirmation', () => {
  const p = profileColumn('foo', [-5, 3, 10]);
  assert.equal(p.measurementLevel, 'interval');
  assert.equal(p.needsConfirmation, true);
});

test('temperature is interval', () => {
  const p = profileColumn('temperature_c', [-3, 12.5, 30]);
  assert.equal(p.measurementLevel, 'interval');
  assert.equal(p.needsConfirmation, false);
});

test('rating columns are proposed as ordinal and need confirmation', () => {
  const p = profileColumn('satisfaction_score', [1, 2, 3, 4, 5, 5, 4, 3]);
  assert.equal(p.measurementLevel, 'ordinal');
  assert.equal(p.needsConfirmation, true);
  assert.ok(p.suggested.tests.includes('Spearman rho'));
});

test('ordered text scales are ordinal', () => {
  const p = profileColumn('priority', ['low', 'high', 'medium', 'low', 'high', 'medium']);
  assert.equal(p.measurementLevel, 'ordinal');
  assert.equal(p.needsConfirmation, true);
});

test('repeating categories are nominal', () => {
  const p = profileColumn('status', ['paid', 'failed', 'paid', 'paid', 'pending', 'paid', 'failed', 'paid']);
  assert.equal(p.structuralType, 'text');
  assert.equal(p.measurementLevel, 'nominal');
  assert.ok(p.suggested.tests.includes('chi-square'));
});

test('unique free text gets no measurement level', () => {
  const vals = ['alpha one', 'beta two', 'gamma three', 'delta four', 'epsilon five', 'zeta six'];
  const p = profileColumn('description', vals);
  assert.equal(p.measurementLevel, null);
});

test('a 50/50 mixed column becomes text instead of crashing', () => {
  const p = profileColumn('foo', ['abc', 5, 'def', 6]);
  assert.equal(p.structuralType, 'text');
  assert.ok(p.warnings.some((w) => w.includes('mixed')));
});

test('a mostly-numeric column keeps its type and reports the outliers', () => {
  const vals = [];
  for (let i = 0; i < 96; i++) vals.push(i);
  vals.push('n/a', 'unknown', 'x', 'y');
  const p = profileColumn('foo', vals);
  assert.equal(p.structuralType, 'integer');
  assert.equal(p.outlierCount, 4);
  assert.equal(p.outlierExamples.length, 3);
});

test('integers and decimals together widen to decimal', () => {
  const p = profileColumn('price', [10, 20.5, 30, 40]);
  assert.equal(p.structuralType, 'decimal');
  assert.equal(p.outlierCount, 0);
});

test('empty column', () => {
  const p = profileColumn('foo', [null, '', undefined, '  ']);
  assert.equal(p.structuralType, 'null');
  assert.equal(p.measurementLevel, null);
});

test('boolean strings', () => {
  const p = profileColumn('active', ['yes', 'no', 'yes', 'true']);
  assert.equal(p.structuralType, 'boolean');
  assert.equal(p.measurementLevel, 'nominal');
});

test('dates and timestamps without timezone are flagged', () => {
  const d = profileColumn('created_on', ['2026-01-01', '2026-01-02']);
  assert.equal(d.structuralType, 'date');
  assert.equal(d.measurementLevel, 'interval');
  const t = profileColumn('created_at', ['2026-01-01 10:00', '2026-01-02 11:30']);
  assert.equal(t.structuralType, 'datetime');
  assert.ok(t.warnings.some((w) => w.includes('timezone')));
});

test('money symbols and separators are noted', () => {
  const p = profileColumn('amount', ['₦5,000', '₦12,500.50', '₦300']);
  assert.equal(p.structuralType, 'decimal');
  assert.ok(p.warnings.some((w) => w.includes('currency')));
  assert.ok(p.warnings.some((w) => w.includes('separators')));
});


test('digit-string identifiers are caught by their values even with an unhelpful column name', () => {
  const zip = profileColumn('foo', ['00123', '00456', '00789']);
  assert.equal(zip.identifier, true);
  assert.equal(zip.measurementLevel, 'nominal');
  assert.equal(zip.stats, null);
  const long = profileColumn('bar', ['2348031234567', '2348031234568', '2348031234569']);
  assert.equal(long.identifier, true);
  assert.equal(long.structuralType, 'text');
  assert.equal(long.stats, null);
});

/* ---------- PII ---------- */

test('emails are detected and never echoed back', () => {
  const p = profileColumn('contact', ['ada@example.com', 'chidi@example.com', 'bola@example.com']);
  assert.equal(p.pii.type, 'email');
  assert.equal(p.pii.basis, 'values');
  assert.deepEqual(p.sampleValues, []);
});

test('local phone numbers are detected from values even without a name hint', () => {
  const p = profileColumn('contact', ['08031234567', '07031234567', '09012345678']);
  assert.equal(p.pii.type, 'phone');
  assert.equal(p.structuralType, 'text');
  assert.deepEqual(p.sampleValues, []);
});

test('10-digit reference numbers are not flagged as phones', () => {
  const p = profileColumn('reference', ['1234567890', '1234567891', '1234567892']);
  assert.equal(p.pii, null);
  assert.equal(p.measurementLevel, 'nominal');
});

test('card numbers need Luhn; random 16-digit IDs are not flagged', () => {
  const good = profileColumn('payment_ref', ['4111111111111111', '378282246310005', '4111111111111111']);
  assert.equal(good.pii.type, 'card_number');
  const bad = profileColumn('payment_ref', ['4000000000000001', '4000000000000003', '4000000000000004', '4000000000000005']);
  assert.equal(bad.pii, null);
});

test('PII is also recognised from the column name', () => {
  assert.equal(profileColumn('email_address', ['n/a', 'unknown']).pii.type, 'email');
  assert.equal(profileColumn('bvn', ['22212345678', '22212345679']).pii.type, 'national_id');
  assert.equal(profileColumn('password', ['x', 'y']).pii.type, 'credential');
});

test('the full profile never contains raw PII values', () => {
  const rows = [
    { name: 'a', email: 'ada@example.com', phone: '08031234567' },
    { name: 'b', email: 'chidi@example.com', phone: '07031234567' }
  ];
  const out = JSON.stringify(profileRows(rows));
  assert.equal(out.includes('ada@example.com'), false);
  assert.equal(out.includes('08031234567'), false);
});

/* ---------- rows, robustness ---------- */

test('nested objects become dotted columns', () => {
  const r = profileRows([{ a: { b: 1 } }, { a: { b: 2 } }]);
  assert.equal(r.columns.length, 1);
  assert.equal(r.columns[0].name, 'a.b');
});

test('flattenRow stops at the depth limit and keeps arrays as values', () => {
  const m = flattenRow({ a: { b: { c: { d: 1 } } }, list: [1, 2] }, 2);
  assert.ok(m.has('a.b.c'));
  assert.ok(m.has('list'));
  assert.equal(Array.isArray(m.get('list')), true);
});

test('keys missing from some rows count as null', () => {
  const r = profileRows([{ x: 1 }, { y: 2 }]);
  const x = r.columns.find((c) => c.name === 'x');
  assert.equal(x.nullCount, 1);
});

test('bad input never throws', () => {
  assert.doesNotThrow(() => profileRows(null));
  assert.doesNotThrow(() => profileRows('nope'));
  assert.doesNotThrow(() => profileRows(undefined));
  assert.deepEqual(profileRows([]).columns, []);
  assert.ok(profileRows(null).errors.length > 0);
});

test('non-object rows are skipped and counted', () => {
  const r = profileRows([null, 5, 'a', [1, 2], { x: 1 }]);
  assert.equal(r.skippedRows, 4);
  assert.equal(r.sampledRows, 1);
});

test('hostile keys do not pollute prototypes', () => {
  const row = JSON.parse('{"__proto__": 1, "constructor": 2, "x": 3}');
  const r = profileRows([row]);
  assert.ok(r.columns.some((c) => c.name === '__proto__'));
  assert.equal({}.polluted, undefined);
});

test('weird values do not crash the profiler', () => {
  const circular = {};
  circular.self = circular;
  const rows = [{ f: () => 1, s: Symbol('x'), big: 10n, c: circular, d: new Date('invalid'), o: { n: { m: { k: 1 } } } }];
  let r;
  assert.doesNotThrow(() => { r = profileRows(rows); });
  assert.equal(r.errors.length, 0);
  assert.ok(r.columns.length >= 5);
});

test('large inputs are sampled', () => {
  const rows = [];
  for (let i = 0; i < 20000; i++) rows.push({ v: i % 7 });
  const r = profileRows(rows, { sampleSize: 1000 });
  assert.equal(r.rowCount, 20000);
  assert.ok(r.sampledRows <= 1000);
});

test('very wide rows are capped', () => {
  const row = {};
  for (let i = 0; i < 300; i++) row['k' + i] = i;
  const r = profileRows([row]);
  assert.equal(r.columnCount, 200);
  assert.equal(r.columnsTruncated, true);
});

test('email regex sanity', () => {
  assert.equal(isEmail('a@b.co'), true);
  assert.equal(isEmail('not an email'), false);
});