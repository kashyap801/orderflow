export type AssistantProviderName = 'ollama' | 'fallback';

export interface CatalogProduct {
  _id: string;
  name: string;
  sku: string;
  description?: string;
  priceCents: number;
  availableQuantity: number;
  reservedQuantity: number;
  active: boolean;
}

export interface AssistantRankInput {
  message: string;
  candidates: CatalogProduct[];
}

export interface AssistantRanking {
  productIds: string[];
}

export interface AssistantChatResult {
  answer: string;
  products: CatalogProduct[];
  provider: AssistantProviderName;
  degraded: boolean;
}
