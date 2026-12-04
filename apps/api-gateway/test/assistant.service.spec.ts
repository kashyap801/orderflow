import { ConfigService } from '@nestjs/config';
import { AppLogger } from '@orderflow/common';
import { AssistantService } from '../src/assistant/assistant.service';
import { InventoryCatalogClient } from '../src/assistant/inventory-catalog.client';
import { FallbackAssistantProvider } from '../src/assistant/providers/fallback.provider';
import { OllamaAssistantProvider } from '../src/assistant/providers/ollama.provider';
import type { CatalogProduct } from '../src/assistant/types';

function config(provider: string): ConfigService {
  return {
    get: (key: string, fallback: unknown) => (key === 'ASSISTANT_PROVIDER' ? provider : fallback),
  } as ConfigService;
}

function setup(provider = 'ollama') {
  const candidates: CatalogProduct[] = [
    {
      _id: 'p-1',
      name: 'Mechanical Keyboard',
      sku: 'KB-1',
      priceCents: 4999,
      availableQuantity: 7,
      reservedQuantity: 0,
      active: true,
    },
    {
      _id: 'p-2',
      name: 'Wireless Mouse',
      sku: 'MOUSE-1',
      priceCents: 2499,
      availableQuantity: 12,
      reservedQuantity: 0,
      active: true,
    },
  ];

  const catalog = {
    findCandidates: jest.fn(async () => candidates),
  } as unknown as InventoryCatalogClient;
  const ollama = {
    rank: jest.fn(async () => ({ productIds: ['p-2', 'missing', 'p-1'] })),
  } as unknown as OllamaAssistantProvider;
  const fallback = {
    rank: jest.fn(async () => ({ productIds: ['p-1'] })),
  } as unknown as FallbackAssistantProvider;

  const service = new AssistantService(
    catalog,
    ollama,
    fallback,
    config(provider),
    new AppLogger('Test'),
  );

  return { service, catalog, ollama, fallback, candidates };
}

describe('AssistantService', () => {
  it('maps provider ids back to trusted Inventory products', async () => {
    const { service, ollama, fallback, candidates } = setup();

    const result = await service.chat('wireless mouse', 'correlation-1');

    expect(result.provider).toBe('ollama');
    expect(result.degraded).toBe(false);
    expect(result.products.map((product) => product._id)).toEqual(['p-2', 'p-1']);
    expect(result.products[0]).toBe(candidates[1]);
    expect(fallback.rank).not.toHaveBeenCalled();
    expect(ollama.rank).toHaveBeenCalledWith({
      message: 'wireless mouse',
      candidates,
    });
  });

  it('uses the deterministic fallback when Ollama fails', async () => {
    const { service, ollama, fallback } = setup();
    jest.mocked(ollama.rank).mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const result = await service.chat('wireless mouse');

    expect(result.provider).toBe('fallback');
    expect(result.degraded).toBe(true);
    expect(result.products.map((product) => product._id)).toEqual(['p-1']);
    expect(fallback.rank).toHaveBeenCalled();
  });

  it('uses the fallback when Ollama returns only unknown product ids', async () => {
    const { service, ollama, fallback } = setup();
    jest.mocked(ollama.rank).mockResolvedValueOnce({ productIds: ['not-in-catalog'] });

    const result = await service.chat('wireless mouse');

    expect(result.provider).toBe('fallback');
    expect(result.degraded).toBe(true);
    expect(result.products.map((product) => product._id)).toEqual(['p-1']);
    expect(fallback.rank).toHaveBeenCalled();
  });

  it('treats an empty Ollama ranking as a legitimate no-match', async () => {
    const { service, ollama, fallback } = setup();
    jest.mocked(ollama.rank).mockResolvedValueOnce({ productIds: [] });

    const result = await service.chat('wireless mouse');

    expect(result.provider).toBe('ollama');
    expect(result.degraded).toBe(false);
    expect(result.products).toEqual([]);
    expect(result.answer).toContain("couldn't find a catalog match");
    expect(fallback.rank).not.toHaveBeenCalled();
  });

  it('skips Ollama when the fallback provider is configured', async () => {
    const { service, ollama } = setup('fallback');

    const result = await service.chat('wireless mouse');

    expect(result.provider).toBe('fallback');
    expect(result.degraded).toBe(false);
    expect(result.products.map((product) => product._id)).toEqual(['p-1']);
    expect(ollama.rank).not.toHaveBeenCalled();
  });

  it('does not call a provider when the catalogue is empty', async () => {
    const { service, catalog, ollama, fallback } = setup();
    jest.mocked(catalog.findCandidates).mockResolvedValueOnce([]);

    const result = await service.chat('wireless mouse');

    expect(result.products).toEqual([]);
    expect(result.answer).toContain("couldn't find a catalog match");
    expect(ollama.rank).not.toHaveBeenCalled();
    expect(fallback.rank).not.toHaveBeenCalled();
  });

  it('propagates catalogue failures instead of inventing products', async () => {
    const { service, catalog } = setup();
    jest.mocked(catalog.findCandidates).mockRejectedValueOnce(new Error('catalogue offline'));

    await expect(service.chat('wireless mouse')).rejects.toThrow('catalogue offline');
  });

  it('filters over-budget products before Ollama can rank them', async () => {
    const { service, ollama, candidates } = setup();

    const result = await service.chat('wireless mouse below $30');

    expect(result.products.map((product) => product._id)).toEqual(['p-2']);
    expect(ollama.rank).toHaveBeenCalledWith({
      message: 'wireless mouse below $30',
      candidates: [candidates[1]],
    });
  });

  it('treats an exact price as outside an exclusive budget', async () => {
    const { service, catalog } = setup();
    const boundary = { ...catalogBoundary(), priceCents: 3000 };
    jest.mocked(catalog.findCandidates).mockResolvedValueOnce([boundary]);

    const result = await service.chat('mouse below $30');

    expect(result.products).toEqual([]);
    expect(result.answer).toContain('within your price constraint');
  });

  it('includes an exact price when the budget is inclusive', async () => {
    const { service, catalog, ollama } = setup();
    const boundary = { ...catalogBoundary(), priceCents: 3000 };
    jest.mocked(catalog.findCandidates).mockResolvedValueOnce([boundary]);
    jest.mocked(ollama.rank).mockResolvedValueOnce({ productIds: ['p-boundary'] });

    const result = await service.chat('mouse at most ₹3,000');

    expect(result.products).toEqual([boundary]);
  });

  it('applies price constraints to the deterministic fallback too', async () => {
    const { service, ollama, fallback, candidates } = setup();
    jest.mocked(ollama.rank).mockRejectedValueOnce(new Error('timeout'));
    jest.mocked(fallback.rank).mockResolvedValueOnce({ productIds: ['p-1', 'p-2'] });

    const result = await service.chat('wireless mouse below $30');

    expect(result.provider).toBe('fallback');
    expect(result.degraded).toBe(true);
    expect(result.products.map((product) => product._id)).toEqual(['p-2']);
    expect(fallback.rank).toHaveBeenCalledWith({
      message: 'wireless mouse below $30',
      candidates: [candidates[1]],
    });
  });

  it('does not filter a currency-less budget and explains the ambiguity', async () => {
    const { service } = setup();

    const result = await service.chat('mouse under 3000');

    expect(result.products.map((product) => product._id)).toEqual(['p-2', 'p-1']);
    expect(result.answer).toContain('Currency was ambiguous');
  });
});

function catalogBoundary(): CatalogProduct {
  return {
    _id: 'p-boundary',
    name: 'Boundary Keyboard',
    sku: 'KB-BOUNDARY',
    priceCents: 3000,
    availableQuantity: 4,
    reservedQuantity: 0,
    active: true,
  };
}
