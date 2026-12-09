#!/usr/bin/env node
// Benchmark runner for integration-test-data bench/ (bead qfg-hcu43.3).
//
// Follows integration-test-data bench/README.md: loads bench/workspace through
// the public datadir loader, times the public typed getter only, and writes one
// JSON line per scenario x case x telemetry x context_mode.
//
// Run it by hand; it is not a CI gate:
//
//   npm run bench                      # builds, then runs; JSON lines on stdout
//   npm run bench -- --out bench.jsonl # also write the lines to a file
//
// It runs the built package (dist/), the same entry point customers import.
// integration-test-data is found next to this repo, as the tests find it.
//
// Allocation: V8 has no exact per-operation allocation counter, so
// bytes_per_op is an ESTIMATE: the young-generation heap growth over a batch
// of operations with no garbage collection inside it (needs --expose-gc and a
// young generation big enough to hold the batch; `npm run bench` passes both).
// allocs_per_op is null.

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BENCH_DIR = path.resolve(REPO, "../integration-test-data/bench");
const SDK_KEY = "123-production-bench-SDK";

const WARMUP_MS = 1000;
const WARMUP_MIN_OPS = 10_000;
const RUNS = 5;
const RUN_MS = 1000;
const ALLOC_BATCH = 2000;
const ALLOC_SAMPLES = 7;

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

function log(msg) {
  process.stderr.write(`[bench] ${msg}\n`);
}

if (!fs.existsSync(path.join(BENCH_DIR, "scenarios.yaml"))) {
  log(`${BENCH_DIR}/scenarios.yaml not found: check out integration-test-data next to sdk-node.`);
  process.exit(1);
}
if (typeof globalThis.gc !== "function") {
  log("run with --expose-gc (npm run bench does)");
  process.exit(1);
}

const { Quonfig } = await import(path.join(REPO, "dist/index.js"));
const spec = yaml.load(fs.readFileSync(path.join(BENCH_DIR, "scenarios.yaml"), "utf8"));

// ---- Run metadata -----------------------------------------------------------

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
function sdkVersion() {
  try {
    const tags = execFileSync("git", ["-C", REPO, "tag", "--points-at", "HEAD"], {
      encoding: "utf8",
    });
    if (tags.split("\n").includes(`v${pkg.version}`)) return pkg.version;
    const sha = execFileSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const dirty = execFileSync("git", ["-C", REPO, "status", "--porcelain", "--", "src"], {
      encoding: "utf8",
    }).trim();
    return `${pkg.version}+${sha}${dirty ? "-dirty" : ""}`;
  } catch {
    return `${pkg.version}+unknown`;
  }
}
const META = {
  sdk: "sdk-node",
  sdk_version: sdkVersion(),
  runtime: `node ${process.versions.node}`,
  cpu: `${os.cpus()[0]?.model ?? "unknown"} ${os.arch()}`,
  date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  scenarios_version: spec.version,
};

// ---- Telemetry sink ---------------------------------------------------------

let sinkPosts = 0;
const sink = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.method === "POST") sinkPosts++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
});
await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
const sinkUrl = `http://127.0.0.1:${sink.address().port}`;

// ---- GC observation (for the allocation estimate) ---------------------------

const gcEntries = [];
const gcObserver = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) gcEntries.push(e);
});
gcObserver.observe({ entryTypes: ["gc"] });
const flushObserver = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---- Clients ----------------------------------------------------------------

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

async function buildClient(scenario, telemetry) {
  const options = {
    datadir: path.join(BENCH_DIR, spec.workspace),
    environment: spec.environment,
    enableQuonfigUserContext: false,
    logger: silentLogger,
  };
  if (scenario.global_context) options.globalContext = scenario.global_context;
  if (telemetry === "off") {
    // No SDK key (datadir mode needs none) and every collector off.
    options.collectEvaluationSummaries = false;
    options.contextUploadMode = "none";
  } else {
    options.sdkKey = SDK_KEY;
    options.telemetryUrl = sinkUrl;
  }
  const client = new Quonfig(options);
  await client.init();
  return client;
}

/**
 * A function that builds the case's context as a fresh object literal on every
 * call, the way request middleware builds it (README "per_call"). Generated
 * source, so V8 sees a literal, not a clone loop.
 */
function literalBuilder(context) {
  // JSON.stringify keeps each value's YAML type: 500 stays a number.
  // eslint-disable-next-line no-new-func
  return new Function(`return ${JSON.stringify(context)};`);
}

function makeOp(client, scenario, ctx, mode) {
  const key = scenario.key;
  const isMiss = ctx.expected.found === false;
  if (scenario.getter === "bool") {
    if (isMiss) return () => client.getBool(key, undefined, false);
    if (mode === "none") return () => client.getBool(key);
    if (mode === "reused") {
      const c = ctx.context;
      return () => client.getBool(key, c);
    }
    const build = literalBuilder(ctx.context);
    return () => client.getBool(key, build());
  }
  if (scenario.getter === "string") {
    if (mode === "none") return () => client.getString(key);
    if (mode === "reused") {
      const c = ctx.context;
      return () => client.getString(key, c);
    }
    const build = literalBuilder(ctx.context);
    return () => client.getString(key, build());
  }
  throw new Error(`unknown getter ${scenario.getter}`);
}

// ---- Correctness ------------------------------------------------------------

function check(scenario, c, op) {
  const reps = c.expected.one_of ? 200 : 1;
  for (let i = 0; i < reps; i++) {
    const got = op();
    const e = c.expected;
    const ok =
      e.found === false
        ? got === false // getBool with default false: "not found" returns the default
        : e.one_of
          ? e.one_of.includes(got)
          : got === e.value;
    if (!ok) {
      throw new Error(
        `${scenario.id}/${c.id}: got ${JSON.stringify(got)}, expected ${JSON.stringify(e)}`
      );
    }
  }
}

// ---- Measurement ------------------------------------------------------------

let blackhole = 0;
function consume(v) {
  if (v === true || (typeof v === "string" && v.length === 5)) blackhole++;
}

function timeRun(op, minMs) {
  let ops = 0;
  let batch = 1000;
  const start = process.hrtime.bigint();
  const deadline = start + BigInt(minMs) * 1_000_000n;
  let now = start;
  while (now < deadline) {
    for (let i = 0; i < batch; i++) consume(op());
    ops += batch;
    now = process.hrtime.bigint();
  }
  return { ns: Number(now - start), ops };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function bytesPerOp(op) {
  const samples = [];
  for (let attempt = 0; attempt < ALLOC_SAMPLES * 3 && samples.length < ALLOC_SAMPLES; attempt++) {
    globalThis.gc();
    await flushObserver();
    const gcBefore = gcEntries.length;
    const t0 = performance.now();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < ALLOC_BATCH; i++) consume(op());
    const after = process.memoryUsage().heapUsed;
    const t1 = performance.now();
    await flushObserver();
    const gcInWindow = gcEntries
      .slice(gcBefore)
      .some((e) => e.startTime < t1 && e.startTime + e.duration > t0);
    if (!gcInWindow && after > before) samples.push((after - before) / ALLOC_BATCH);
  }
  return samples.length ? Math.round(median(samples)) : null;
}

async function measure(op) {
  // Warmup: at least 1 s and at least 10,000 operations.
  let warmOps = 0;
  const warmStart = performance.now();
  while (performance.now() - warmStart < WARMUP_MS || warmOps < WARMUP_MIN_OPS) {
    for (let i = 0; i < 1000; i++) consume(op());
    warmOps += 1000;
  }
  const perOp = [];
  for (let r = 0; r < RUNS; r++) {
    const { ns, ops } = timeRun(op, RUN_MS);
    perOp.push(ns / ops);
    // Let the telemetry reporter's timers run between measured runs.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { ns_per_op: Math.round(median(perOp) * 10) / 10, bytes: await bytesPerOp(op) };
}

// ---- Main -------------------------------------------------------------------

const lines = [];
for (const scenario of spec.scenarios) {
  for (const telemetry of ["off", "default"]) {
    const client = await buildClient(scenario, telemetry);
    for (const c of scenario.cases) {
      const modes = c.context === null ? ["none"] : ["per_call", "reused"];
      for (const mode of modes) {
        const op = makeOp(client, scenario, c, mode);
        check(scenario, c, op);
        if (telemetry === "default") {
          // The sink must have received telemetry, or the line is mislabeled.
          const before = sinkPosts;
          await client.flush();
          if (sinkPosts === before) {
            if (c.expected.found !== false) {
              throw new Error(
                `${scenario.id}/${c.id}: telemetry "default" sent no POST to the sink`
              );
            }
            // sdk-node records no telemetry for a key that does not exist, so a
            // miss-only client has nothing to send; its reporter still runs.
            log(
              `${scenario.id}/${c.id}: no telemetry POST (sdk-node records none for a missing key)`
            );
          }
        }
        const m = await measure(op);
        const line = {
          scenario: scenario.id,
          case: c.id,
          telemetry,
          context_mode: mode,
          ns_per_op: m.ns_per_op,
          allocs_per_op: null,
          bytes_per_op: m.bytes,
          alloc_method: m.bytes === null ? "n/a" : "estimate",
          ...META,
        };
        const json = JSON.stringify(line);
        lines.push(json);
        process.stdout.write(json + "\n");
      }
    }
    await client.close();
  }
}

gcObserver.disconnect();
sink.closeAllConnections();
await new Promise((resolve) => sink.close(resolve));
if (outPath) fs.writeFileSync(outPath, lines.join("\n") + "\n");
log(`${lines.length} lines; telemetry sink received ${sinkPosts} POSTs (blackhole ${blackhole})`);
