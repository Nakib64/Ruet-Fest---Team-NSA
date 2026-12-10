import { z } from 'zod';

const optionalPositiveInt = (defaultValue: number) =>
  z.preprocess(
    (val) => (val === undefined || val === '' ? defaultValue : Number(val)),
    z.number().int().positive(),
  );

const optionalNonNegativeInt = (defaultValue: number) =>
  z.preprocess(
    (val) => (val === undefined || val === '' ? defaultValue : Number(val)),
    z.number().int().min(0),
  );

const optionalBool = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === '') return defaultValue;
    if (typeof val === 'boolean') return val;
    if (val === 'true' || val === '1') return true;
    if (val === 'false' || val === '0') return false;
    return val;
  }, z.boolean());

export const envSchema = z.object({
  PORT: optionalPositiveInt(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  AI_PROVIDER: z.enum(['gemini', 'openrouter']).default('gemini'),
  RULE_COMPILER_MODE: z.enum(['hybrid', 'ai-only']).default('hybrid'),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_API_KEYS: z.string().optional().default(''),
  GEMINI_BASE_URL: z
    .string()
    .url()
    .default('https://generativelanguage.googleapis.com/v1beta/openai'),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_FALLBACK_MODEL: z.string().min(1).default('gemini-flash-lite-latest,gemini-3.5-flash,gemini-3.6-flash'),

  OPENROUTER_API_KEY: z.string().optional().default(''),
  OPENROUTER_API_KEYS: z.string().optional().default(''),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  OPENROUTER_MODEL: z.string().min(1).default('google/gemini-2.5-flash-lite'),
  OPENROUTER_FALLBACK_MODEL: z.string().min(1).default('google/gemini-2.5-flash'),

  AI_TIMEOUT_MS: optionalPositiveInt(6200),
  AI_MAX_TOKENS: optionalPositiveInt(2048),
  AI_FALLBACK_MAX_TOKENS: optionalPositiveInt(4096),
  AI_MAX_PARALLEL_CALLS: optionalPositiveInt(16),
  AI_MAX_RETRIES: optionalNonNegativeInt(1),
  AI_SCHEMA_REPAIR_RETRIES: optionalNonNegativeInt(1),
  AI_CIRCUIT_BREAKER_THRESHOLD: optionalPositiveInt(5),
  AI_CIRCUIT_BREAKER_COOLDOWN_MS: optionalPositiveInt(15000),
  AI_CACHE_MAX_ITEMS: optionalNonNegativeInt(1000),
  AI_CACHE_TTL_MS: optionalPositiveInt(172_800_000),
  MAX_AI_OUTPUT_CHARS: optionalPositiveInt(32000),

  RATE_LIMIT_ENABLED: optionalBool(false),
  RATE_LIMIT_WINDOW_MS: optionalPositiveInt(60000),
  RATE_LIMIT_MAX_REQUESTS: optionalPositiveInt(600),
  API_AUTH_ENABLED: optionalBool(false),
  API_KEYS: z.string().optional().default(''),
});

export type ValidatedEnv = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): ValidatedEnv {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}
