import { validateEnv, ValidatedEnv } from './env.validation';

export interface AppConfig {
  port: number;
  nodeEnv: 'development' | 'production' | 'test';
  ai: {
    provider: 'gemini' | 'openrouter';
    ruleCompilerMode: 'hybrid' | 'ai-only';
    geminiApiKey: string;
    geminiApiKeys: string[];
    geminiBaseUrl: string;
    geminiModel: string;
    geminiFallbackModel: string;
    openrouterApiKey: string;
    openrouterApiKeys: string[];
    openrouterBaseUrl: string;
    openrouterModel: string;
    openrouterFallbackModel: string;
    timeoutMs: number;
    maxTokens: number;
    fallbackMaxTokens: number;
    maxParallelCalls: number;
    maxRetries: number;
    schemaRepairRetries: number;
    circuitBreakerThreshold: number;
    circuitBreakerCooldownMs: number;
    cacheMaxItems: number;
    cacheTtlMs: number;
    maxOutputChars: number;
  };
  security: {
    rateLimitEnabled: boolean;
    rateLimitWindowMs: number;
    rateLimitMaxRequests: number;
    apiAuthEnabled: boolean;
    apiKeys: string[];
  };
}

function parseKeyList(primary: string, extraList: string): string[] {
  const raw = [primary, extraList]
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [...new Set(raw)];
}

export function loadConfiguration(): AppConfig {
  const env: ValidatedEnv = validateEnv(process.env);
  const geminiApiKeys = parseKeyList(env.GEMINI_API_KEY, env.GEMINI_API_KEYS);
  const openrouterApiKeys = parseKeyList(env.OPENROUTER_API_KEY, env.OPENROUTER_API_KEYS);
  return {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    ai: {
      provider: env.AI_PROVIDER,
      ruleCompilerMode: env.RULE_COMPILER_MODE,
      geminiApiKey: geminiApiKeys[0] ?? '',
      geminiApiKeys,
      geminiBaseUrl: env.GEMINI_BASE_URL.replace(/\/+$/, ''),
      geminiModel: env.GEMINI_MODEL,
      geminiFallbackModel: env.GEMINI_FALLBACK_MODEL,
      openrouterApiKey: openrouterApiKeys[0] ?? '',
      openrouterApiKeys,
      openrouterBaseUrl: env.OPENROUTER_BASE_URL.replace(/\/+$/, ''),
      openrouterModel: env.OPENROUTER_MODEL,
      openrouterFallbackModel: env.OPENROUTER_FALLBACK_MODEL,
      timeoutMs: env.AI_TIMEOUT_MS,
      maxTokens: env.AI_MAX_TOKENS,
      fallbackMaxTokens: env.AI_FALLBACK_MAX_TOKENS,
      maxParallelCalls: env.AI_MAX_PARALLEL_CALLS,
      maxRetries: env.AI_MAX_RETRIES,
      schemaRepairRetries: Math.min(1, env.AI_SCHEMA_REPAIR_RETRIES),
      circuitBreakerThreshold: env.AI_CIRCUIT_BREAKER_THRESHOLD,
      circuitBreakerCooldownMs: env.AI_CIRCUIT_BREAKER_COOLDOWN_MS,
      cacheMaxItems: env.AI_CACHE_MAX_ITEMS,
      cacheTtlMs: env.AI_CACHE_TTL_MS,
      maxOutputChars: env.MAX_AI_OUTPUT_CHARS,
    },
    security: {
      rateLimitEnabled: env.RATE_LIMIT_ENABLED,
      rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests: env.RATE_LIMIT_MAX_REQUESTS,
      apiAuthEnabled: env.API_AUTH_ENABLED,
      apiKeys: env.API_KEYS.split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    },
  };
}
