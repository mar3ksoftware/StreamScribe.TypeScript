// Cross-language integration adapter (TypeScript port).
//
// Driven by tools/cross-language/run.py in the StreamScribe (.NET) repo.
//   node tools/cross-language/adapter.mjs encode <corpus.json> <out.json>
//   node tools/cross-language/adapter.mjs verify <corpus.json> <exchangeDir> <out.json>
//
// encode: for every corpus case, encode the row and report the hex bytes,
//         plus decodeOk (decode corpus hex -> re-encode == corpus hex) and
//         shortOk (decode shortHex -> re-encode starts with shortHex;
//         null when the case has no short form).
// verify: for every <exchangeDir>/<sourcePort>/<case>.bin, decode with this
//         port and re-encode; ok = re-encoded bytes == the file bytes.
//         This is the port-vs-port leg: bytes written by other ports must
//         decode and re-encode identically here.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

async function loadLib() {
  // Embedders that bundle the library themselves may inject it.
  if (globalThis.__scribeLib) return globalThis.__scribeLib;
  const candidates = ['../../dist/src/index.js', '../../src/index.ts'];
  for (const rel of candidates) {
    try {
      return await import(new URL(rel, import.meta.url));
    } catch {
      // try the next location (built dist first, then TS source under bun)
    }
  }
  throw new Error(
    'cannot load the streamscribe library: neither ../../dist/src/index.js nor ../../src/index.ts imported. ' +
      'Build first (bun run build / npm run build) or run under bun.',
  );
}

const lib = await loadLib();
const { crc32Converter, defineModel, deserialize, deserializeUnion, serialize, serializeUnion } = lib;

// ---------------------------------------------------------------------------
// Corpus interpretation (mirrors test/conformance.test.ts)
// ---------------------------------------------------------------------------

const corpus = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const modelsSpec = corpus.models;
const unionsSpec = corpus.unions;

const builtModels = new Map();
const builtUnions = new Map();

function buildUnion(name) {
  const existing = builtUnions.get(name);
  if (existing) return existing;
  const def = unionsSpec[name];
  const cases = {};
  for (const [tag, modelName] of Object.entries(def.cases)) {
    cases[Number(tag)] = buildModel(modelName);
  }
  const union = { name: def.name, cases };
  builtUnions.set(name, union);
  return union;
}

function resolveField(field) {
  const out = { ...field };
  if (field.element) out.element = resolveField(field.element);
  if (typeof field.model === 'string') out.model = buildModel(field.model);
  if (typeof field.union === 'string') out.union = buildUnion(field.union);
  if (field.converter === 'crc32') out.converter = crc32Converter;
  return out;
}

function buildModel(name) {
  const existing = builtModels.get(name);
  if (existing) return existing;
  const def = modelsSpec[name];
  const model = defineModel({ name: def.name, fields: def.fields.map(resolveField) });
  builtModels.set(name, model);
  return model;
}

for (const name of Object.keys(modelsSpec)) buildModel(name);
for (const name of Object.keys(unionsSpec)) buildUnion(name);

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function convert(value) {
  if (Array.isArray(value)) return value.map(convert);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0].startsWith('$')) {
      const tag = keys[0];
      const val = value[tag];
      switch (tag) {
        case '$i64': return BigInt(val);
        case '$bytes': return hexToBytes(val);
        case '$guid': return val;
        case '$decimal': return val;
        case '$datetime': return new Date(val);
        case '$dto': return { ticks: BigInt(val.ticks), offsetMinutes: val.offsetMinutes };
        case '$float':
          return val === 'NaN' ? NaN
            : val === 'Infinity' ? Infinity
            : val === '-Infinity' ? -Infinity
            : val === '-0' ? -0
            : Number(val);
        case '$union': return { tag: val.tag, value: convert(val.value) };
        default: throw new Error(`unknown corpus tag ${tag}`);
      }
    }
    const out = {};
    for (const k of keys) out[k] = convert(value[k]);
    return out;
  }
  return value;
}

const cases = corpus.cases;

function encodeCase(c, row) {
  return c.union
    ? serializeUnion(builtUnions.get(c.union), row)
    : serialize(builtModels.get(c.model), row);
}

function decodeCase(c, bytes) {
  return c.union
    ? deserializeUnion(builtUnions.get(c.union), bytes)
    : deserialize(builtModels.get(c.model), bytes);
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

function modeEncode(outPath) {
  const results = [];
  for (const c of cases) {
    const entry = { name: c.name, hex: null, decodeOk: false, shortOk: null, error: null };
    try {
      entry.hex = bytesToHex(encodeCase(c, convert(c.row)));
    } catch (e) {
      entry.error = `encode: ${e && e.message ? e.message : String(e)}`;
      results.push(entry);
      continue;
    }
    try {
      const decoded = decodeCase(c, hexToBytes(c.hex));
      entry.decodeOk = bytesToHex(encodeCase(c, decoded)) === c.hex;
    } catch {
      entry.decodeOk = false;
    }
    if (c.shortHex !== undefined) {
      try {
        const shortDecoded = decodeCase(c, hexToBytes(c.shortHex));
        // Short forms cannot re-encode to the full bytes (trailing
        // optionals decode to defaults), so the canonical check is:
        // re-encoded bytes start with the short bytes.
        entry.shortOk = bytesToHex(encodeCase(c, shortDecoded)).startsWith(c.shortHex);
      } catch {
        entry.shortOk = false;
      }
    }
    results.push(entry);
  }
  writeFileSync(outPath, JSON.stringify({ port: 'typescript', cases: results }, null, 1) + '\n');
}

function modeVerify(exchangeDir, outPath) {
  const results = [];
  const sources = readdirSync(exchangeDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const byName = new Map(cases.map((c) => [c.name, c]));
  for (const source of sources) {
    const dir = `${exchangeDir}/${source}`;
    const files = readdirSync(dir).filter((f) => f.endsWith('.bin')).sort();
    for (const file of files) {
      const caseName = file.slice(0, -'.bin'.length);
      const c = byName.get(caseName);
      const entry = { case: caseName, source, ok: false, rehex: null, error: null };
      if (!c) {
        entry.error = 'unknown case for this corpus';
        results.push(entry);
        continue;
      }
      try {
        const bytes = new Uint8Array(readFileSync(`${dir}/${file}`));
        const decoded = decodeCase(c, bytes);
        entry.rehex = bytesToHex(encodeCase(c, decoded));
        entry.ok = entry.rehex === bytesToHex(bytes);
      } catch (e) {
        entry.error = e && e.message ? e.message : String(e);
      }
      results.push(entry);
    }
  }
  results.sort((a, b) => `${a.source}/${a.case}`.localeCompare(`${b.source}/${b.case}`));
  writeFileSync(outPath, JSON.stringify({ port: 'typescript', results }, null, 1) + '\n');
}

const mode = process.argv[2];
if (mode === 'encode') {
  modeEncode(process.argv[4]);
} else if (mode === 'verify') {
  modeVerify(process.argv[4], process.argv[5]);
} else {
  console.error('usage: adapter.mjs encode <corpus.json> <out.json> | verify <corpus.json> <exchangeDir> <out.json>');
  process.exit(2);
}
