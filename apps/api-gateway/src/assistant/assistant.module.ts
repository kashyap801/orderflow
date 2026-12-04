import { Module } from '@nestjs/common';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { InventoryCatalogClient } from './inventory-catalog.client';
import { FallbackAssistantProvider } from './providers/fallback.provider';
import { OllamaAssistantProvider } from './providers/ollama.provider';

@Module({
  controllers: [AssistantController],
  providers: [
    AssistantService,
    InventoryCatalogClient,
    OllamaAssistantProvider,
    FallbackAssistantProvider,
  ],
})
export class AssistantModule {}
