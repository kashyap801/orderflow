import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { HttpInventoryReservationClient } from '../src/orders/inventory-reservation-client';

function config(values: Record<string, unknown> = {}): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

function client(values: Record<string, unknown> = {}): HttpInventoryReservationClient {
  return new HttpInventoryReservationClient(
    config({ INVENTORY_SERVICE_URL: 'http://inventory:3002', ...values }),
    new JwtService({ secret: 'test-secret' }),
  );
}

function response(status: number, body: unknown): Response {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpInventoryReservationClient', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('sends a service token with order-service subject and inventory scope', async () => {
    fetchMock.mockResolvedValue(
      response(200, {
        data: {
          reservationId: 'r-1',
          orderId: 'order-1',
          userId: 'user-1',
          items: [{ productId: 'p-1', quantity: 2 }],
          status: 'ACTIVE',
        },
      }),
    );

    const result = await client().reserve({
      orderId: 'order-1',
      userId: 'user-1',
      items: [{ productId: 'p-1', quantity: 2 }],
    });

    expect(result.state).toBe('OK');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const token = String((init.headers as Record<string, string>).authorization).replace(
      /^Bearer /,
      '',
    );
    const payload = new JwtService({ secret: 'test-secret' }).verify(token) as Record<
      string,
      unknown
    >;
    expect(payload.sub).toBe('order-service');
    expect(payload.role).toBe('SERVICE');
    expect(payload.scope).toBe('inventory:reservations');
  });

  it('rejects a reservation response that does not match the requested binding', async () => {
    fetchMock.mockResolvedValue(
      response(200, {
        data: {
          reservationId: 'r-1',
          orderId: 'other-order',
          userId: 'user-1',
          items: [{ productId: 'p-1', quantity: 2 }],
          status: 'ACTIVE',
        },
      }),
    );

    const result = await client().reserve({
      orderId: 'order-1',
      userId: 'user-1',
      items: [{ productId: 'p-1', quantity: 2 }],
    });

    expect(result).toEqual({
      state: 'UNAVAILABLE',
      reason: 'Inventory service returned an invalid reservation payload',
    });
  });

  it('returns a structured rejection for insufficient stock', async () => {
    fetchMock.mockResolvedValue(
      response(409, {
        statusCode: 409,
        code: 'INSUFFICIENT_STOCK',
        message: 'Insufficient available stock for: p-1',
      }),
    );

    const result = await client().reserve({
      orderId: 'order-1',
      userId: 'user-1',
      items: [{ productId: 'p-1', quantity: 2 }],
    });

    expect(result).toEqual({
      state: 'REJECTED',
      status: 409,
      code: 'INSUFFICIENT_STOCK',
      message: 'Insufficient available stock for: p-1',
    });
  });

  it('returns UNAVAILABLE on timeout/network failure without throwing', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));

    const result = await client().confirm('reservation-1');

    expect(result).toEqual({ state: 'UNAVAILABLE', reason: expect.any(String) });
  });
});
