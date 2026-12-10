import { Module } from '@nestjs/common';
import { AI_HTTP_TRANSPORT, AI_PROVIDERS } from './ai.types';
import { OpenAiCompatProvider } from './openai-compat.provider';
import { PromptRegistryService } from './prompt-registry.service';
import { RuleCompilerService } from './rule-compiler.service';

@Module({
  providers: [
    PromptRegistryService,
    OpenAiCompatProvider,
    {
      provide: AI_HTTP_TRANSPORT,
      useValue: fetch,
    },
    {
      provide: AI_PROVIDERS,
      useFactory: (compat: OpenAiCompatProvider) => [compat],
      inject: [OpenAiCompatProvider],
    },
    RuleCompilerService,
  ],
  exports: [RuleCompilerService, PromptRegistryService, AI_PROVIDERS],
})
export class AiModule {}
