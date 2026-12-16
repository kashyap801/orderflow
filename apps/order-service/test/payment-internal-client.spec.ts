import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { HttpPaymentInternalClient } from '../src/orders/payment-internal-client';

const ATTEMPT_ID = 'attempt-1';

function config(): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      key === 'PAYMENT_SERVICE_URL' ? 'http://payment-service:3003' : defaultValue,
  } as unknown as ConfigService;
}

function client(): HttpPaymentInternalClient {
  return new HttpPaymentInternalClient(config(), new JwtService({ secret: 'test-secret' }));
}

function payment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paymentId: 'payment-1',
    attemptId: ATTEMPT_ID,
    authorizationId: 'authorization-1',
    orderId: 'order-1',
    userId: 'customer-1',
    amountCents: 1500,
    currency: 'USD',
    status: 'PENDING',
    idempotencyKey: 'payment-attempt:order-1:1',
    ...overrides,
  };
}

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpPaymentInternalClient', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('returns a fully validated intent for a FOUND response', async () => {
    fetchMock.mockResolvedValue(response(200, { data: payment(), correlationId: 'correlation-1' }));

    await expect(client().findAttempt(ATTEMPT_ID)).resolves.toEqual({
      state: 'FOUND',
      payment: payment(),
    });
  });

  it('maps 404 to NOT_FOUND', async () => {
    fetchMock.mockResolvedValue(response(404, { message: 'missing' }));

    await expect(client().findAttempt(ATTEMPT_ID)).resolves.toEqual({ state: 'NOT_FOUND' });
  });

  it('maps transport failure and non-200 to UNAVAILABLE', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(client().findAttempt(ATTEMPT_ID)).resolves.toMatchObject({
      state: 'UNAVAILABLE',
    });

    fetchMock.mockResolvedValueOnce(response(503, { message: 'down' }));
    await expect(client().findAttempt(ATTEMPT_ID)).resolves.toMatchObject({
      state: 'UNAVAILABLE',
    });
  });

  it.each([
    ['missing data envelope', { correlationId: 'c' }],
    ['missing identity fields', { data: { paymentId: 'payment-1' } }],
    ['unsupported status', { data: payment({ status: 'UNKNOWN' }) }],
    ['different attempt id', { data: payment({ attemptId: 'attempt-other' }) }],
  ])('rejects a malformed response: %s', async (_name, body) => {
    fetchMock.mockResolvedValue(response(200, body));

    await expect(client().findAttempt(ATTEMPT_ID)).resolves.toMatchObject({
      state: 'UNAVAILABLE',
    });
  });

  it('reports whether an abandon call transitioned the intent', async () => {
    fetchMock.mockResolvedValueOnce(
      response(200, {
        data: { transitioned: true, payment: payment({ status: 'FAILED' }) },
      }),
    );
    await expect(client().abandon(ATTEMPT_ID, 'fence-1')).resolves.toEqual({
      state: 'TRANSITIONED',
      payment: payment({ status: 'FAILED' }),
    });

    fetchMock.mockResolvedValueOnce(
      response(200, {
        data: { transitioned: false, payment: payment({ status: 'SUCCESS' }) },
      }),
    );
    await expect(client().abandon(ATTEMPT_ID, 'fence-1')).resolves.toEqual({
      state: 'TERMINAL',
      payment: payment({ status: 'SUCCESS' }),
    });
  });

  it('keeps an unavailable abandon recoverable instead of assuming failure', async () => {
    fetchMock.mockResolvedValue(response(503, { message: 'down' }));

    await expect(client().abandon(ATTEMPT_ID, 'fence-1')).resolves.toMatchObject({
      state: 'UNAVAILABLE',
    });
  });
});
