/**
 * Test-only switch for the context-telemetry fast paths (qfg-hcu43.3).
 *
 * `enabled` is always true in the SDK. The differential test turns it off to
 * run the same operations through the original code, and compares every
 * flushed payload byte for byte. `exampleSkips` counts the example-context
 * pushes the fast path answered without snapshotting, so the test can prove
 * the fast path actually ran. Not exported from the package.
 *
 * @internal
 */
export const contextTelemetryFastPath = {
  enabled: true,
  exampleSkips: 0,
};
