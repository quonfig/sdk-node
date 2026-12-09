import type { ConfigResponse, Contexts, Criterion, EvalMatch, Rule, Value } from "./types";
import { contextLookup } from "./context";
import { OP_IN_SEG, OP_NOT_IN_SEG, evaluateCriterion } from "./operators";
import type { SegmentResolver } from "./operators";
import { WeightedValueResolver } from "./weighted";
import type { ConfigStore } from "./store";

/** The segment path of a top-level evaluation (shared, never written to). */
const EMPTY_SEG_PATH: readonly string[] = Object.freeze([]);

/**
 * Evaluator is the main evaluation engine. It evaluates configs against contexts,
 * resolving rules, operators, segments, and weighted values.
 *
 * This is a faithful port of the Go SDK's evalcore.Evaluator.
 */
export class Evaluator {
  private configStore: ConfigStore;
  private weighted: WeightedValueResolver;

  constructor(configStore: ConfigStore) {
    this.configStore = configStore;
    this.weighted = new WeightedValueResolver();
  }

  /**
   * Evaluate a config for the given environment and context.
   *
   * Evaluation flow:
   *  1. Find the environment block matching envID (if any)
   *  2. Iterate its rules top-to-bottom; first match wins
   *  3. If no env-specific match, fall back to default.rules
   *  4. For each rule, all criteria must match (AND logic)
   *  5. If matched value is weighted_values, resolve through WeightedValueResolver
   */
  evaluateConfig(cfg: ConfigResponse, envID: string, contexts: Contexts): EvalMatch {
    return this.evaluateConfigOnPath(cfg, envID, contexts, EMPTY_SEG_PATH);
  }

  /**
   * evaluateConfig plus segPath: the keys of the configs currently being
   * evaluated above this one through IN_SEG / NOT_IN_SEG. A segment reference
   * back onto the path is a cycle and is treated as a missing segment instead
   * of recursing until a RangeError, matching sdk-go.
   * It is a path, not a global visited set, so diamonds still resolve.
   */
  private evaluateConfigOnPath(
    cfg: ConfigResponse,
    envID: string,
    contexts: Contexts,
    segPath: readonly string[]
  ): EvalMatch {
    // Try environment-specific rules first
    if (envID && cfg.environment && cfg.environment.id === envID) {
      const match = this.evaluateRules(cfg, cfg.environment.rules ?? [], contexts, 0, segPath);
      if (match !== undefined) {
        return match;
      }
    }

    // Fall back to default rules
    const match = this.evaluateRules(cfg, cfg.default.rules ?? [], contexts, 0, segPath);
    if (match !== undefined) {
      return match;
    }

    return { isMatch: false, ruleIndex: -1, weightedValueIndex: -1 };
  }

  private evaluateRules(
    cfg: ConfigResponse,
    rules: Rule[],
    contexts: Contexts,
    ruleIndexOffset: number,
    segPath: readonly string[]
  ): EvalMatch | undefined {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      if (this.evaluateAllCriteria(cfg, rule.criteria, contexts, segPath)) {
        const value = { ...rule.value };
        const match: EvalMatch = {
          isMatch: true,
          value,
          storedValue: rule.value,
          ruleIndex: ruleIndexOffset + i,
          weightedValueIndex: -1,
        };

        // Resolve weighted values
        if (value.type === "weighted_values" && value.value) {
          const wvData = value.value;
          if (wvData && wvData.weightedValues) {
            const resolved = this.weighted.resolve(wvData, cfg.key, contexts);
            if (resolved.value !== undefined) {
              match.value = resolved.value;
              match.storedValue = resolved.stored;
              match.weightedValueIndex = resolved.index;
              if (resolved.missingHashProperty !== undefined) {
                match.missingHashProperty = resolved.missingHashProperty;
              }
            }
          }
        }

        return match;
      }
    }
    return undefined;
  }

  private evaluateAllCriteria(
    cfg: ConfigResponse,
    criteria: Criterion[],
    contexts: Contexts,
    segPath: readonly string[]
  ): boolean {
    for (const criterion of criteria) {
      if (!this.evaluateSingleCriterion(cfg, criterion, contexts, segPath)) {
        return false;
      }
    }
    return true;
  }

  private evaluateSingleCriterion(
    cfg: ConfigResponse,
    criterion: Criterion,
    contexts: Contexts,
    segPath: readonly string[]
  ): boolean {
    const propertyName = criterion.propertyName ?? "";
    // getContextValue, inlined so no {value, exists} object per criterion.
    const contextValue =
      propertyName === "prefab.current-time" ||
      propertyName === "quonfig.current-time" ||
      propertyName === "reforge.current-time"
        ? Date.now()
        : contextLookup(contexts, propertyName);
    const contextExists = contextValue !== undefined && contextValue !== null;

    // Only the segment operators call the resolver: build it only for them.
    const op = criterion.operator;
    if (op !== OP_IN_SEG && op !== OP_NOT_IN_SEG) {
      return evaluateCriterion(contextValue, contextExists, criterion);
    }

    // Build a segment resolver that recursively evaluates segment configs
    const segmentResolver: SegmentResolver = (segmentKey: string) => {
      // A reference back to any config on the current evaluation path is a
      // cycle. Treat it like a missing segment (IN_SEG false, NOT_IN_SEG true).
      if (segmentKey === cfg.key || segPath.includes(segmentKey)) {
        return { result: false, found: false };
      }
      const segConfig = this.configStore.get(segmentKey);
      if (segConfig === undefined) {
        return { result: false, found: false };
      }
      // Evaluate the segment config (segments have no environment, use default rules)
      const segMatch = this.evaluateConfigOnPath(segConfig, "", contexts, [...segPath, cfg.key]);
      if (!segMatch.isMatch || segMatch.value === undefined) {
        return { result: false, found: false };
      }
      return { result: !!segMatch.value.value, found: true };
    };

    return evaluateCriterion(contextValue, contextExists, criterion, segmentResolver);
  }
}
