import { normalizeNegativeZero } from '../../common/utils/json-safety.util';
import {
  FraudReason,
  isKnownFactKeyword,
  isReportedFactKeyword,
  RuleDecision,
} from './keyword-table';
import { CompiledRule, CompiledRuleset, ConditionNode, LeafCondition } from './rule-ast.types';

export type FactValue = string | number | bigint | boolean | null | undefined;
export type FactLookup = (factName: string) => FactValue;

function isWholeNumeric(val: unknown): val is number | bigint {
  return (
    typeof val === 'bigint' ||
    (typeof val === 'number' && Number.isFinite(val))
  );
}

function compareWholeNumbers(a: number | bigint, b: number | bigint): number {
  if (typeof a === 'number' && typeof b === 'number') {
    const na = normalizeNegativeZero(a);
    const nb = normalizeNegativeZero(b);
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  const ba = typeof a === 'bigint' ? a : Number.isInteger(a) ? BigInt(normalizeNegativeZero(a)) : null;
  const bb = typeof b === 'bigint' ? b : Number.isInteger(b) ? BigInt(normalizeNegativeZero(b)) : null;
  if (ba !== null && bb !== null) {
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  const fa = Number(a);
  const fb = Number(b);
  return fa < fb ? -1 : fa > fb ? 1 : 0;
}

export interface RuleEngineResult {
  decision: RuleDecision;
  reasonCodes: FraudReason[];
  matchedRules: string[];
  shouldFreeze: boolean;
  reportedFacts: Record<string, string | number | boolean | null>;
}

const DECISION_SEVERITY: Record<RuleDecision, number> = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

export function compareCodePoints(a: string, b: string): number {
  const cpA = [...a];
  const cpB = [...b];
  const len = Math.min(cpA.length, cpB.length);
  for (let i = 0; i < len; i += 1) {
    const codeA = cpA[i]!.codePointAt(0)!;
    const codeB = cpB[i]!.codePointAt(0)!;
    if (codeA !== codeB) return codeA - codeB;
  }
  return cpA.length - cpB.length;
}

export function sortRulesByEvaluationOrder(rules: CompiledRule[]): CompiledRule[] {
  return [...rules].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return compareCodePoints(a.id, b.id);
  });
}

export function collectReportedFactsFromCondition(
  node: ConditionNode,
  out: Set<string>,
): void {
  if ('fact' in node) {
    if (isReportedFactKeyword(node.fact)) {
      out.add(node.fact);
    }
    return;
  }
  if ('not' in node) {
    collectReportedFactsFromCondition(node.not, out);
    return;
  }
  if ('all' in node) {
    for (const child of node.all) {
      collectReportedFactsFromCondition(child, out);
    }
    return;
  }
  if ('any' in node) {
    for (const child of node.any) {
      collectReportedFactsFromCondition(child, out);
    }
  }
}

export function collectRulesetReportedFacts(ruleset: CompiledRuleset): string[] {
  const out = new Set<string>();
  for (const rule of ruleset.rules) {
    if (!rule.enabled) continue;
    collectReportedFactsFromCondition(rule.when, out);
  }
  return [...out];
}

export function evaluateLeaf(leaf: LeafCondition, lookup: FactLookup): boolean {
  const rawFact = isKnownFactKeyword(leaf.fact) ? lookup(leaf.fact) : undefined;
  const isMissing = rawFact === undefined || rawFact === null;

  if (leaf.op === 'is_missing') {
    return isMissing;
  }

  // Missing, null, or invalid non-primitive fact -> false for EVERY other operator (including neq, not_in)
  if (isMissing) {
    return false;
  }

  const factVal =
    typeof rawFact === 'number' ? normalizeNegativeZero(rawFact) : rawFact;
  const target = leaf.value;

  switch (leaf.op) {
    case 'eq':
    case 'neq': {
      if (target === null || target === undefined || Array.isArray(target)) {
        return false;
      }
      if (isWholeNumeric(factVal) && isWholeNumeric(target)) {
        const eq = compareWholeNumbers(factVal, target) === 0;
        return leaf.op === 'eq' ? eq : !eq;
      }
      if (typeof factVal !== typeof target) {
        return false;
      }
      const eq = factVal === target;
      return leaf.op === 'eq' ? eq : !eq;
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (!isWholeNumeric(factVal) || !isWholeNumeric(target)) return false;
      const cmp = compareWholeNumbers(factVal, target);
      if (leaf.op === 'gt') return cmp > 0;
      if (leaf.op === 'gte') return cmp >= 0;
      if (leaf.op === 'lt') return cmp < 0;
      return cmp <= 0;
    }

    case 'in':
    case 'not_in': {
      if (!Array.isArray(target)) return false;
      if (
        typeof factVal !== 'string' &&
        !isWholeNumeric(factVal) &&
        typeof factVal !== 'boolean'
      ) {
        return false;
      }
      let found = false;
      for (const el of target) {
        if (isWholeNumeric(factVal) && isWholeNumeric(el)) {
          if (compareWholeNumbers(factVal, el) === 0) {
            found = true;
            break;
          }
          continue;
        }
        if (typeof el === typeof factVal && factVal === el) {
          found = true;
          break;
        }
      }
      return leaf.op === 'in' ? found : !found;
    }

    case 'contains_any': {
      if (typeof factVal !== 'string') return false;
      if (!Array.isArray(target)) return false;
      const normalizedFact = factVal.normalize('NFC').toLowerCase();
      for (const needle of target) {
        if (typeof needle !== 'string') continue;
        const normalizedNeedle = needle.normalize('NFC').toLowerCase();
        if (normalizedFact.includes(normalizedNeedle)) {
          return true;
        }
      }
      return false;
    }
  }
}

export function evaluateCondition(node: ConditionNode, lookup: FactLookup): boolean {
  if ('fact' in node) {
    return evaluateLeaf(node, lookup);
  }
  if ('not' in node) {
    return !evaluateCondition(node.not, lookup);
  }
  if ('all' in node) {
    for (const child of node.all) {
      if (!evaluateCondition(child, lookup)) return false;
    }
    return true;
  }
  if ('any' in node) {
    for (const child of node.any) {
      if (evaluateCondition(child, lookup)) return true;
    }
    return false;
  }
  return false;
}

export function evaluateRuleset(
  ruleset: CompiledRuleset,
  lookup: FactLookup,
): RuleEngineResult {
  const orderedRules = sortRulesByEvaluationOrder(
    ruleset.rules.filter((r) => r.enabled),
  );

  // Collect all built-in facts and features referenced by any enabled rule
  const reportedNames = new Set<string>();
  for (const rule of orderedRules) {
    collectReportedFactsFromCondition(rule.when, reportedNames);
  }

  const reportedFacts: Record<string, string | number | boolean | null> = {};
  for (const factName of reportedNames) {
    const val = lookup(factName);
    if (val === undefined || val === null) {
      reportedFacts[factName] = null;
    } else if (typeof val === 'bigint') {
      reportedFacts[factName] = Number(val);
    } else if (typeof val === 'number') {
      reportedFacts[factName] = normalizeNegativeZero(val);
    } else {
      reportedFacts[factName] = val;
    }
  }

  const matchedRules: string[] = [];
  const rawReasons: FraudReason[] = [];
  let chosenDecision: RuleDecision | null = null;
  let shouldFreeze = false;

  for (const rule of orderedRules) {
    const matched = evaluateCondition(rule.when, (name) => {
      if (name in reportedFacts) {
        return reportedFacts[name];
      }
      return lookup(name);
    });

    if (!matched) continue;

    matchedRules.push(rule.id);
    rawReasons.push(rule.then.reason);

    if (
      chosenDecision === null ||
      DECISION_SEVERITY[rule.then.decision] > DECISION_SEVERITY[chosenDecision]
    ) {
      chosenDecision = rule.then.decision;
    }

    if (rule.then.decision === 'DECLINE' && rule.then.freeze) {
      shouldFreeze = true;
    }

    if (rule.stop) {
      break;
    }
  }

  if (matchedRules.length === 0) {
    return {
      decision: ruleset.default.decision,
      reasonCodes: [ruleset.default.reason],
      matchedRules: [],
      shouldFreeze: false,
      reportedFacts,
    };
  }

  const nonNoneReasons: FraudReason[] = [];
  const seen = new Set<FraudReason>();
  for (const r of rawReasons) {
    if (r !== 'NONE' && !seen.has(r)) {
      seen.add(r);
      nonNoneReasons.push(r);
    }
  }

  const reasonCodes: FraudReason[] =
    nonNoneReasons.length > 0 ? nonNoneReasons : ['NONE'];
  const finalDecision = chosenDecision ?? ruleset.default.decision;

  return {
    decision: finalDecision,
    reasonCodes,
    matchedRules,
    shouldFreeze: finalDecision === 'DECLINE' && shouldFreeze,
    reportedFacts,
  };
}
