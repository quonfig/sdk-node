// Replay of the shared golden evaluation corpus (integration-test-data
// corpus/golden-v1, bead qfg-hcu43.3) through sdk-node's PUBLIC client.
//
// The rules are in integration-test-data corpus/golden-v1/README.md. In short:
// one public `Quonfig` client per distinct global context, built in datadir
// mode with telemetry at its default settings posting to a local sink; the
// `block` tier goes through `withContext`, the `local` tier is the per-call
// argument; every read is a public typed getter or `isEnabled`. This module
// computes sdk-node's canonical output stream and compares it with the
// corpus's expected outputs. It never evaluates a config itself.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";

import { Quonfig } from "../../src/quonfig";
import type { Contexts } from "../../src/types";

/**
 * integration-test-data is a sibling checkout of this repo, found the same
 * way test/integration/setup.ts finds it (CI checks it out next to sdk-node at
 * the pinned tag).
 */
export const ITD_DIR = path.resolve(__dirname, "../../../integration-test-data");
export const CORPUS_DIR = path.join(ITD_DIR, "corpus/golden-v1");

/** SHA-256 of the decompressed cases.jsonl, from the corpus README's coverage section. */
export const CORPUS_CASES_SHA256 =
  "4f094fd30b637a4ddec4ec86dc437ba771d025b1ec9adc7f504ffe97aa895e19";

/** Dummy key in the `<id>-<environment>-<secret>-SDK` shape the README names. */
const SDK_KEY = "123-production-golden-SDK";

type ReadSpec = { function: "get" | "enabled"; type?: string };

interface Header {
  corpus: string;
  cases: number;
  workspace: string;
  environment: string;
  env_vars: Record<string, string>;
  unset_env_vars: string[];
  reads: ReadSpec[];
}

interface CaseRead extends ReadSpec {
  expected?: unknown;
  expected_one_of?: unknown[];
}

interface CaseLine {
  id: string;
  key: string;
  contexts: { global?: Contexts; block?: Contexts; local?: Contexts };
  reads: CaseRead[];
}

/** One differing read against the corpus's expected output. */
export interface Difference {
  id: string;
  key: string;
  read: string;
  got: string;
  expected: string;
  shape: string;
}

export interface ReplayResult {
  /** Canonical output stream: one line per case, `id` then each read's output, tab-separated. */
  stream: string;
  sha256: string;
  cases: number;
  reads: number;
  differences: Difference[];
  telemetryPosts: number;
  casesSha256: string;
}

// ---- Canonical output (README, "Canonical output") --------------------------

/** ECMAScript Number#toString form, with ".0" when it has no "." or "e". */
export function canonicalDouble(f: number): string {
  if (!Number.isFinite(f)) throw new Error(`non-finite double ${f} has no canonical form`);
  if (Object.is(f, -0)) return "-0.0";
  const s = String(f);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

const MAX_EXACT_INT = 2 ** 53;

/** Canonical JSON: sorted keys, no whitespace, whole numbers within +/-2^53 as integers. */
export function canonicalJSON(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "string":
      return JSON.stringify(v);
    case "number":
      if (Number.isInteger(v) && Math.abs(v) <= MAX_EXACT_INT)
        return Object.is(v, -0) ? "0" : String(v);
      return canonicalDouble(v);
    case "object": {
      if (Array.isArray(v)) return `[${v.map(canonicalJSON).join(",")}]`;
      const obj = v as Record<string, unknown>;
      // Default sort compares UTF-16 code units, as the README requires.
      const keys = Object.keys(obj).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(obj[k])}`).join(",")}}`;
    }
  }
  // undefined, function, bigint, symbol: not a JSON value. Render it so the
  // stream shows it rather than crashing the replay.
  return JSON.stringify(`<non-json ${typeof v}>`);
}

function isWholeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v);
}

/** Render a found value as its getter type's canonical form. */
function renderValue(type: string, v: unknown): string {
  switch (type) {
    case "STRING":
      if (typeof v === "string") return JSON.stringify(v);
      break;
    case "INT":
    case "DURATION":
      if (isWholeNumber(v)) return String(v);
      break;
    case "BOOLEAN":
      if (typeof v === "boolean") return v ? "true" : "false";
      break;
    case "DOUBLE":
      if (typeof v === "number") return canonicalDouble(v);
      break;
    case "STRING_LIST":
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
        return `[${v.map((x) => JSON.stringify(x)).join(",")}]`;
      }
      break;
    case "JSON":
      return canonicalJSON(v);
  }
  // The getter returned a value that is not of its type. Keep it visible.
  return `{"unexpected_js_type":${JSON.stringify(Array.isArray(v) ? "array" : v === null ? "null" : typeof v)},"value":${canonicalJSON(v)}}`;
}

type Outcome =
  | { found: true; value: unknown }
  | { found: false; error: string; message?: string }
  | { enabled: boolean }
  | { threw: string };

function renderOutcome(read: ReadSpec, o: Outcome): string {
  if ("enabled" in o) return `{"value":${o.enabled ? "true" : "false"}}`;
  if ("threw" in o) return `{"threw":${JSON.stringify(o.threw)}}`;
  if (o.found) return `{"found":true,"value":${renderValue(read.type!, o.value)}}`;
  const msg = o.message === undefined ? "" : `,"message":${JSON.stringify(o.message)}`;
  return `{"found":false,"error":${JSON.stringify(o.error)}${msg}}`;
}

/** Render an expected output from the corpus through the same canonical form. */
function renderExpected(read: ReadSpec, e: any): string {
  if (read.function === "enabled") return renderOutcome(read, { enabled: e.value === true });
  if (e.found) return renderOutcome(read, { found: true, value: e.value });
  return renderOutcome(read, { found: false, error: e.error });
}

// ---- Error classes (README, "Typed reads") ----------------------------------

// sdk-node's typed getters, under the default `onNoDefault: "error"`, throw a
// plain Error. The class is read from the message, with the same patterns the
// node target of the generators maps each class to
// (integration-test-data generators/src/shared/error-mapping.ts, NODE_ERRORS,
// at the pinned tag).
const ERROR_CLASSES: Array<[string, RegExp]> = [
  ["missing_default", /^No value found for key "/],
  ["missing_env_var", /^Environment variable ".*" not set for config "/],
  [
    "unable_to_coerce_env_var",
    /^(environment variable ".*" cannot be converted to (int|double|duration) for config ".*"|\[quonfig\] Config ".*" has a malformed (int|double|duration) value)$/,
  ],
  [
    "unable_to_decrypt",
    /\bqf1 (malformed|unsupported_version|invalid_keyset_name|keyset_missing|keyset_invalid|key_not_held|invalid_ephemeral_key|decrypt_failed)\b|\bdecryptWith\b/,
  ],
  ["type_mismatch", /^Config ".*" has type .*, expected .*$/],
];

function classify(err: unknown): Outcome {
  const message = err instanceof Error ? err.message : String(err);
  for (const [cls, re] of ERROR_CLASSES) {
    if (re.test(message)) return { found: false, error: cls };
  }
  return { found: false, error: "unclassified", message };
}

// ---- Reads ------------------------------------------------------------------

type Reader = {
  getString(key: string, contexts?: Contexts): unknown;
  getInt(key: string, contexts?: Contexts): unknown;
  getBool(key: string, contexts?: Contexts): unknown;
  getNumber(key: string, contexts?: Contexts): unknown;
  getStringList(key: string, contexts?: Contexts): unknown;
  getDuration(key: string, contexts?: Contexts): unknown;
  getJSON(key: string, contexts?: Contexts): unknown;
  isEnabled(key: string, contexts?: Contexts): boolean;
};

/** The typed getter `tests/eval/get.yaml` uses for each type in sdk-node's generated tests. */
const GETTERS: Record<string, (r: Reader, key: string, local?: Contexts) => unknown> = {
  STRING: (r, k, l) => r.getString(k, l),
  INT: (r, k, l) => r.getInt(k, l),
  BOOLEAN: (r, k, l) => r.getBool(k, l),
  DOUBLE: (r, k, l) => r.getNumber(k, l),
  STRING_LIST: (r, k, l) => r.getStringList(k, l),
  DURATION: (r, k, l) => r.getDuration(k, l),
  JSON: (r, k, l) => r.getJSON(k, l),
};

function doRead(r: Reader, key: string, read: ReadSpec, local: Contexts | undefined): Outcome {
  if (read.function === "enabled") {
    try {
      return { enabled: r.isEnabled(key, local) };
    } catch (err) {
      return { threw: err instanceof Error ? err.message : String(err) };
    }
  }
  const getter = GETTERS[read.type!];
  if (!getter) throw new Error(`corpus read type ${read.type} has no sdk-node getter`);
  try {
    const value = getter(r, key, local);
    // Under onNoDefault "error" a getter with no value throws; undefined
    // without a throw is recorded as its own class so it shows up.
    if (value === undefined) return { found: false, error: "undefined_without_error" };
    return { found: true, value };
  } catch (err) {
    return classify(err);
  }
}

function readName(read: ReadSpec): string {
  return read.function === "enabled" ? "enabled" : `get ${read.type}`;
}

/** Shape of a difference: which read, and what kind of answer each side gave. */
function kindOf(rendered: string): string {
  const o = JSON.parse(rendered);
  if ("threw" in o) return "threw";
  if (!("found" in o)) return `value ${o.value}`;
  if (o.found) return "found";
  return `error ${o.error}`;
}

function shapeOf(read: ReadSpec, got: string, expected: string): string {
  const g = kindOf(got);
  const e = kindOf(expected);
  if (g === e) return `${readName(read)}: both ${g}, values differ`;
  return `${readName(read)}: expected ${e}, sdk-node ${g}`;
}

// ---- Telemetry sink ---------------------------------------------------------

async function startSink(): Promise<{
  url: string;
  posts: () => number;
  close: () => Promise<void>;
}> {
  let posts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "POST") posts++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    posts: () => posts,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- Process environment ----------------------------------------------------

/** Apply the header's environment for the replay; returns a function that restores it. */
function applyEnv(header: Header): () => void {
  const saved: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined): void => {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  // Clear every QUONFIG_* variable (dev context, domain, environment, keysets).
  for (const k of Object.keys(process.env)) if (k.startsWith("QUONFIG_")) set(k, undefined);
  for (const [k, v] of Object.entries(header.env_vars)) set(k, v);
  for (const k of header.unset_env_vars) set(k, undefined);
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

// ---- Replay -----------------------------------------------------------------

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export async function replayGoldenV1(corpusDir: string = CORPUS_DIR): Promise<ReplayResult> {
  const raw = gunzipSync(fs.readFileSync(path.join(corpusDir, "cases.jsonl.gz")));
  const casesSha256 = createHash("sha256").update(raw).digest("hex");
  const lines = raw
    .toString("utf8")
    .split("\n")
    .filter((l) => l.length > 0);
  const header = JSON.parse(lines[0]!) as Header;
  const restoreEnv = applyEnv(header);
  const sink = await startSink();
  const clients = new Map<string, Quonfig>();

  const clientFor = async (global: Contexts | undefined): Promise<Quonfig> => {
    const id = global === undefined ? "<absent>" : JSON.stringify(global);
    let client = clients.get(id);
    if (!client) {
      client = new Quonfig({
        sdkKey: SDK_KEY,
        datadir: path.join(corpusDir, header.workspace),
        environment: header.environment,
        telemetryUrl: sink.url,
        enableQuonfigUserContext: false,
        logger: silentLogger,
        ...(global === undefined ? {} : { globalContext: global }),
      });
      await client.init();
      clients.set(id, client);
    }
    return client;
  };

  const out: string[] = [];
  const differences: Difference[] = [];
  let reads = 0;
  let telemetryPosts = 0;
  try {
    for (let i = 1; i < lines.length; i++) {
      const c = JSON.parse(lines[i]!) as CaseLine;
      if (c.reads.length !== header.reads.length) {
        throw new Error(`${c.id}: ${c.reads.length} reads, header lists ${header.reads.length}`);
      }
      const client = await clientFor(c.contexts.global);
      const reader: Reader =
        c.contexts.block === undefined ? client : client.withContext(c.contexts.block);
      const parts = [c.id];
      for (let j = 0; j < c.reads.length; j++) {
        const read = c.reads[j]!;
        const spec = header.reads[j]!;
        if (read.function !== spec.function || read.type !== spec.type) {
          throw new Error(`${c.id}: read ${j} is ${readName(read)}, header says ${readName(spec)}`);
        }
        reads++;
        const got = renderOutcome(read, doRead(reader, c.key, read, c.contexts.local));
        if (read.expected_one_of !== undefined) {
          const allowed = read.expected_one_of.map((e) => renderExpected(read, e));
          if (allowed.includes(got)) {
            // Membership checked; the literal keeps the hash independent of the draw.
            parts.push("one_of");
            continue;
          }
          parts.push(got);
          differences.push({
            id: c.id,
            key: c.key,
            read: readName(read),
            got,
            expected: `one of [${allowed.join(", ")}]`,
            shape: `${readName(read)}: expected one_of, sdk-node ${kindOf(got)} outside the set`,
          });
          continue;
        }
        parts.push(got);
        const expected = renderExpected(read, read.expected);
        if (expected !== got) {
          differences.push({
            id: c.id,
            key: c.key,
            read: readName(read),
            got,
            expected,
            shape: shapeOf(read, got, expected),
          });
        }
      }
      out.push(parts.join("\t"));
    }
  } finally {
    // Closing flushes telemetry.
    for (const client of clients.values()) await client.close();
    telemetryPosts = sink.posts();
    await sink.close();
    restoreEnv();
  }

  const stream = out.join("\n") + "\n";
  if (out.length !== header.cases) {
    throw new Error(`corpus header says ${header.cases} cases, file has ${out.length}`);
  }
  return {
    stream,
    sha256: createHash("sha256").update(stream).digest("hex"),
    cases: out.length,
    reads,
    differences,
    telemetryPosts,
    casesSha256,
  };
}

/** Report of differences from the expected outputs, grouped by shape (largest group first). */
export function formatReport(result: ReplayResult): string {
  const groups = new Map<string, Difference[]>();
  for (const d of result.differences) {
    const g = groups.get(d.shape) ?? [];
    g.push(d);
    groups.set(d.shape, g);
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const lines = [
    `sdk-node vs golden-v1 expected outputs (sdk-go v2.2.1)`,
    `${result.differences.length} of ${result.reads} reads differ, in ${new Set(result.differences.map((d) => d.id)).size} of ${result.cases} cases`,
    "",
  ];
  for (const [shape, ds] of sorted) {
    lines.push(`## ${shape} (${ds.length})`);
    for (const d of ds) {
      lines.push(`${d.id}\t${d.key}\t${d.read}\tsdk-node=${d.got}\texpected=${d.expected}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
