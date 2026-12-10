import { FraudReason, RuleDecision } from './keyword-table';

export type RuleOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains_any'
  | 'is_missing';

export type PrimitiveValue = string | number | boolean | bigint;

export interface LeafCondition {
  fact: string;
  op: RuleOperator;
  value?: PrimitiveValue | PrimitiveValue[] | null;
}

export interface AllCondition {
  all: ConditionNode[];
}

export interface AnyCondition {
  any: ConditionNode[];
}

export interface NotCondition {
  not: ConditionNode;
}

export type ConditionNode = LeafCondition | AllCondition | AnyCondition | NotCondition;

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: ConditionNode;
  then: {
    decision: RuleDecision;
    reason: FraudReason;
    freeze: boolean;
  };
  stop: boolean;
}

export interface CompiledRuleset {
  version: string;
  default: {
    decision: RuleDecision;
    reason: FraudReason;
  };
  rules: CompiledRule[]; // sorted by priority asc, then id asc (enabled rules only or all)
}

export interface RawRuleInput {
  id: string;
  priority: number;
  enabled: boolean;
  text: string;
}

export interface RawRulesetInput {
  version: string;
  default: {
    decision: RuleDecision;
    reason: FraudReason;
  };
  rules: RawRuleInput[];
}
