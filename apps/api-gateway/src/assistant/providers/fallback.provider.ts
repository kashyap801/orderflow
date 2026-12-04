import { Injectable } from '@nestjs/common';
import { ASSISTANT_MAX_RESULTS, countOccurrences, tokenize } from '../assistant.utils';
import type { AssistantProvider } from './assistant-provider';
import type { AssistantRankInput, AssistantRanking, CatalogProduct } from '../types';

@Injectable()
export class FallbackAssistantProvider implements AssistantProvider {
  readonly name = 'fallback' as const;

  async rank(input: AssistantRankInput): Promise<AssistantRanking> {
    const terms = tokenize(input.message);
    if (terms.length === 0) {
      return {
        productIds: input.candidates.slice(0, ASSISTANT_MAX_RESULTS).map((product) => product._id),
      };
    }

    const ranked = input.candidates
      .map((product, index) => ({ id: product._id, score: scoreProduct(product, terms), index }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, ASSISTANT_MAX_RESULTS)
      .map((entry) => entry.id);

    return { productIds: ranked };
  }
}

export function scoreProduct(product: CatalogProduct, terms: string[]): number {
  const name = product.name.toLowerCase();
  const sku = product.sku.toLowerCase();
  const description = (product.description ?? '').toLowerCase();

  return terms.reduce(
    (total, term) =>
      total +
      countOccurrences(name, term) * 3 +
      countOccurrences(sku, term) * 3 +
      countOccurrences(description, term),
    0,
  );
}
