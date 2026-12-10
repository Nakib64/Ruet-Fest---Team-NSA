export const AI_HTTP_TRANSPORT = Symbol('AI_HTTP_TRANSPORT');
export const AI_PROVIDERS = Symbol('AI_PROVIDERS');

export type HttpFetchFn = typeof fetch;

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
  deadlineMs?: number;
}

export interface AiTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AiCompletionResult {
  content: string;
  provider: string;
  model: string;
  latencyMs: number;
  usage?: AiTokenUsage;
}

export interface IAiProvider {
  readonly name: string;
  readonly defaultModel: string;
  readonly fallbackModel: string;
  isConfigured(): boolean;
  completeJson(req: AiCompletionRequest): Promise<AiCompletionResult>;
}

export class AiProviderError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'AI_CONFIGURATION_ERROR'
      | 'AI_PROVIDER_ERROR'
      | 'AI_PROVIDER_TIMEOUT'
      | 'AI_CIRCUIT_OPEN',
    public readonly statusCode?: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}
