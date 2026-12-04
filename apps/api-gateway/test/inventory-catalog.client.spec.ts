import { ConfigService } from '@nestjs/config';
import { AppLogger } from '@orderflow/common';
import { InventoryCatalogClient } from '../src/assistant/inventory-catalog.client';
import type { CatalogProduct } from '../src/assistant/types';

const validProduct: CatalogProduct = {
  _id: 'p-1',
  name: 'Wireless Mouse',
  sku: 'MOUSE-1',
  priceCents: 2499,
  availableQuantity: 12,
  reservedQuantity: 0,
  active: true,
};

function config(timeoutMs?: number): ConfigService {
  return {
    get: (key: string, fallback: unknown) => {
      if (key === 'INVENTORY_SERVICE_URL') return 'http://inventory/';
      if (key === 'ASSISTANT_CATALOG_TIMEOUT_MS' && timeoutMs !== undefined) return timeoutMs;
      return fallback;
    },
  } as ConfigService;
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

describe('InventoryCatalogClient', () => {
  const fetchMock = jest.fn();
  let client: InventoryCatalogClient;

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    client = new InventoryCatalogClient(config(), new AppLogger('Test'));
  });

  it('uses real Inventory results and discards malformed products', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        data: {
          items: [validProduct, { _id: 'bad', name: 'Invented', priceCents: 'free' }],
        },
      }),
    );

    const products = await client.findCandidates('wireless mouse', 'correlation-1');

    expect(products).toEqual([validProduct]);
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('http://inventory/api/v1/products?');
    expect(url).toContain('active=true');
    expect(url).toContain('limit=50');
    expect(url).toContain('search=wireless');
    expect(options.headers).toEqual({ 'x-correlation-id': 'correlation-1' });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('retries without a search term when the filtered catalogue is empty', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: { items: [] } }))
      .mockResolvedValueOnce(jsonResponse({ data: { items: [validProduct] } }));

    const products = await client.findCandidates('wireless mouse');

    expect(products).toEqual([validProduct]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondUrl = (fetchMock.mock.calls[1] as [string])[0];
    expect(secondUrl).not.toContain('search=');
  });

  it('returns a BAD_GATEWAY error when Inventory is unavailable', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);

    await expect(client.findCandidates('mouse')).rejects.toMatchObject({
      status: 502,
      response: { code: 'BAD_GATEWAY', message: 'Catalog service unavailable' },
    });
  });

  it('returns a BAD_GATEWAY error for an invalid catalogue payload', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ data: {} }));

    await expect(client.findCandidates('mouse')).rejects.toMatchObject({
      status: 502,
      response: { code: 'BAD_GATEWAY' },
    });
  });

  it('aborts a hanging catalogue lookup', async () => {
    fetchMock.mockImplementation((_url: string, options: RequestInit) => {
      const signal = options.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    });
    client = new InventoryCatalogClient(config(5), new AppLogger('Test'));

    await expect(client.findCandidates('mouse')).rejects.toMatchObject({
      status: 502,
      response: { code: 'BAD_GATEWAY', message: 'Catalog service unavailable' },
    });
  });
});
