import { FallbackAssistantProvider } from '../src/assistant/providers/fallback.provider';
import type { CatalogProduct } from '../src/assistant/types';

function product(id: string, name: string, sku: string, description?: string): CatalogProduct {
  return {
    _id: id,
    name,
    sku,
    ...(description === undefined ? {} : { description }),
    priceCents: 1000,
    availableQuantity: 5,
    reservedQuantity: 0,
    active: true,
  };
}

describe('FallbackAssistantProvider', () => {
  const provider = new FallbackAssistantProvider();

  it('ranks catalogue matches using name, sku and description', async () => {
    const candidates = [
      product('p-1', 'Mechanical Keyboard', 'KB-1', 'Quiet switches'),
      product('p-2', 'Wireless Mouse', 'MOUSE-1', 'Quiet wireless mouse'),
      product('p-3', 'Desk Mat', 'MAT-1', 'Large surface'),
    ];

    const ranking = await provider.rank({
      message: 'quiet wireless mouse',
      candidates,
    });

    expect(ranking.productIds).toEqual(['p-2', 'p-1']);
  });

  it('caps results at three products in stable catalogue order', async () => {
    const candidates = [
      product('p-1', 'Mouse A', 'A-1'),
      product('p-2', 'Mouse B', 'B-1'),
      product('p-3', 'Mouse C', 'C-1'),
      product('p-4', 'Mouse D', 'D-1'),
    ];

    const ranking = await provider.rank({ message: 'mouse', candidates });

    expect(ranking.productIds).toEqual(['p-1', 'p-2', 'p-3']);
  });

  it('returns the first catalogue products when a message has no usable terms', async () => {
    const candidates = [product('p-1', 'Mouse A', 'A-1'), product('p-2', 'Mouse B', 'B-1')];

    const ranking = await provider.rank({ message: 'something good', candidates });

    expect(ranking.productIds).toEqual(['p-1', 'p-2']);
  });

  it('returns no ids when no product matches the terms', async () => {
    const candidates = [product('p-1', 'Mouse A', 'A-1')];

    const ranking = await provider.rank({ message: 'unicorn saddle', candidates });

    expect(ranking.productIds).toEqual([]);
  });
});
