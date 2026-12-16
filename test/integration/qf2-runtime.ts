// SDK-owned helper for the generated qf2 suite (secrets_qf2.generated.test.ts,
// integration-test-data tests/eval-qf2/secrets_qf2.yaml). A `requires: xwing`
// case asserts one result when this runtime can perform X-Wing and another
// when it cannot. The answer is the SDK's own once-per-process capability
// probe (qf2 spec 9.4), never a Node version comparison.

import { xwingAvailable as sdkXwingAvailable } from "../../src/xwing";

export function xwingAvailable(): boolean {
  return sdkXwingAvailable();
}
