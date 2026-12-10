import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { DomainHttpException } from '../../common/errors/domain.exception';
import { sanitizeErrorDetails } from '../../common/utils/redact.util';
import type { AppConfig } from '../../config/configuration';
import { AiCompiledRuleBody, aiCompiledRuleBodySchema } from '../rules/rule-ast.schema';
import { CompiledRule, CompiledRuleset, ConditionNode, LeafCondition, RawRuleInput, RawRulesetInput } from '../rules/rule-ast.types';
import { tryParseRuleGrammar } from '../rules/rule-grammar-parser';
import { AI_PROVIDERS, IAiProvider } from './ai.types';
import { foldTextForComparison, PromptRegistryService } from './prompt-registry.service';

interface CacheEntry {
  compiled: AiCompiledRuleBody;
  expiresAt: number;
}

const BATCH_THRESHOLD = 3;
const BATCH_CHUNK_SIZE = 4;
const COMPILE_DEADLINE_BUDGET_MS = 7100;

@Injectable()
export class RuleCompilerService {
  private readonly logger = new Logger(RuleCompilerService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<AiCompiledRuleBody>>();
  private readonly provider: IAiProvider;

  constructor(
    private readonly configService: ConfigService<AppConfig, true>,
    private readonly prompts: PromptRegistryService,
    @Inject(AI_PROVIDERS) providers: IAiProvider[],
  ) {
    const selected = providers[0];
    if (!selected) {
      throw new Error('No AI provider registered');
    }
    this.provider = selected;
  }

  private get aiCfg(): AppConfig['ai'] {
    return this.configService.get('ai', { infer: true });
  }

  async compileRuleset(
    raw: RawRulesetInput,
    deadlineMs = Date.now() + COMPILE_DEADLINE_BUDGET_MS,
  ): Promise<CompiledRuleset> {
    const enabledRules = raw.rules.filter((r) => r.enabled);
    const disabledRules: CompiledRule[] = raw.rules
      .filter((r) => !r.enabled)
      .map((r) => ({
        id: r.id,
        priority: r.priority,
        enabled: false,
        when: { all: [] },
        then: { decision: raw.default.decision, reason: raw.default.reason, freeze: false },
        stop: false,
      }));

    try {
      const compiledById = new Map<string, CompiledRule>();
      const pendingRules: Array<{ rule: RawRuleInput; normalized: string; cacheKey: string }> = [];

      // First resolve cached or already-inflight rules without spending new API calls
      const inflightEntries: Array<{ rule: RawRuleInput; promise: Promise<AiCompiledRuleBody> }> = [];

      for (const rule of enabledRules) {
        const normalized = this.prompts.normalizeRuleText(rule.text);
        if (normalized.length === 0 || this.prompts.hasInjectionAttempt(normalized)) {
          throw new Error(`Rule "${rule.id}" rejected due to empty or injected text`);
        }

        const cacheKey = this.buildCacheKey(normalized);
        const cached = this.getCached(cacheKey);
        if (cached) {
          compiledById.set(rule.id, this.toCompiledRule(rule, cached));
          continue;
        }

        if (this.aiCfg.ruleCompilerMode === 'hybrid') {
          const parsedGrammar = tryParseRuleGrammar(rule.text);
          if (parsedGrammar) {
            const checked = aiCompiledRuleBodySchema.safeParse(parsedGrammar);
            if (checked.success) {
              this.setCached(cacheKey, checked.data);
              compiledById.set(rule.id, this.toCompiledRule(rule, checked.data));
              continue;
            }
          }
        }

        const existing = this.inflight.get(cacheKey);
        if (existing) {
          inflightEntries.push({ rule, promise: existing });
          continue;
        }

        pendingRules.push({ rule, normalized, cacheKey });
      }

      const compileWork = async (): Promise<void> => {
        if (pendingRules.length >= BATCH_THRESHOLD) {
          await this.compileUncachedInBatches(pendingRules, compiledById, deadlineMs);
        } else if (pendingRules.length > 0) {
          const singles = await runWithConcurrencyLimit(
            pendingRules,
            this.aiCfg.maxParallelCalls,
            (entry) => this.compileSingleRule(entry.rule, deadlineMs),
          );
          for (const c of singles) {
            compiledById.set(c.id, c);
          }
        }

        if (inflightEntries.length > 0) {
          const resolvedInflight = await Promise.all(
            inflightEntries.map(async (item) => {
              const body = await item.promise;
              return this.toCompiledRule(item.rule, body);
            }),
          );
          for (const c of resolvedInflight) {
            compiledById.set(c.id, c);
          }
        }
      };

      const remainingWaitMs = Math.max(250, deadlineMs - Date.now() + 150);
      let deadlineTimer: NodeJS.Timeout | undefined;
      const workPromise = compileWork();
      workPromise.catch(() => undefined);
      try {
        await Promise.race([
          workPromise,
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(() => {
              reject(new Error('Ruleset compilation exceeded 8s budget guard'));
            }, remainingWaitMs);
            if (typeof deadlineTimer.unref === 'function') {
              deadlineTimer.unref();
            }
          }),
        ]);
      } finally {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
        }
      }

      const compiledEnabled = enabledRules.map((r) => compiledById.get(r.id)!);
      return {
        version: raw.version,
        default: { ...raw.default },
        rules: [...compiledEnabled, ...disabledRules],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Ruleset compilation failed: ${sanitizeErrorDetails(msg)}`);
      throw new DomainHttpException(422, 'COMPILATION_FAILED');
    }
  }

  private async compileUncachedInBatches(
    entries: Array<{ rule: RawRuleInput; normalized: string; cacheKey: string }>,
    compiledById: Map<string, CompiledRule>,
    deadlineMs: number,
  ): Promise<void> {
    // Register deferred per-rule inflight promises so overlapping prefetches/calls share results cleanly
    const deferreds = new Map<
      string,
      { resolve: (v: AiCompiledRuleBody) => void; reject: (e: unknown) => void }
    >();
    const activeEntries: Array<{ rule: RawRuleInput; normalized: string; cacheKey: string }> = [];
    const waitExisting: Array<{ rule: RawRuleInput; promise: Promise<AiCompiledRuleBody> }> = [];

    for (const entry of entries) {
      const existing = this.inflight.get(entry.cacheKey);
      if (existing) {
        waitExisting.push({ rule: entry.rule, promise: existing });
        continue;
      }
      let resFn!: (v: AiCompiledRuleBody) => void;
      let rejFn!: (e: unknown) => void;
      const p = new Promise<AiCompiledRuleBody>((resolve, reject) => {
        resFn = resolve;
        rejFn = reject;
      });
      // Prevent unhandled rejection when no external waiter is attached (e.g., background prefetch)
      p.catch(() => undefined);
      this.inflight.set(entry.cacheKey, p);
      deferreds.set(entry.cacheKey, { resolve: resFn, reject: rejFn });
      activeEntries.push(entry);
    }

    const resolveRule = (
      entry: { rule: RawRuleInput; cacheKey: string },
      body: AiCompiledRuleBody,
    ): void => {
      this.setCached(entry.cacheKey, body);
      compiledById.set(entry.rule.id, this.toCompiledRule(entry.rule, body));
      const d = deferreds.get(entry.cacheKey);
      if (d) {
        deferreds.delete(entry.cacheKey);
        this.inflight.delete(entry.cacheKey);
        d.resolve(body);
      }
    };

    try {
      const chunks: Array<Array<{ rule: RawRuleInput; normalized: string; cacheKey: string }>> = [];
      for (let i = 0; i < activeEntries.length; i += BATCH_CHUNK_SIZE) {
        chunks.push(activeEntries.slice(i, i + BATCH_CHUNK_SIZE));
      }

      const fallbackQueue: Array<{ rule: RawRuleInput; normalized: string; cacheKey: string }> = [];

      await runWithConcurrencyLimit(chunks, this.aiCfg.maxParallelCalls, async (chunk) => {
        try {
          const res = await this.provider.completeJson({
            systemPrompt: this.prompts.getBatchCompileSystemPrompt(),
            userPrompt: this.prompts.buildBatchCompileUserPrompt(
              chunk.map((item) => ({ id: item.rule.id, text: item.normalized })),
            ),
            temperature: 0,
            maxTokens: 2048,
            jsonMode: true,
            deadlineMs,
          });

          const cleaned = stripThinkingAndFences(res.content);
          const rawParsed = JSON.parse(cleaned) as { rules?: Record<string, unknown> };
          const rulesMap =
            rawParsed && typeof rawParsed === 'object' && rawParsed.rules && typeof rawParsed.rules === 'object'
              ? rawParsed.rules
              : {};

          for (const item of chunk) {
            const candidate = Object.hasOwn(rulesMap, item.rule.id)
              ? rulesMap[item.rule.id]
              : undefined;
            if (!candidate) {
              fallbackQueue.push(item);
              continue;
            }
            const check = this.validateCompiledObject(candidate, item.normalized);
            if (check.ok) {
              resolveRule(item, check.value);
            } else {
              fallbackQueue.push(item);
            }
          }
        } catch {
          for (const item of chunk) {
            fallbackQueue.push(item);
          }
        }
      });

      if (fallbackQueue.length > 0) {
        await runWithConcurrencyLimit(
          fallbackQueue,
          this.aiCfg.maxParallelCalls,
          async (item) => {
            const body = await this.compileAndVerifyWithRepair(item.normalized, deadlineMs);
            resolveRule(item, body);
          },
        );
      }

      if (waitExisting.length > 0) {
        const resolved = await Promise.all(
          waitExisting.map(async (w) => this.toCompiledRule(w.rule, await w.promise)),
        );
        for (const c of resolved) {
          compiledById.set(c.id, c);
        }
      }
    } catch (err) {
      const pending = [...deferreds.entries()];
      deferreds.clear();
      for (const [cacheKey, d] of pending) {
        this.inflight.delete(cacheKey);
        d.reject(err);
      }
      throw err;
    } finally {
      const pending = [...deferreds.entries()];
      deferreds.clear();
      for (const [cacheKey, d] of pending) {
        this.inflight.delete(cacheKey);
        d.reject(new Error('Batch compilation aborted'));
      }
    }
  }

  private async compileSingleRule(
    rule: RawRuleInput,
    deadlineMs = Date.now() + COMPILE_DEADLINE_BUDGET_MS,
  ): Promise<CompiledRule> {
    const normalized = this.prompts.normalizeRuleText(rule.text);
    if (normalized.length === 0 || this.prompts.hasInjectionAttempt(normalized)) {
      throw new Error(`Rule "${rule.id}" rejected due to empty or injected text`);
    }

    const cacheKey = this.buildCacheKey(normalized);
    const cached = this.getCached(cacheKey);
    if (cached) {
      return this.toCompiledRule(rule, cached);
    }

    if (this.aiCfg.ruleCompilerMode === 'hybrid') {
      const parsedGrammar = tryParseRuleGrammar(rule.text);
      if (parsedGrammar) {
        const checked = aiCompiledRuleBodySchema.safeParse(parsedGrammar);
        if (checked.success) {
          this.setCached(cacheKey, checked.data);
          return this.toCompiledRule(rule, checked.data);
        }
      }
    }

    const existing = this.inflight.get(cacheKey);
    const compilePromise =
      existing ??
      this.compileAndVerifyWithRepair(normalized, deadlineMs).then((body) => {
        this.setCached(cacheKey, body);
        return body;
      });

    if (!existing) {
      this.inflight.set(cacheKey, compilePromise);
    }

    try {
      const body = await compilePromise;
      return this.toCompiledRule(rule, body);
    } finally {
      if (!existing) {
        this.inflight.delete(cacheKey);
      }
    }
  }

  private toCompiledRule(rule: RawRuleInput, body: AiCompiledRuleBody): CompiledRule {
    return {
      id: rule.id,
      priority: rule.priority,
      enabled: true,
      when: body.when,
      then: {
        decision: body.then.decision,
        reason: body.then.reason,
        freeze: body.then.freeze,
      },
      stop: body.stop,
    };
  }

  private async compileAndVerifyWithRepair(
    normalizedRuleText: string,
    deadlineMs: number,
  ): Promise<AiCompiledRuleBody> {
    const systemPrompt = this.prompts.getCompileSystemPrompt();
    const userPrompt = this.prompts.buildCompileUserPrompt(normalizedRuleText);

    const first = await this.provider.completeJson({
      systemPrompt,
      userPrompt,
      temperature: 0,
      jsonMode: true,
      deadlineMs,
    });

    const firstCheck = this.parseAndValidateCompiledOutput(first.content, normalizedRuleText);
    if (firstCheck.ok) {
      return firstCheck.value;
    }

    if (this.aiCfg.schemaRepairRetries < 1 || deadlineMs - Date.now() < 1000) {
      throw new Error(`Rule compilation invalid: ${firstCheck.errors.join('; ')}`);
    }

    const repairPrompt = this.prompts.buildRepairUserPrompt(
      normalizedRuleText,
      first.content,
      firstCheck.errors,
    );
    const repaired = await this.provider.completeJson({
      systemPrompt,
      userPrompt: repairPrompt,
      temperature: 0,
      jsonMode: true,
      deadlineMs,
    });

    const secondCheck = this.parseAndValidateCompiledOutput(repaired.content, normalizedRuleText);
    if (secondCheck.ok) {
      return secondCheck.value;
    }

    throw new Error(`Rule compilation failed after repair: ${secondCheck.errors.join('; ')}`);
  }

  private parseAndValidateCompiledOutput(
    rawContent: string,
    normalizedRuleText: string,
  ): { ok: true; value: AiCompiledRuleBody } | { ok: false; errors: string[] } {
    const cleaned = stripThinkingAndFences(rawContent);
    let jsonObj: unknown;
    try {
      jsonObj = JSON.parse(cleaned);
    } catch (e) {
      return {
        ok: false,
        errors: [`Output is not valid JSON: ${e instanceof Error ? e.message : String(e)}`],
      };
    }

    return this.validateCompiledObject(jsonObj, normalizedRuleText);
  }

  private validateCompiledObject(
    jsonObj: unknown,
    normalizedRuleText: string,
  ): { ok: true; value: AiCompiledRuleBody } | { ok: false; errors: string[] } {
    const parsed = aiCompiledRuleBodySchema.safeParse(jsonObj);
    if (!parsed.success) {
      return {
        ok: false,
        errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
      };
    }

    const sanitized = this.sanitizeCompiledSemantics(parsed.data, normalizedRuleText);
    const groundingErrors = this.checkOutcomeGrounding(sanitized, normalizedRuleText);
    if (groundingErrors.length > 0) {
      return { ok: false, errors: groundingErrors };
    }

    return { ok: true, value: sanitized };
  }

  private checkOutcomeGrounding(
    compiled: AiCompiledRuleBody,
    normalizedRuleText: string,
  ): string[] {
    const errors: string[] = [];
    const lowerOutsideQuotes = stripQuotedSegments(normalizedRuleText).toLowerCase();

    const saysDontCheck =
      lowerOutsideQuotes.includes("don't check any further rules") ||
      lowerOutsideQuotes.includes('do not check any further rules');
    const saysKeepChecking = lowerOutsideQuotes.includes('keep checking the rest');

    if (saysDontCheck && !saysKeepChecking && !compiled.stop) {
      errors.push('Rule text states "don\'t check any further rules", so stop must be true');
    }
    if (saysKeepChecking && !saysDontCheck && compiled.stop) {
      errors.push('Rule text states "keep checking the rest", so stop must be false');
    }

    const saysFreeze = lowerOutsideQuotes.includes('freeze the account');
    if (saysFreeze && compiled.then.decision === 'DECLINE' && !compiled.then.freeze) {
      errors.push('Rule text states "freeze the account" on DECLINE, so then.freeze must be true');
    }

    return errors;
  }

  private sanitizeCompiledSemantics(
    compiled: AiCompiledRuleBody,
    normalizedRuleText: string,
  ): AiCompiledRuleBody {
    const lowerOutsideQuotes = stripQuotedSegments(normalizedRuleText).toLowerCase();
    const quotedLiterals = extractQuotedLiterals(normalizedRuleText);
    const textMinuteMatches = [
      ...lowerOutsideQuotes.matchAll(/\b(\d+)\s*(?:min|mins|minute|minutes|m)\b/gi),
    ];
    const explicitMinutes = textMinuteMatches.map((m) => Number(m[1]));

    const fixNode = (node: ConditionNode): ConditionNode => {
      if ('not' in node) return { not: fixNode(node.not) };
      if ('all' in node) return { all: node.all.map(fixNode) };
      if ('any' in node) return { any: node.any.map(fixNode) };

      let fact = node.fact;
      let value = node.value;

      // 1. Restore verbatim quoted literals if AI folded whitespace, NFKC, or homoglyphs
      if (
        quotedLiterals.length > 0 &&
        (node.op === 'eq' ||
          node.op === 'neq' ||
          node.op === 'in' ||
          node.op === 'not_in' ||
          node.op === 'contains_any')
      ) {
        const restoreStr = (s: string): string => {
          if (quotedLiterals.includes(s)) return s;
          const folded = foldTextForComparison(s);
          const match = quotedLiterals.find(
            (lit) => lit !== s && foldTextForComparison(lit) === folded,
          );
          return match ?? s;
        };
        if (typeof value === 'string') {
          value = restoreStr(value);
        } else if (Array.isArray(value)) {
          value = value.map((item) => (typeof item === 'string' ? restoreStr(item) : item));
        }
      }

      // 2. f.last_memo / f.last_out_memo without past-event wording -> event.memo
      if (
        (fact === 'f.last_memo' || fact === 'f.last_out_memo') &&
        !/\b(?:earlier|previous|prior|last|latest)\b/i.test(lowerOutsideQuotes)
      ) {
        fact = 'event.memo';
      }

      // 3. Unlisted minute window substitution (e.g. 12m -> f.card_count_10m) -> unknown.unlisted_<M>m
      const winFeature = /^f\..*?_(\d+)m(?:_inc)?$/.exec(fact);
      if (winFeature && explicitMinutes.length > 0) {
        const w = Number(winFeature[1]);
        const mentionsW =
          explicitMinutes.includes(w) ||
          new RegExp(`\\b${w}\\b`).test(lowerOutsideQuotes);
        if (!mentionsW) {
          fact = `unknown.unlisted_${explicitMinutes[0]}m`;
        }
      }

      // 4. Impossible entity/key combinations (payee MFS agents, customer-scoped transfer sums)
      if (
        fact === 'f.agents_90m' &&
        /\b(?:payee|recipient|beneficiary)\b/i.test(lowerOutsideQuotes) &&
        !/\bsame\s+account\b/i.test(lowerOutsideQuotes)
      ) {
        fact = 'unknown.payee_agents_90m';
      }

      if (
        (fact.startsWith('f.out_sum_') ||
          fact.startsWith('f.out_count_') ||
          fact === 'f.out_cnt_60m') &&
        /\bcustomer(?:'s)?\s+(?:earlier\s+)?transfers?\b/i.test(lowerOutsideQuotes) &&
        !/\b(?:outgoing\s+payments?|mfs|card|bill)\b/i.test(lowerOutsideQuotes)
      ) {
        fact = 'unknown.customer_transfers';
      }

      const nextLeaf: LeafCondition =
        node.op === 'is_missing' ? { fact, op: node.op } : { fact, op: node.op, value };
      return nextLeaf;
    };

    return {
      ...compiled,
      when: fixNode(compiled.when),
    };
  }

  private buildCacheKey(normalizedText: string): string {
    const rawKey = `${this.prompts.promptVersion}|${this.provider.name}|${this.provider.defaultModel}|${normalizedText}`;
    return createHash('sha256').update(rawKey).digest('hex');
  }

  private getCached(key: string): AiCompiledRuleBody | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.compiled;
  }

  private setCached(key: string, compiled: AiCompiledRuleBody): void {
    const maxItems = this.aiCfg.cacheMaxItems;
    if (maxItems <= 0) return;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= maxItems) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      compiled,
      expiresAt: Date.now() + this.aiCfg.cacheTtlMs,
    });
  }
}

export function stripThinkingAndFences(raw: string): string {
  let s = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    s = fenceMatch[1].trim();
  }
  return s;
}

function stripQuotedSegments(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

function extractQuotedLiterals(text: string): string[] {
  const literals: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    literals.push(m[1]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  }
  return literals;
}

async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!);
    }
  });

  await Promise.all(workers);
  return results;
}
