import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sanitizeErrorDetails } from '../../common/utils/redact.util';
import type { AppConfig } from '../../config/configuration';
import {
  AI_HTTP_TRANSPORT,
  AiCompletionRequest,
  AiCompletionResult,
  AiProviderError,
  HttpFetchFn,
  IAiProvider,
} from './ai.types';

interface OpenAiChatResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

@Injectable()
export class OpenAiCompatProvider implements IAiProvider {
  private readonly logger = new Logger(OpenAiCompatProvider.name);
  private readonly fetchImpl: HttpFetchFn;

  private consecutiveErrors = 0;
  private circuitOpenUntil = 0;
  private halfOpenProbe: Promise<AiCompletionResult> | null = null;
  private rrCursor = 0;
  private readonly keyCooldownUntil = new Map<number, number>();
  private readonly modelCooldownUntil = new Map<string, number>();

  constructor(
    private readonly configService: ConfigService<AppConfig, true>,
    @Optional() @Inject(AI_HTTP_TRANSPORT) httpTransport?: HttpFetchFn,
  ) {
    this.fetchImpl = httpTransport ?? fetch;
  }

  private get aiCfg(): AppConfig['ai'] {
    return this.configService.get('ai', { infer: true });
  }

  get name(): string {
    return this.aiCfg.provider;
  }

  get defaultModel(): string {
    const cfg = this.aiCfg;
    return cfg.provider === 'openrouter' ? cfg.openrouterModel : cfg.geminiModel;
  }

  get fallbackModel(): string {
    const cfg = this.aiCfg;
    return cfg.provider === 'openrouter'
      ? cfg.openrouterFallbackModel
      : cfg.geminiFallbackModel;
  }

  private get apiKeys(): string[] {
    const cfg = this.aiCfg;
    return cfg.provider === 'openrouter' ? cfg.openrouterApiKeys : cfg.geminiApiKeys;
  }

  private get baseUrl(): string {
    const cfg = this.aiCfg;
    return cfg.provider === 'openrouter' ? cfg.openrouterBaseUrl : cfg.geminiBaseUrl;
  }

  isConfigured(): boolean {
    return this.apiKeys.length > 0;
  }

  async completeJson(req: AiCompletionRequest): Promise<AiCompletionResult> {
    if (!this.isConfigured()) {
      throw new AiProviderError(
        `Missing API key for provider "${this.name}"`,
        'AI_CONFIGURATION_ERROR',
        503,
        false,
      );
    }

    const now = Date.now();
    if (now < this.circuitOpenUntil) {
      throw new AiProviderError(
        'AI circuit breaker is open',
        'AI_CIRCUIT_OPEN',
        503,
        true,
      );
    }

    if (this.circuitOpenUntil > 0 && now >= this.circuitOpenUntil) {
      if (this.halfOpenProbe !== null) {
        try {
          await this.halfOpenProbe;
        } catch {
          throw new AiProviderError(
            'AI circuit breaker half-open probe failed',
            'AI_CIRCUIT_OPEN',
            503,
            true,
          );
        }
        return this.executeWithFailover(req);
      }

      const probe = this.executeWithFailover(req);
      this.halfOpenProbe = probe;
      try {
        const res = await probe;
        this.recordSuccess();
        return res;
      } catch (err) {
        if (err instanceof AiProviderError && err.retryable) {
          this.recordRetryableFailure();
        }
        throw err;
      } finally {
        this.halfOpenProbe = null;
      }
    }

    try {
      const res = await this.executeWithFailover(req);
      this.recordSuccess();
      return res;
    } catch (err) {
      if (err instanceof AiProviderError && err.retryable) {
        this.recordRetryableFailure();
      }
      throw err;
    }
  }

  private recordSuccess(): void {
    this.consecutiveErrors = 0;
    this.circuitOpenUntil = 0;
  }

  private recordRetryableFailure(): void {
    this.consecutiveErrors += 1;
    const cfg = this.aiCfg;
    if (this.consecutiveErrors >= cfg.circuitBreakerThreshold) {
      this.circuitOpenUntil = Date.now() + cfg.circuitBreakerCooldownMs;
      this.logger.warn(
        `Circuit breaker opened for ${cfg.circuitBreakerCooldownMs}ms after ${this.consecutiveErrors} consecutive retryable failures`,
      );
    }
  }

  private getOrderedKeyIndices(): number[] {
    const total = this.apiKeys.length;
    if (total <= 1) return [0];
    const start = this.rrCursor % total;
    this.rrCursor = (this.rrCursor + 1) % total;

    const now = Date.now();
    const healthy: number[] = [];
    const cooling: number[] = [];
    for (let offset = 0; offset < total; offset += 1) {
      const idx = (start + offset) % total;
      const until = this.keyCooldownUntil.get(idx) ?? 0;
      if (now >= until) {
        healthy.push(idx);
      } else {
        cooling.push(idx);
      }
    }
    return [...healthy, ...cooling];
  }

  private getOrderedModels(primaryModel: string): string[] {
    const fallbacks = this.fallbackModel
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== primaryModel);
    const allModels = [primaryModel, ...fallbacks];
    const now = Date.now();
    const healthy: string[] = [];
    const cooling: string[] = [];
    for (const m of allModels) {
      if (now >= (this.modelCooldownUntil.get(m) ?? 0)) {
        healthy.push(m);
      } else {
        cooling.push(m);
      }
    }
    return [...healthy, ...cooling];
  }

  private async executeWithFailover(req: AiCompletionRequest): Promise<AiCompletionResult> {
    const primaryModel = req.model ?? this.defaultModel;
    const modelChain = this.getOrderedModels(primaryModel);
    const keyIndices = this.getOrderedKeyIndices();
    const keys = this.apiKeys;

    let lastErr: unknown;

    // Outer loop: models; Inner loop: keys from different accounts (so Key #2 grabs primary model immediately on Key #1 failure!)
    for (let mIdx = 0; mIdx < modelChain.length; mIdx += 1) {
      const model = modelChain[mIdx]!;
      const isPrimaryModel = mIdx === 0;
      const modelBudgetDeadline = Date.now() + 3400;
      const tokens = isPrimaryModel
        ? req.maxTokens ?? this.aiCfg.maxTokens
        : Math.max(req.maxTokens ?? this.aiCfg.maxTokens, this.aiCfg.fallbackMaxTokens);

      for (let kPos = 0; kPos < keyIndices.length; kPos += 1) {
        const keyIndex = keyIndices[kPos]!;
        const apiKey = keys[keyIndex]!;
        const hasMoreKeys = kPos < keyIndices.length - 1;
        const hasMoreModels = mIdx < modelChain.length - 1;
        const hasMoreAttempts = hasMoreKeys || hasMoreModels;

        // Bound total time across all keys on a non-final model to ~3.4s so fallback models retain >=3.7s inside 7.1s
        const modelRemaining = Math.max(260, modelBudgetDeadline - Date.now());
        const perKeyCap = hasMoreModels
          ? Math.min(this.aiCfg.timeoutMs, modelRemaining)
          : this.aiCfg.timeoutMs;

        try {
          return await this.executeWithRetries(
            req,
            model,
            tokens,
            apiKey,
            perKeyCap,
            hasMoreAttempts,
            hasMoreKeys,
          );
        } catch (err) {
          lastErr = err;
          if (err instanceof AiProviderError) {
            if (err.statusCode === 429 || err.statusCode === 503 || err.code === 'AI_PROVIDER_TIMEOUT') {
              this.keyCooldownUntil.set(keyIndex, Date.now() + 15_000);
            } else if (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 402) {
              this.keyCooldownUntil.set(keyIndex, Date.now() + 60_000);
            }
          }

          const isTimeout = err instanceof AiProviderError && err.code === 'AI_PROVIDER_TIMEOUT';
          const hasBudget = req.deadlineMs === undefined || req.deadlineMs - Date.now() >= 600;
          const hasModelBudgetForAnotherKey =
            !hasMoreModels || modelBudgetDeadline - Date.now() >= 1200;
          const canFailoverToNextKey =
            hasMoreKeys &&
            hasBudget &&
            hasModelBudgetForAnotherKey &&
            !(isTimeout && hasMoreModels) &&
            err instanceof AiProviderError &&
            (err.retryable || err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 402);

          if (canFailoverToNextKey) {
            this.logger.warn(
              `Key #${keyIndex + 1} failed on "${model}" (${sanitizeErrorDetails((err as Error).message)}); failing over to Key #${keyIndices[kPos + 1]! + 1}`,
            );
            continue;
          }

          const canRotateModel =
            hasMoreModels && hasBudget && err instanceof AiProviderError && err.retryable;

          if (canRotateModel) {
            if (err.statusCode === 503 || err.code === 'AI_PROVIDER_TIMEOUT') {
              this.modelCooldownUntil.set(model, Date.now() + 20_000);
            }
            this.logger.warn(
              `Model "${model}" failed across available keys (${sanitizeErrorDetails(err.message)}); rotating to "${modelChain[mIdx + 1]}"`,
            );
            break; // advance outer model loop
          }

          throw err;
        }
      }
    }

    throw lastErr;
  }

  private async executeWithRetries(
    req: AiCompletionRequest,
    model: string,
    maxTokens: number,
    apiKey: string,
    perAttemptCapMs: number,
    hasAlternateRoutes: boolean,
    hasMoreKeysOnSameModel: boolean,
  ): Promise<AiCompletionResult> {
    const maxRetries = hasMoreKeysOnSameModel ? 0 : this.aiCfg.maxRetries;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.sendSingleHttpRequest(req, model, maxTokens, apiKey, perAttemptCapMs);
      } catch (err) {
        lastError = err;
        const isRetryable = err instanceof AiProviderError && err.retryable;
        if (
          err instanceof AiProviderError &&
          hasAlternateRoutes &&
          (err.statusCode === 429 || err.statusCode === 503 || err.code === 'AI_PROVIDER_TIMEOUT')
        ) {
          throw err;
        }
        if (!isRetryable || attempt >= maxRetries) {
          throw err;
        }
        const jitter = Math.floor(Math.random() * 100);
        const backoffMs = Math.min(1200, 150 * Math.pow(2, attempt) + jitter);
        if (req.deadlineMs !== undefined && req.deadlineMs - Date.now() < backoffMs + 700) {
          throw err;
        }
        await sleep(backoffMs);
      }
    }

    throw lastError;
  }

  private async sendSingleHttpRequest(
    req: AiCompletionRequest,
    model: string,
    maxTokens: number,
    apiKey: string,
    perAttemptCapMs: number,
  ): Promise<AiCompletionResult> {
    const cfg = this.aiCfg;
    const url = `${this.baseUrl}/chat/completions`;
    const isOpenRouter = this.baseUrl.includes('openrouter.ai');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (isOpenRouter) {
      headers['HTTP-Referer'] = 'https://nightwatch.bytecity.local';
      headers['X-Title'] = 'Night Watch Fraud Engine';
    }

    const payload: Record<string, unknown> = {
      model,
      temperature: req.temperature ?? 0,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: req.systemPrompt },
        { role: 'user', content: req.userPrompt },
      ],
    };

    if (req.jsonMode !== false) {
      payload.response_format = { type: 'json_object' };
    }

    if (
      !isOpenRouter &&
      model !== 'gemini-3.5-flash-lite' &&
      (model === 'gemini-3.5-flash' ||
        model.includes('gemini-3.6') ||
        model.includes('gemini-3.7') ||
        model.includes('gemini-3.8'))
    ) {
      payload.reasoning_effort = 'none';
    }

    const remainingBudget =
      req.deadlineMs !== undefined ? req.deadlineMs - Date.now() : perAttemptCapMs;
    if (remainingBudget <= 250) {
      throw new AiProviderError(
        'Insufficient remaining latency budget before 8s request limit',
        'AI_PROVIDER_TIMEOUT',
        504,
        false,
      );
    }
    const effectiveTimeoutMs = Math.min(perAttemptCapMs, remainingBudget);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const startedAt = Date.now();
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const rawText = await response.text();

      if (!response.ok) {
        const sanitizedMsg = sanitizeErrorDetails(rawText.slice(0, 400));
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          throw new AiProviderError(
            `Provider returned ${response.status}: ${sanitizedMsg}`,
            'AI_PROVIDER_ERROR',
            response.status,
            false,
          );
        }
        if (response.status === 402) {
          const isInFlightExhausted = rawText.includes('in_flight_budget_exhausted');
          throw new AiProviderError(
            `Provider returned 402: ${sanitizedMsg}`,
            'AI_PROVIDER_ERROR',
            402,
            isInFlightExhausted,
          );
        }
        if (response.status === 429 || response.status >= 500) {
          const retryAfterHeader = response.headers.get('retry-after');
          if (retryAfterHeader) {
            const secs = Number(retryAfterHeader);
            if (Number.isFinite(secs) && secs > 0 && secs <= 2) {
              await sleep(secs * 1000);
            }
          }
          throw new AiProviderError(
            `Provider returned ${response.status}: ${sanitizedMsg}`,
            'AI_PROVIDER_ERROR',
            response.status,
            true,
          );
        }
        throw new AiProviderError(
          `Provider returned ${response.status}: ${sanitizedMsg}`,
          'AI_PROVIDER_ERROR',
          response.status,
          false,
        );
      }

      if (rawText.length > cfg.maxOutputChars * 2) {
        throw new AiProviderError(
          'AI response exceeded maximum allowed size',
          'AI_PROVIDER_ERROR',
          502,
          false,
        );
      }

      let parsed: OpenAiChatResponse;
      try {
        parsed = JSON.parse(rawText) as OpenAiChatResponse;
      } catch {
        throw new AiProviderError(
          'Provider returned non-JSON payload',
          'AI_PROVIDER_ERROR',
          502,
          true,
        );
      }

      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim().length === 0) {
        throw new AiProviderError(
          'Provider returned empty completion content',
          'AI_PROVIDER_ERROR',
          502,
          true,
        );
      }

      if (content.length > cfg.maxOutputChars) {
        throw new AiProviderError(
          'AI completion content exceeded MAX_AI_OUTPUT_CHARS',
          'AI_PROVIDER_ERROR',
          502,
          false,
        );
      }

      return {
        content,
        provider: this.name,
        model,
        latencyMs,
        usage: parsed.usage
          ? {
              promptTokens: parsed.usage.prompt_tokens,
              completionTokens: parsed.usage.completion_tokens,
              totalTokens: parsed.usage.total_tokens,
            }
          : undefined,
      };
    } catch (err) {
      if (err instanceof AiProviderError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new AiProviderError(
          `AI request timed out after ${effectiveTimeoutMs}ms`,
          'AI_PROVIDER_TIMEOUT',
          504,
          true,
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AiProviderError(
        `AI transport error: ${sanitizeErrorDetails(msg)}`,
        'AI_PROVIDER_ERROR',
        502,
        true,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') {
      t.unref();
    }
  });
}
