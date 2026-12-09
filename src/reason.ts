import type { ConfigResponse, EvalMatch } from "./types";

export const ReasonUnknown = 0;
export const ReasonStatic = 1;
export const ReasonTargetingMatch = 2;
export const ReasonSplit = 3;
export const ReasonDefault = 4;
export const ReasonError = 5;

// Computed once per installed config: configs are replaced, never mutated,
// on each install, so the answer cannot change for a given config object.
const targetingRulesCache = new WeakMap<ConfigResponse, boolean>();

function hasTargetingRules(cfg: ConfigResponse): boolean {
  let cached = targetingRulesCache.get(cfg);
  if (cached === undefined) {
    cached = scanForTargetingRules(cfg);
    targetingRulesCache.set(cfg, cached);
  }
  return cached;
}

function scanForTargetingRules(cfg: ConfigResponse): boolean {
  const checkRules = (rules: { criteria: { operator: string }[] }[]) =>
    rules.some((rule) => rule.criteria.some((c) => c.operator !== "ALWAYS_TRUE"));
  if (checkRules(cfg.default.rules)) return true;
  if (cfg.environment) return checkRules(cfg.environment.rules);
  return false;
}

export function computeReason(match: EvalMatch, cfg: ConfigResponse): number {
  // weightedValueIndex is 0-based; the evaluator uses -1 as the "not a
  // weighted rollout" sentinel, so bucket 0 is still a SPLIT (qfg-stbb).
  if (match.weightedValueIndex >= 0) return ReasonSplit;
  if (match.ruleIndex === 0 && !hasTargetingRules(cfg)) return ReasonStatic;
  return ReasonTargetingMatch;
}
