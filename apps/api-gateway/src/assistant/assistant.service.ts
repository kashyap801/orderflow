import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger } from '@orderflow/common';
import {
  ASSISTANT_MAX_RESULTS,
  filterByPriceConstraints,
  oneLine,
  parsePriceConstraints,
  type PriceConstraints,
} from './assistant.utils';
import { InventoryCatalogClient } from './inventory-catalog.client';
import { FallbackAssistantProvider } from './providers/fallback.provider';
import { OllamaAssistantProvider } from './providers/ollama.provider';
import type { AssistantChatResult, AssistantProviderName, CatalogProduct } from './types';

@Injectable()
export class AssistantService {
  private readonly logger: AppLogger;
  private readonly providerName: AssistantProviderName;

  constructor(
    private readonly catalog: InventoryCatalogClient,
    private readonly ollama: OllamaAssistantProvider,
    private readonly fallback: FallbackAssistantProvider,
    config: ConfigService,
    logger: AppLogger,
  ) {
    this.logger = logger.withContext('Assistant');
    this.providerName =
      config.get<string>('ASSISTANT_PROVIDER', 'ollama') === 'fallback' ? 'fallback' : 'ollama';
  }

  async chat(message: string, correlationId?: string): Promise<AssistantChatResult> {
    const constraints = parsePriceConstraints(message);
    const found = await this.catalog.findCandidates(message, correlationId);
    // Filtering before ranking means the model can never select an ineligible product.
    const candidates = filterByPriceConstraints(found, constraints);

    if (candidates.length === 0) {
      return {
        answer: noMatchAnswer(message, constraints),
        products: [],
        provider: this.providerName,
        degraded: false,
      };
    }

    if (this.providerName === 'fallback') {
      return this.result(message, candidates, 'fallback', false, constraints);
    }

    try {
      const ranking = await this.ollama.rank({ message, candidates });
      const products = this.selectProducts(candidates, ranking.productIds);
      if (ranking.productIds.length > 0 && products.length === 0) {
        throw new Error('Ollama returned no valid product ids');
      }
      return this.result(message, candidates, 'ollama', false, constraints, products);
    } catch (error) {
      this.logger.warn(`Ollama unavailable; using catalog fallback: ${errorMessage(error)}`);
      return this.result(message, candidates, 'fallback', true, constraints);
    }
  }

  private async result(
    message: string,
    candidates: CatalogProduct[],
    provider: AssistantProviderName,
    degraded: boolean,
    constraints: PriceConstraints,
    products?: CatalogProduct[],
  ): Promise<AssistantChatResult> {
    const selected =
      products ??
      this.selectProducts(
        candidates,
        (await this.fallback.rank({ message, candidates })).productIds,
      );

    const ambiguityNote = constraints.ambiguous
      ? ' Currency was ambiguous, so no price filter was applied.'
      : '';

    return {
      answer:
        selected.length > 0
          ? `${degraded ? 'Local AI was unavailable, so I matched the catalog directly' : 'Here are catalog matches'} for "${oneLine(message)}" (${selected.length} ${selected.length === 1 ? 'result' : 'results'}). Prices and stock are from Inventory.${ambiguityNote}`
          : noMatchAnswer(message, constraints),
      products: selected,
      provider,
      degraded,
    };
  }

  private selectProducts(candidates: CatalogProduct[], ids: string[]): CatalogProduct[] {
    const byId = new Map(candidates.map((product) => [product._id, product]));
    const seen = new Set<string>();
    const selected: CatalogProduct[] = [];

    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);

      const product = byId.get(id);
      if (product !== undefined) selected.push(product);
      if (selected.length === ASSISTANT_MAX_RESULTS) break;
    }

    return selected;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function noMatchAnswer(message: string, constraints: PriceConstraints): string {
  const scope = constraints.active ? ' within your price constraint' : '';
  const ambiguityNote = constraints.ambiguous
    ? ' Currency was ambiguous, so no price filter was applied.'
    : '';
  return `I couldn't find a catalog match for "${oneLine(message)}"${scope}. Try a product name, SKU, or a shorter description.${ambiguityNote}`;
}
