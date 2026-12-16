import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppLogger } from '@orderflow/common';
import {
  HttpPaymentOrderAuthorizer,
  type CanonicalPaymentIntent,
} from '../src/payments/payment-order-authorizer';

const originalFetch = global.fetch;
const jwt = new JwtService({ secret: 'test-secret' });

const intent: CanonicalPaymentIntent = {
  paymentIntentId: 'payment-1',
  attemptId: 'attempt-1',
  authorizationId: 'auth-1',
  orderId: 'order-1',
  userId: 'customer-1',
  amountCents: 5000,
  currency: 'USD',
  idempotencyKey: 'attempt-key-1',
};

function makeAuthorizer(): HttpPaymentOrderAuthorizer {
  const config = new ConfigService({ ORDER_SERVICE_URL: 'http://order-service:3001' });
  return new HttpPaymentOrderAuthorizer(config, jwt, new AppLogger('Test'));
}

function mockFetch(status: number, body: unknown) {
  const fetchMock = jest.fn(async () => ({
    status,
    json: async () => body,
  }));
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

afterEach(() => {
  global.fetch = originalFetch;
});

describe('HttpPaymentOrderAuthorizer', () => {
  it('maps a GRANTED authorization decision', async () => {
    mockFetch(201, { data: { decision: 'GRANTED' } });
    await expect(makeAuthorizer().authorize(intent)).resolves.toEqual({ outcome: 'GRANTED' });
  });

  it('maps a definitive authorization rejection', async () => {
    mockFetch(410, {
      statusCode: 410,
      code: 'ATTEMPT_EXPIRED',
      message: 'Attempt expired',
    });
    await expect(makeAuthorizer().authorize(intent)).resolves.toMatchObject({
      outcome: 'REJECTED',
    });
  });

  it('treats a 404 or an unexpected decision as retryable, never definitive', async () => {
    mockFetch(404, { statusCode: 404 });
    await expect(makeAuthorizer().authorize(intent)).resolves.toMatchObject({
      outcome: 'RETRYABLE',
    });

    mockFetch(200, { data: { decision: 'PENDING' } });
    await expect(makeAuthorizer().authorize(intent)).resolves.toMatchObject({
      outcome: 'RETRYABLE',
    });
  });

  it('treats transport failures as retryable', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;

    await expect(makeAuthorizer().authorize(intent)).resolves.toMatchObject({
      outcome: 'RETRYABLE',
    });
  });

  it('maps reconciliation decisions without inventing a terminal outcome', async () => {
    mockFetch(200, { data: { decision: 'FENCED', reason: 'WINDOW_EXPIRED' } });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toEqual({
      outcome: 'FENCED',
      reason: 'WINDOW_EXPIRED',
    });

    mockFetch(200, { data: { decision: 'REJECTED' } });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toMatchObject({
      outcome: 'REJECTED',
    });

    mockFetch(200, { data: { decision: 'PENDING' } });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toMatchObject({
      outcome: 'PENDING',
    });

    mockFetch(200, { data: { decision: 'SOMETHING_NEW' } });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toMatchObject({
      outcome: 'UNKNOWN',
    });
  });

  it('treats reconciliation 404 and 5xx as uncertain', async () => {
    mockFetch(404, { statusCode: 404 });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toMatchObject({
      outcome: 'UNKNOWN',
    });

    mockFetch(500, { statusCode: 500 });
    await expect(makeAuthorizer().reconcile(intent)).resolves.toMatchObject({
      outcome: 'UNKNOWN',
    });
  });

  it('accepts only a fence response that echoes the exact attempt and intent', async () => {
    mockFetch(200, {
      data: {
        verified: true,
        fenceId: 'fence-1',
        attemptId: 'attempt-1',
        paymentIntentId: 'payment-1',
      },
    });
    await expect(
      makeAuthorizer().verifyFence({
        attemptId: 'attempt-1',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      }),
    ).resolves.toMatchObject({ verified: true });
  });

  it('rejects a mismatched or stale verified fence response', async () => {
    mockFetch(200, {
      data: {
        verified: true,
        fenceId: 'fence-1',
        attemptId: 'attempt-1',
        paymentIntentId: 'different-payment',
      },
    });
    await expect(
      makeAuthorizer().verifyFence({
        attemptId: 'attempt-1',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      }),
    ).resolves.toMatchObject({ verified: false, retryable: false });
  });

  it('treats an unavailable Order fence check as retryable', async () => {
    mockFetch(503, { statusCode: 503 });
    await expect(
      makeAuthorizer().verifyFence({
        attemptId: 'attempt-1',
        paymentIntentId: 'payment-1',
        fenceId: 'fence-1',
      }),
    ).resolves.toMatchObject({ verified: false, retryable: true });
  });

  it('presents a service bearer token scoped for Order internal routes', async () => {
    const fetchMock = mockFetch(200, { data: { decision: 'GRANTED' } });
    await makeAuthorizer().authorize(intent);

    const call = fetchMock.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string> },
    ];
    const [url, init] = call;
    expect(url).toBe(
      'http://order-service:3001/api/v1/internal/payment-attempts/attempt-1/authorize',
    );
    const authorization = init.headers.authorization ?? '';
    expect(authorization).toMatch(/^Bearer\s+\S+$/);
    const payload = jwt.verify<Record<string, unknown>>(authorization.replace(/^Bearer\s+/i, ''));
    expect(payload.role).toBe('SERVICE');
    expect(payload.scope).toBe('orders:payment-attempts');
  });
});
