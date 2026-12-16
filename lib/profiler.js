'use strict';

/*
 * DataBrain column profiler.
 *
 * Takes rows (plain objects, e.g. from connector_data JSON) and, for every column, proposes:
 *   - a structural type (integer, decimal, boolean, date, datetime, text, json, null)
 *   - a measurement level (nominal, ordinal, interval, ratio) and discrete/continuous kind
 *   - whether the column holds PII (email, phone, card number, national ID, ...)
 *   - which analyses and tests suit it (suggestions only, nothing is run)
 *
 * Rules this module follows:
 *   1. It never throws. Bad input produces warnings or errors in the result, not crashes.
 *   2. It never changes data. It only describes it.
 *   3. Identifiers (leading zeros, long digit strings, *_id columns) are never treated as numbers.
 *   4. Anything that is a guess is marked needsConfirmation so a person can confirm or override it.
 *   5. Raw PII values never appear in the output.
 *
 * No dependencies. CommonJS, to match the rest of the DataBrain server.
 */

const DEFAULTS = {
  sampleSize: 5000,   // max rows examined; larger inputs are sampled evenly
  flattenDepth: 2,    // nested objects become "a.b" columns down to this depth
  maxColumns: 200,    // protects against rows with huge numbers of keys
  maxDistinct: 1000,  // distinct values tracked per column
  piiSample: 200,     // string values checked per column for PII
  dominantShare: 0.95 // share needed for a mixed column to keep its dominant type
};

const ORDINAL_SCALES = [
  ['very low', 'low', 'medium', 'high', 'very high'],
  ['low', 'medium', 'high'],
  ['poor', 'fair', 'good', 'very good', 'excellent'],
  ['poor', 'average', 'good', 'excellent'],
  ['strongly disagree', 'disagree', 'neutral', 'agree', 'strongly agree'],
  ['small', 'medium', 'large'],
  ['never', 'rarely', 'sometimes', 'often', 'always'],
  ['none', 'mild', 'moderate', 'severe']
];

const NAME_HINTS = {
  identifier: /(^|_)(id|uuid|guid|ref|reference|key|code|zip|zipcode|postcode|postal|phone|msisdn|mobile|account|acct|bvn|nin|sku|number|no|num)$/,
  rating: /(^|_)(rating|score|stars?|satisfaction|rank|nps|likert|grade)($|_)/,
  interval: /(^|_)(temp|temperature|celsius|fahrenheit|year|latitude|longitude|lat|lng|lon)($|_)/,
  ratio: /(^|_)(amount|price|cost|revenue|total|fee|balance|salary|income|profit|sales|spend|payment|charge|qty|quantity|count|units|age|weight|height|duration|latency|distance|mrr|arr)($|_)/
};

const PII_NAME_HINTS = [
  ['email', /(^|_)e_?mail($|_)/],
  ['phone', /(^|_)(phone|msisdn|mobile|tel|telephone)($|_)/],
  ['national_id', /(^|_)(bvn|nin|ssn|passport|national_id)($|_)/],
  ['card_number', /(^|_)(card_?(number|no|num)|pan|cc_?number)($|_)/],
  ['date_of_birth', /(^|_)(dob|birth_?date|date_of_birth)($|_)/],
  ['address', /(^|_)(address|street)($|_)/],
  ['credential', /(^|_)(password|passwd|secret|token|api_?key)($|_)/]
];

const LEVEL_ANALYSES = {
  nominal: { analyses: ['frequency', 'proportion', 'mode'], tests: ['chi-square', 'Fisher exact'] },
  ordinal: { analyses: ['median', 'percentile', 'rank correlation'], tests: ['Mann-Whitney U', 'Kruskal-Wallis', 'Spearman rho'] },
  interval: { analyses: ['mean', 'standard deviation', 'correlation'], tests: ['t-test', 'ANOVA', 'Pearson r', 'regression'] },
  ratio: { analyses: ['all arithmetic', 'geometric mean', 'coefficient of variation'], tests: ['t-test', 'ANOVA', 'regression', 'z-test'] }
};

const KIND_ANALYSES = {
  discrete: { analyses: ['count models', 'frequency distribution'], tests: ['Poisson regression', 'binomial test', 'chi-square'] },
  continuous: { analyses: ['probability density', 'summary statistics'], tests: ['t-test', 'ANOVA', 'KS test', 'regression'] }
};

/* ---------- small helpers ---------- */

function normalizeName(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function unique(arr) {
  return Array.from(new Set(arr));
}

// JSON.stringify throws on circular structures and BigInt; the profiler must never throw.
function safeStringify(v) {
  try {
    const out = JSON.stringify(v);
    return out === undefined ? String(v) : out;
  } catch (e) {
    return '[unserializable]';
  }
}

function safeString(v) {
  try {
    return String(v);
  } catch (e) {
    return '[unprintable]';
  }
}

function luhn(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

// Nigerian mobile numbers (local 0803..., international +234803... or 234803...)
// plus generic international numbers, which must start with "+" so plain IDs are not caught.
function isPhone(s) {
  const t = String(s).replace(/[\s\-().]/g, '');
  return /^0[789][01]\d{8}$/.test(t) ||
    /^\+?234[789][01]\d{8}$/.test(t) ||
    /^\+[1-9]\d{7,14}$/.test(t);
}

function isCard(s) {
  const t = String(s).replace(/[\s-]/g, '');
  return /^\d{13,19}$/.test(t) && luhn(t);
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseNumericString(s) {
  let str = s;
  let currency = null;
  const cm = /^([$₦€£])\s?(.*)$/.exec(str);
  if (cm) {
    currency = cm[1];
    str = cm[2];
  }
  let sep = false;
  if (/^[+-]?[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(str)) {
    sep = true;
    str = str.replace(/,/g, '');
  }
  if (/^[+-]?(0|[1-9]\d*)$/.test(str)) {
    if (str.replace(/^[+-]/, '').length > 15) return null;
    return { t: currency ? 'decimal' : 'integer', n: Number(str), currency, sep };
  }
  if (/^[+-]?((0|[1-9]\d*)\.\d+|\.\d+)$/.test(str) || /^[+-]?(0|[1-9]\d*)(\.\d+)?[eE][+-]?\d+$/.test(str)) {
    const n = Number(str);
    if (!Number.isFinite(n)) return null;
    return { t: 'decimal', n, currency, sep };
  }
  return null;
}

/* ---------- value classification ---------- */

function classifyValue(v) {
  if (v === null || v === undefined) return { t: 'null' };
  if (typeof v === 'boolean') return { t: 'boolean' };
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { t: 'text' };
    return { t: Number.isInteger(v) ? 'integer' : 'decimal', n: v };
  }
  if (typeof v === 'bigint') return { t: 'integer', n: Number(v) };
  if (v instanceof Date) return { t: Number.isNaN(v.getTime()) ? 'text' : 'datetime' };
  if (typeof v === 'object') return { t: 'json' };
  if (typeof v !== 'string') return { t: 'text' };

  const s = v.trim();
  if (s === '') return { t: 'null' };

  const lower = s.toLowerCase();
  if (lower === 'true' || lower === 'false' || lower === 'yes' || lower === 'no') return { t: 'boolean' };

  // Identifiers stored as digit strings: leading zeros (ZIP codes, local phone numbers) or 10+ digits
  // (phone numbers, account numbers, BVN/NIN). They must stay text.
  if (/^0\d+$/.test(s) || /^\d{10,}$/.test(s)) return { t: 'text', identifier: true };

  const num = parseNumericString(s);
  if (num) return num;

  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m && validDate(+m[1], +m[2], +m[3])) return { t: 'date' };

  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m && validDate(+m[1], +m[2], +m[3]) && +m[4] < 24 && +m[5] < 60 && (m[6] === undefined || +m[6] < 60)) {
    return { t: 'datetime', noTz: m[7] === undefined };
  }

  // 12/05/2026 could be 12 May or 5 December, so it is deliberately not converted.
  if (/^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(s)) return { t: 'text', ambiguousDate: true };

  return { t: 'text' };
}

function familyOf(t) {
  if (t === 'integer' || t === 'decimal') return 'numeric';
  if (t === 'date' || t === 'datetime') return 'temporal';
  return t; // boolean, json, text
}

/* ---------- PII ---------- */

function detectPii(nname, strings) {
  const sample = strings.slice(0, DEFAULTS.piiSample);
  if (sample.length > 0) {
    const share = (fn) => sample.filter(fn).length / sample.length;
    const e = share(isEmail);
    const c = share(isCard);
    const p = share(isPhone);
    if (e >= 0.7) return { type: 'email', basis: 'values', confidence: e >= 0.9 ? 'high' : 'medium' };
    if (c >= 0.9) return { type: 'card_number', basis: 'values', confidence: 'high' };
    if (p >= 0.7) return { type: 'phone', basis: 'values', confidence: p >= 0.9 ? 'high' : 'medium' };
  }
  for (const [type, re] of PII_NAME_HINTS) {
    if (re.test(nname)) return { type, basis: 'column name', confidence: 'medium' };
  }
  return null;
}

/* ---------- column profile ---------- */

function suggestFor(level, kind) {
  const out = { analyses: [], tests: [] };
  const parts = [];
  if (level && LEVEL_ANALYSES[level]) parts.push(LEVEL_ANALYSES[level]);
  if (kind && KIND_ANALYSES[kind]) parts.push(KIND_ANALYSES[kind]);
  parts.forEach((p) => {
    out.analyses = unique(out.analyses.concat(p.analyses));
    out.tests = unique(out.tests.concat(p.tests));
  });
  return out;
}

function profileColumn(name, values, extra) {
  const options = Object.assign({}, DEFAULTS, (extra && extra.options) || {});
  const absent = (extra && extra.absent) || 0;
  const nname = normalizeName(name);
  const warnings = [];

  const counts = { integer: 0, decimal: 0, boolean: 0, date: 0, datetime: 0, json: 0, text: 0 };
  let nullCount = absent;
  let idFlag = 0;
  let ambiguous = 0;
  let naive = 0;
  let separators = 0;
  const currencies = new Set();
  const distinct = new Set();
  let distinctCapped = false;
  const entries = [];
  const strings = [];
  const nums = [];

  for (const raw of values) {
    const c = classifyValue(raw);
    if (c.t === 'null') {
      nullCount++;
      continue;
    }
    counts[c.t]++;
    entries.push({ fam: familyOf(c.t), raw });
    if (c.identifier) idFlag++;
    if (c.ambiguousDate) ambiguous++;
    if (c.noTz) naive++;
    if (c.sep) separators++;
    if (c.currency) currencies.add(c.currency);
    if (typeof c.n === 'number') nums.push(c.n);
    if (typeof raw === 'string') strings.push(raw.trim());
    if (!distinctCapped) {
      distinct.add(typeof raw === 'object' ? safeStringify(raw) : safeString(raw).trim().toLowerCase());
      if (distinct.size > options.maxDistinct) distinctCapped = true;
    }
  }

  const total = values.length + absent;
  const nonNull = total - nullCount;
  const base = {
    name,
    nullCount,
    nullPercent: total === 0 ? 0 : Math.round((nullCount / total) * 1000) / 10,
    distinctCount: distinct.size,
    distinctCapped,
    outlierCount: 0,
    outlierExamples: [],
    identifier: false,
    stats: null,
    pii: null,
    sampleValues: [],
    warnings
  };

  if (nonNull === 0) {
    return Object.assign(base, {
      structuralType: 'null',
      measurementLevel: null,
      numericKind: null,
      levelConfidence: null,
      needsConfirmation: false,
      suggested: { analyses: [], tests: [] },
      warnings: ['column is empty']
    });
  }

  // 1. Structural type
  const fams = {
    numeric: counts.integer + counts.decimal,
    temporal: counts.date + counts.datetime,
    boolean: counts.boolean,
    json: counts.json,
    text: counts.text
  };
  let dominant = 'text';
  let best = -1;
  ['numeric', 'temporal', 'boolean', 'json', 'text'].forEach((f) => {
    if (fams[f] > best) {
      best = fams[f];
      dominant = f;
    }
  });
  const share = best / nonNull;

  let structural = 'text';
  if (dominant !== 'text' && share >= options.dominantShare) {
    if (dominant === 'numeric') structural = counts.decimal > 0 ? 'decimal' : 'integer';
    else if (dominant === 'temporal') structural = counts.datetime > 0 ? 'datetime' : 'date';
    else structural = dominant;
    const bad = entries.filter((e) => e.fam !== dominant);
    base.outlierCount = bad.length;
    base.outlierExamples = bad.slice(0, 3).map((e) => safeString(e.raw).slice(0, 40));
    if (bad.length > 0) warnings.push(bad.length + ' value(s) do not match the ' + structural + ' type and would be set aside, not converted');
  } else if (dominant !== 'text') {
    warnings.push('mixed types, so the column is kept as text rather than guessing');
  }

  // 2. Identifier?
  const idByName = NAME_HINTS.identifier.test(nname);
  const idByValue = idFlag / nonNull >= 0.2;
  const isIdentifier = idByName || idByValue;
  base.identifier = isIdentifier;
  if (idByValue) warnings.push('digit strings with leading zeros or 10+ digits are kept as text, not numbers');

  // 3. Numeric statistics (never for identifiers)
  const numericStructural = structural === 'integer' || structural === 'decimal';
  if (numericStructural && !isIdentifier && nums.length > 0) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const n of nums) {
      if (n < min) min = n;
      if (n > max) max = n;
      sum += n;
    }
    base.stats = { min, max, mean: sum / nums.length };
  }

  // 4. Measurement level
  let level = null;
  let kind = null;
  let conf = 'high';
  let confirm = false;
  const nums0 = base.stats ? base.stats.min >= 0 : false;

  if (isIdentifier) {
    level = 'nominal';
    conf = idByValue ? 'high' : 'medium';
    warnings.push('identifier: count or group by it, never sum or average it');
  } else if (structural === 'boolean') {
    level = 'nominal';
  } else if (numericStructural) {
    kind = structural === 'integer' ? 'discrete' : 'continuous';
    const smallScale = base.stats && structural === 'integer' && distinct.size <= 11 && base.stats.min >= 0 && base.stats.max <= 10;
    if (NAME_HINTS.rating.test(nname) && smallScale) {
      level = 'ordinal'; conf = 'low'; confirm = true;
      warnings.push('rating-style scale: treated as ordinal, confirm whether gaps are equal');
    } else if (NAME_HINTS.interval.test(nname)) {
      level = 'interval'; conf = 'medium';
      warnings.push('zero is arbitrary here (temperature, year, coordinates), so ratios are not meaningful');
    } else if (NAME_HINTS.ratio.test(nname)) {
      level = 'ratio'; conf = 'medium';
    } else if (nums0) {
      level = 'ratio'; conf = 'low'; confirm = true;
      warnings.push('confirm that zero means "none" for this column');
    } else {
      level = 'interval'; conf = 'low'; confirm = true;
      warnings.push('has negative values: confirm whether zero means "none"');
    }
    if (currencies.size > 0) warnings.push('currency symbol(s) ' + Array.from(currencies).join(' ') + ' removed when reading; store the currency separately');
    if (separators > 0) warnings.push('thousands separators found and ignored when reading');
  } else if (structural === 'date' || structural === 'datetime') {
    level = 'interval'; conf = 'medium';
    if (naive > 0) warnings.push('timestamps without a timezone: confirm the timezone before converting to UTC');
  } else if (structural === 'text') {
    const vals = Array.from(distinct);
    const scale = vals.length >= 2 && !distinctCapped
      ? ORDINAL_SCALES.find((sc) => vals.every((v) => sc.indexOf(v) !== -1))
      : null;
    if (scale) {
      level = 'ordinal'; conf = 'medium'; confirm = true;
      warnings.push('values fit the ordered scale: ' + scale.join(' < ') + ' (confirm the order)');
    } else if (!distinctCapped && nonNull >= 2 && distinct.size <= 50 && distinct.size <= nonNull / 2) {
      level = 'nominal'; conf = 'medium';
    } else {
      level = null; conf = null;
      warnings.push('high-cardinality or too few rows to classify (names, descriptions, free text)');
    }
    if (ambiguous > 0) warnings.push('contains dd/mm vs mm/dd dates: not converted, confirm the format');
  } else if (structural === 'json') {
    warnings.push('nested data: flatten it to analyse individual fields');
  }

  // 5. PII
  const pii = detectPii(nname, strings);
  if (pii) {
    base.pii = pii;
    warnings.push('possible ' + pii.type.replace('_', ' ') + ' (' + pii.basis + '): values hidden from samples');
  } else {
    base.sampleValues = Array.from(new Set(strings.concat(entries.filter((e) => typeof e.raw !== 'string' && typeof e.raw !== 'object').map((e) => safeString(e.raw)))))
      .slice(0, 3)
      .map((s) => s.slice(0, 40));
  }

  return Object.assign(base, {
    structuralType: structural,
    measurementLevel: level,
    numericKind: kind,
    levelConfidence: conf,
    needsConfirmation: confirm,
    suggested: suggestFor(level, kind)
  });
}

/* ---------- rows ---------- */

function flattenRow(obj, depth, prefix, out) {
  const result = out || new Map();
  const d = depth === undefined ? DEFAULTS.flattenDepth : depth;
  const pre = prefix || '';
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return result;
  for (const key of Object.keys(obj)) {
    const full = pre ? pre + '.' + key : key;
    const v = obj[key];
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && d > 0) {
      flattenRow(v, d - 1, full, result);
    } else {
      result.set(full, v);
    }
  }
  return result;
}

function profileRows(rows, options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const result = {
    rowCount: 0,
    sampledRows: 0,
    skippedRows: 0,
    columnCount: 0,
    columnsTruncated: false,
    columns: [],
    errors: []
  };
  try {
    if (!Array.isArray(rows)) {
      result.errors.push('rows must be an array');
      return result;
    }
    result.rowCount = rows.length;
    const step = Math.max(1, Math.ceil(rows.length / opts.sampleSize));
    const cols = new Map(); // name -> values

    for (let i = 0; i < rows.length; i += step) {
      const row = rows[i];
      if (row === null || typeof row !== 'object' || Array.isArray(row)) {
        result.skippedRows++;
        continue;
      }
      result.sampledRows++;
      const flat = flattenRow(row, opts.flattenDepth);
      flat.forEach((value, key) => {
        if (!cols.has(key)) {
          if (cols.size >= opts.maxColumns) {
            result.columnsTruncated = true;
            return;
          }
          cols.set(key, []);
        }
        cols.get(key).push(value);
      });
    }

    cols.forEach((values, name) => {
      try {
        const absent = result.sampledRows - values.length;
        result.columns.push(profileColumn(name, values, { absent, options: opts }));
      } catch (err) {
        result.errors.push('column ' + name + ': ' + (err && err.message ? err.message : 'could not be profiled'));
      }
    });
    result.columnCount = result.columns.length;
  } catch (err) {
    result.errors.push(err && err.message ? err.message : 'profiling failed');
  }
  return result;
}

module.exports = {
  profileRows,
  profileColumn,
  classifyValue,
  flattenRow,
  isPhone,
  isCard,
  isEmail,
  luhn,
  DEFAULTS
};