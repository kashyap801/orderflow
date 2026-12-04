import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger } from '@orderflow/common';
import { deriveSearchTerm } from './assistant.utils';
import type { CatalogProduct } from './types';

interface ProductListEnvelope {
  data?: { items?: unknown };
}

const CATALOG_LIMIT = 50;
const DEFAULT_CATALOG_TIMEOUT_MS = 3000;

@Injectable()
export class InventoryCatalogClient {
  private readonly baseUrl: string;
  private readonly logger: AppLogger;
  private readonly timeoutMs: number;

  constructor(config: ConfigService, logger: AppLogger) {
    this.baseUrl = config
      .get<string>('INVENTORY_SERVICE_URL', 'http://localhost:3002')
      .replace(/\/$/, '');
    this.logger = logger.withContext('AssistantCatalog');

    const rawTimeout = Number(
      config.get<number | string>('ASSISTANT_CATALOG_TIMEOUT_MS', DEFAULT_CATALOG_TIMEOUT_MS),
    );
    this.timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.trunc(rawTimeout)
        : DEFAULT_CATALOG_TIMEOUT_MS;
  }

  async findCandidates(message: string, correlationId?: string): Promise<CatalogProduct[]> {
    const search = deriveSearchTerm(message);
    const items = await this.fetchProducts(search, correlationId);
    if (items.length > 0 || search === undefined) return items;

    return this.fetchProducts(undefined, correlationId);
  }

  private async fetchProducts(
    search: string | undefined,
    correlationId?: string,
  ): Promise<CatalogProduct[]> {
    const params = new URLSearchParams({ active: 'true', limit: String(CATALOG_LIMIT) });
    if (search !== undefined && search.length > 0) params.set('search', search);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/api/v1/products?${params.toString()}`, {
        headers: correlationId === undefined ? {} : { 'x-correlation-id': correlationId },
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(`Catalog lookup returned status ${response.status}`);
        throw this.badGateway();
      }

      const payload = (await response.json()) as ProductListEnvelope;
      if (!Array.isArray(payload.data?.items)) {
        this.logger.warn('Catalog lookup returned an invalid product payload');
        throw this.badGateway();
      }

      return payload.data.items.filter(isCatalogProduct).map(toCatalogProduct);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const suffix = controller.signal.aborted ? ' (timeout)' : '';
      this.logger.warn(`Catalog lookup failed${suffix}: ${errorMessage(error)}`);
      throw this.badGateway();
    } finally {
      clearTimeout(timer);
    }
  }

  private badGateway(): HttpException {
    return new HttpException(
      {
        statusCode: HttpStatus.BAD_GATEWAY,
        code: 'BAD_GATEWAY',
        message: 'Catalog service unavailable',
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function isCatalogProduct(value: unknown): value is CatalogProduct {
  if (typeof value !== 'object' || value === null) return false;

  const product = value as Partial<CatalogProduct>;
  return (
    typeof product._id === 'string' &&
    product._id.length > 0 &&
    typeof product.name === 'string' &&
    typeof product.sku === 'string' &&
    typeof product.priceCents === 'number' &&
    Number.isSafeInteger(product.priceCents) &&
    typeof product.availableQuantity === 'number' &&
    typeof product.reservedQuantity === 'number' &&
    typeof product.active === 'boolean'
  );
}

function toCatalogProduct(product: CatalogProduct): CatalogProduct {
  return {
    _id: product._id,
    name: product.name,
    sku: product.sku,
    ...(product.description === undefined ? {} : { description: product.description }),
    priceCents: product.priceCents,
    availableQuantity: product.availableQuantity,
    reservedQuantity: product.reservedQuantity,
    active: product.active,
  };
}
