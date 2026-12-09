/**
 * Golden corpus replay (qfg-hcu43.3): integration-test-data corpus/golden-v1,
 * 20,000 cases x 8 reads, through the public client with telemetry at its
 * default settings (see test/golden/goldenV1.ts).
 *
 * The test pins the SHA-256 of sdk-node's OWN canonical output stream,
 * produced on unmodified code (sdk-node 2.3.0, main cbe3cf9). A change that
 * alters any output of any read fails here. This is the safety net for
 * evaluation-path performance work: such work must not change it.
 *
 * Differences from the corpus's expected outputs (sdk-go v2.2.1's answers)
 * are written to a report and never fail this test. They are triaged on bead
 * qfg-gqdob, not here.
 *
 * Environment variables:
 *   GOLDEN_V1_DUMP=<file>    write the full canonical output stream (for diffing)
 *   GOLDEN_V1_REPORT=<file>  where to write the difference report
 *                            (default: <os tmpdir>/sdk-node-golden-v1-report.txt)
 *
 * After an intended output change, run with GOLDEN_V1_DUMP, review the diff
 * against the old dump, and update test/golden/golden-v1.sha256.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { CORPUS_CASES_SHA256, CORPUS_DIR, formatReport, replayGoldenV1 } from "./golden/goldenV1";

const PIN_FILE = path.join(__dirname, "golden/golden-v1.sha256");

describe("golden corpus v1 replay", () => {
  it("sdk-node's outputs match the pinned hash", { timeout: 300_000 }, async () => {
    // Fail, never skip, when the corpus is missing: CI checks out
    // integration-test-data next to sdk-node at the pinned tag.
    if (!fs.existsSync(path.join(CORPUS_DIR, "cases.jsonl.gz"))) {
      throw new Error(
        `[golden corpus] ${CORPUS_DIR} not found. Check out integration-test-data ` +
          `(v2026.12.09 or later) next to sdk-node.`
      );
    }

    // Read the dump/report paths before the replay clears the environment.
    const dumpPath = process.env.GOLDEN_V1_DUMP;
    const reportPath =
      process.env.GOLDEN_V1_REPORT ?? path.join(os.tmpdir(), "sdk-node-golden-v1-report.txt");

    const result = await replayGoldenV1();

    if (dumpPath) fs.writeFileSync(dumpPath, result.stream);
    fs.writeFileSync(reportPath, formatReport(result));
    console.log(
      `[golden corpus] ${result.cases} cases, ${result.reads} reads; ` +
        `${result.differences.length} reads differ from the expected outputs (report: ${reportPath}); ` +
        `telemetry sink received ${result.telemetryPosts} POSTs; sha256 ${result.sha256}`
    );

    // The data this pin was made on.
    expect(result.casesSha256).toBe(CORPUS_CASES_SHA256);
    expect(result.cases).toBe(20_000);
    expect(result.reads).toBe(160_000);
    // Telemetry ran at its default settings: the sink got at least one POST.
    expect(result.telemetryPosts).toBeGreaterThan(0);

    const pinned = fs.readFileSync(PIN_FILE, "utf8").trim();
    expect(result.sha256).toBe(pinned);
  });
});
