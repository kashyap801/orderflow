import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  ApiResponseInterceptor,
  AppLogger,
  type CorrelationRequest,
} from '@orderflow/common';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { AssistantController } from '../src/assistant/assistant.controller';
import { AssistantService } from '../src/assistant/assistant.service';
import { InventoryCatalogClient } from '../src/assistant/inventory-catalog.client';
import { FallbackAssistantProvider } from '../src/assistant/providers/fallback.provider';
import { OllamaAssistantProvider } from '../src/assistant/providers/ollama.provider';
import type { CatalogProduct } from '../src/assistant/types';
import { JwtAuthMiddleware } from '../src/auth/jwt-auth.middleware';

const jwt = new JwtService({ secret: 'test-secret' });

const catalogProducts: CatalogProduct[] = [
  {
    _id: 'p-1',
    name: 'Mechanical Keyboard',
    sku: 'KB-1',
    description: 'Quiet switches',
    priceCents: 4999,
    availableQuantity: 7,
    reservedQuantity: 0,
    active: true,
  },
  {
    _id: 'p-2',
    name: 'Wireless Mouse',
    sku: 'MOUSE-1',
    description: 'Quiet wireless mouse',
    priceCents: 2499,
    availableQuantity: 12,
    reservedQuantity: 0,
    active: true,
  },
];

function token(): string {
  return jwt.sign({ sub: 'user-1', email: 'user@example.com', role: 'USER' });
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe('Assistant API', () => {
  let app: INestApplication;
  let inventory: Server;
  let ollama: Server;
  let seenInventoryUrl = '';
  let seenInventoryCorrelation: string | undefined;
  let seenOllamaBody: Record<string, unknown> | undefined;
  let ollamaStatus = 200;
  let ollamaProductIds: string[] = ['p-2', 'not-in-catalog'];
  let inventoryHandler: (req: IncomingMessage, res: ServerResponse) => void;

  beforeAll(async () => {
    inventoryHandler = (req, res) => {
      seenInventoryUrl = req.url ?? '';
      seenInventoryCorrelation = req.headers['x-correlation-id'] as string | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            items: catalogProducts,
            total: catalogProducts.length,
            page: 1,
            limit: 50,
            totalPages: 1,
          },
          correlationId: 'inventory-id',
        }),
      );
    };
    inventory = createServer(inventoryHandler);
    await listen(inventory);

    ollama = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer | string) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        seenOllamaBody = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(ollamaStatus, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            ollamaStatus === 200
              ? { response: JSON.stringify({ productIds: ollamaProductIds }) }
              : { error: 'unavailable' },
          ),
        );
      });
    });
    await listen(ollama);

    const configValues: Record<string, string | number> = {
      INVENTORY_SERVICE_URL: `http://127.0.0.1:${(inventory.address() as AddressInfo).port}`,
      OLLAMA_BASE_URL: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`,
      OLLAMA_MODEL: 'test-model',
      OLLAMA_TIMEOUT_MS: 1000,
      ASSISTANT_PROVIDER: 'ollama',
    };
    const configService = {
      get: (key: string, fallback: unknown) => configValues[key] ?? fallback,
    } as ConfigService;

    const moduleRef = await Test.createTestingModule({
      controllers: [AssistantController],
      providers: [
        AssistantService,
        InventoryCatalogClient,
        OllamaAssistantProvider,
        FallbackAssistantProvider,
        { provide: AppLogger, useFactory: () => new AppLogger('Test') },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(
      new AllExceptionsFilter({ logger: new AppLogger('Test'), isProduction: false }),
    );
    app.useGlobalInterceptors(new ApiResponseInterceptor());
    app.use((req: Request, res: Response, next: NextFunction) => {
      (req as CorrelationRequest).correlationId = 'test-correlation';
      next();
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      new JwtAuthMiddleware(jwt).use(req, res, next);
    });
    await app.init();
  });

  beforeEach(() => {
    ollamaStatus = 200;
    ollamaProductIds = ['p-2', 'not-in-catalog'];
    inventory.removeAllListeners('request');
    inventory.on('request', inventoryHandler);
    seenInventoryUrl = '';
    seenInventoryCorrelation = undefined;
    seenOllamaBody = undefined;
  });

  afterAll(async () => {
    await app?.close();
    await close(inventory);
    await close(ollama);
  });

  it('returns real catalogue products ranked by the local model', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'quiet wireless mouse' })
      .expect(200);

    expect(response.body.data.provider).toBe('ollama');
    expect(response.body.data.degraded).toBe(false);
    expect(response.body.data.products.map((product: CatalogProduct) => product._id)).toEqual([
      'p-2',
    ]);
    expect(response.body.data.products[0]).toMatchObject({
      priceCents: 2499,
      availableQuantity: 12,
    });
    expect(response.body.correlationId).toBe('test-correlation');
    expect(seenInventoryUrl).toContain('active=true');
    expect(seenInventoryUrl).toContain('search=wireless');
    expect(seenInventoryCorrelation).toBe('test-correlation');
    expect(seenOllamaBody?.model).toBe('test-model');
    expect(seenOllamaBody?.format).toBe('json');
  });

  it('requires a JWT', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .send({ message: 'wireless mouse' })
      .expect(401);

    expect(response.body.code).toBe('UNAUTHORIZED');
  });

  it('rejects invalid and unknown request fields', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'x', unexpected: true })
      .expect(400);
  });

  it('falls back to deterministic catalogue matching when Ollama fails', async () => {
    ollamaStatus = 500;

    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'quiet wireless mouse' })
      .expect(200);

    expect(response.body.data.provider).toBe('fallback');
    expect(response.body.data.degraded).toBe(true);
    expect(response.body.data.answer).toContain('Local AI was unavailable');
    expect(response.body.data.products[0]).toMatchObject({ _id: 'p-2', priceCents: 2499 });
  });

  it('returns a 502 envelope when the catalogue is unavailable', async () => {
    inventory.removeAllListeners('request');
    inventory.on('request', (_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ statusCode: 503, message: 'unavailable' }));
    });

    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'wireless mouse' })
      .expect(502);

    expect(response.body.code).toBe('BAD_GATEWAY');
    expect(response.body.data).toBeUndefined();
  });

  it('enforces a deterministic budget even when the model ranks an over-budget product', async () => {
    ollamaProductIds = ['p-1', 'p-2'];

    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'wireless mouse below $30' })
      .expect(200);

    expect(response.body.data.provider).toBe('ollama');
    expect(response.body.data.degraded).toBe(false);
    expect(response.body.data.products.map((product: CatalogProduct) => product._id)).toEqual([
      'p-2',
    ]);
  });

  it('explains an ambiguous currency instead of guessing a conversion', async () => {
    ollamaProductIds = ['p-1'];

    const response = await request(app.getHttpServer())
      .post('/api/v1/assistant/chat')
      .set('authorization', `Bearer ${token()}`)
      .send({ message: 'wireless mouse under 3000' })
      .expect(200);

    expect(response.body.data.products.map((product: CatalogProduct) => product._id)).toEqual([
      'p-1',
    ]);
    expect(response.body.data.answer).toContain('Currency was ambiguous');
  });
});
