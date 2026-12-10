import { z } from 'zod';
import { FRAUD_REASONS, RULE_DECISIONS } from './keyword-table';
import type { ConditionNode } from './rule-ast.types';

const integerOrBigInt = (v: unknown): v is number | bigint =>
  typeof v === 'bigint' || (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v));

const primitiveSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.bigint()]);

const leafOperatorSchema = z.enum([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains_any',
  'is_missing',
]);

function validateLeaf(
  data: { fact: string; op: string; value?: unknown },
  ctx: z.RefinementCtx,
): void {
  const { op, value } = data;

  if (op === 'is_missing') {
    return;
  }

  if (value === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Operator "${op}" requires a value field`,
      path: ['value'],
    });
    return;
  }

  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    if (!integerOrBigInt(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Numeric operator "${op}" requires an integer value`,
        path: ['value'],
      });
    }
    return;
  }

  if (op === 'in' || op === 'not_in') {
    if (
      !Array.isArray(value) ||
      !value.every((v) => ['string', 'number', 'boolean', 'bigint'].includes(typeof v))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `List operator "${op}" requires an array of primitives`,
        path: ['value'],
      });
    }
    return;
  }

  if (op === 'contains_any') {
    if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Operator "contains_any" requires an array of strings',
        path: ['value'],
      });
    }
    return;
  }

  if (op === 'eq' || op === 'neq') {
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !integerOrBigInt(value)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Equality operator "${op}" requires a string, integer, boolean, or null`,
        path: ['value'],
      });
    }
  }
}

export const conditionNodeSchema: z.ZodType<ConditionNode> = z.lazy(() =>
  z.union([
    z
      .object({
        fact: z.string().min(1),
        op: leafOperatorSchema,
        value: z.union([primitiveSchema, z.array(primitiveSchema), z.null()]).optional(),
      })
      .strict()
      .superRefine(validateLeaf),
    z
      .object({
        all: z.array(conditionNodeSchema),
      })
      .strict(),
    z
      .object({
        any: z.array(conditionNodeSchema),
      })
      .strict(),
    z
      .object({
        not: conditionNodeSchema,
      })
      .strict(),
  ]),
);

export const aiCompiledRuleBodySchema = z
  .object({
    when: conditionNodeSchema,
    then: z
      .object({
        decision: z.enum(RULE_DECISIONS),
        reason: z.enum(FRAUD_REASONS),
        freeze: z
          .boolean()
          .nullish()
          .transform((v) => v ?? false),
      })
      .strict(),
    stop: z.boolean(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.then.freeze && data.then.decision !== 'DECLINE') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'freeze can only be true on DECLINE rules',
        path: ['then', 'freeze'],
      });
    }
    const depth = getConditionDepth(data.when);
    if (depth > 8) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Condition nesting depth ${depth} exceeds maximum allowed`,
        path: ['when'],
      });
    }
  });

export type AiCompiledRuleBody = z.infer<typeof aiCompiledRuleBodySchema>;

export function getConditionDepth(node: ConditionNode): number {
  if ('fact' in node) return 1;
  if ('not' in node) return 1 + getConditionDepth(node.not);
  if ('all' in node) {
    if (node.all.length === 0) return 1;
    return 1 + Math.max(...node.all.map(getConditionDepth));
  }
  if ('any' in node) {
    if (node.any.length === 0) return 1;
    return 1 + Math.max(...node.any.map(getConditionDepth));
  }
  return 1;
}
