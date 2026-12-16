import {
  CheckoutError,
  clearPendingCheckout,
  deriveCheckoutUiState,
  loadPendingCheckout,
  pollOrderUntilSettled,
  resumeCheckout,
  runCheckout,
  savePendingCheckout,
  toOrderPaymentStatus,
  type CheckoutRequest,
  type PendingCheckout,
  type RequestOptions,
} from '../src/checkout/checkout-flow';
import type { Order } from '../src/types';

type Handler = (options?: RequestOptions) => unknown;
interface Call {
  path: string;
  method: string;
  body: unknown;
}

function fakeApi(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const request: CheckoutRequest = async <T>(
    path: string,
    options?: RequestOptions,
  ): Promise<T> => {
    const method = options?.method ?? 'GET';
    const body = options?.body === undefined ? undefined : (JSON.parse(options.body) as unknown);
    calls.push({ path, method, body });
    const handler = handlers[`${method} ${path}`];
    if (handler === undefined) throw new Error(`Unexpected request: ${method} ${path}`);
    return (await handler(options)) as T;
  };
  return { request, calls };
}

async function failure(promise: Promise<unknown>): Promise<CheckoutError> {
  try {
    await promise;
  } catch (error) {
    return error as CheckoutError;
  }
  throw new Error('Expected checkout to fail');
}

const order = {
  orderId: 'order-1',
  totalAmount: 3998,
  status: 'PENDING',
  paymentStatus: 'PENDING',
} as unknown as Order;
const lines = [{ productId: 'product-1', quantity: 2 }];
const attempt = {
  attemptId: 'attempt-1',
  attemptNumber: 1,
  authorizationId: 'auth-1',
  attemptAuthorization: 'token-1',
  orderId: 'order-1',
  userId: 'user-1',
  amountCents: 3998,
  currency: 'USD',
  idempotencyKey: 'payment-attempt:order-1:1',
  deadlineAt: '2026-12-15T00:00:00.000Z',
  status: 'PENDING',
  created: true,
};

function installStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => void store.clear(),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  return storage;
}

describe('checkout payment-attempt flow', () => {
  beforeEach(() => {
    installStorage().clear();
  });

  it('maps supported payment statuses and rejects unknown values', () => {
    expect(toOrderPaymentStatus('PENDING')).toBe('PENDING');
    expect(toOrderPaymentStatus('SUCCESS')).toBe('SUCCESS');
    expect(toOrderPaymentStatus('FAILED')).toBe('FAILED');
    expect(toOrderPaymentStatus('REFUNDED')).toBe('REFUNDED');
    expect(toOrderPaymentStatus('PARTIALLY_REFUNDED')).toBe('PARTIALLY_REFUNDED');
    expect(() => toOrderPaymentStatus('CAPTURED')).toThrow('Unsupported payment status');
  });

  it('derives UI states including payment-success/order-processing', () => {
    expect(deriveCheckoutUiState({ status: 'PENDING', paymentStatus: 'PENDING' } as Order)).toBe(
      'PAYMENT_PENDING',
    );
    expect(deriveCheckoutUiState({ status: 'CONFIRMED', paymentStatus: 'PENDING' } as Order)).toBe(
      'PAYMENT_PROCESSING',
    );
    expect(deriveCheckoutUiState({ status: 'PENDING', paymentStatus: 'SUCCESS' } as Order)).toBe(
      'PAYMENT_SUCCESS_ORDER_PROCESSING',
    );
    expect(deriveCheckoutUiState({ status: 'CONFIRMED', paymentStatus: 'SUCCESS' } as Order)).toBe(
      'ORDER_CONFIRMED',
    );
    expect(deriveCheckoutUiState({ status: 'PENDING', paymentStatus: 'FAILED' } as Order)).toBe(
      'PAYMENT_FAILED',
    );
    expect(deriveCheckoutUiState({ status: 'CANCELLED', paymentStatus: 'PENDING' } as Order)).toBe(
      'ORDER_CANCELLED',
    );
  });

  it('runs checkout via order -> payment attempt -> payment process and polls authoritative order', async () => {
    const steps: string[] = [];
    const { request, calls } = fakeApi({
      'POST /orders': () => order,
      'POST /orders/order-1/payment-attempts': () => attempt,
      'POST /payments/process': () => ({
        paymentId: 'payment-1',
        orderId: 'order-1',
        status: 'SUCCESS',
        amountCents: 3998,
        attemptId: 'attempt-1',
      }),
      'GET /orders/order-1': () => ({ ...order, paymentStatus: 'SUCCESS', status: 'CONFIRMED' }),
    });

    const result = await runCheckout({
      request,
      userId: 'user-1',
      lines,
      onStep: (s) => steps.push(s),
      poll: { maxAttempts: 1, intervalMs: 1 },
    });

    expect(result.orderId).toBe('order-1');
    expect(result.paymentStatus).toBe('SUCCESS');
    expect(result.paymentId).toBe('payment-1');
    expect(result.outcome).toBe('ORDER_CONFIRMED');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /orders',
      'POST /orders/order-1/payment-attempts',
      'GET /payments/order/order-1', // reconcile: no existing payment for this attempt
      'POST /payments/process',
      'GET /orders/order-1', // poll/finalize
    ]);
    // No pre-attempt order GET on fresh checkout (order was just created as PENDING).
    expect(calls[3]?.body).toMatchObject({
      orderId: 'order-1',
      userId: 'user-1',
      amountCents: 3998,
      idempotencyKey: 'payment-attempt:order-1:1',
      attemptId: 'attempt-1',
      attemptAuthorization: 'token-1',
      simulate: 'SUCCESS',
    });
    expect(loadPendingCheckout('user-1')).toBeNull();
  });

  it('shows payment success while order confirmation is still pending (no duplicate payment)', async () => {
    let gets = 0;
    const { request, calls } = fakeApi({
      'POST /orders': () => order,
      'POST /orders/order-1/payment-attempts': () => attempt,
      'GET /payments/order/order-1': () => [],
      'POST /payments/process': () => ({
        paymentId: 'payment-1',
        orderId: 'order-1',
        status: 'SUCCESS',
        amountCents: 3998,
        attemptId: 'attempt-1',
      }),
      'GET /orders/order-1': () => {
        gets += 1;
        return gets < 3
          ? { ...order, paymentStatus: 'SUCCESS', status: 'PENDING' }
          : { ...order, paymentStatus: 'SUCCESS', status: 'CONFIRMED' };
      },
    });

    const result = await runCheckout({
      request,
      userId: 'user-1',
      lines,
      poll: { maxAttempts: 5, intervalMs: 1 },
    });
    expect(['ORDER_CONFIRMED', 'PAYMENT_SUCCESS_ORDER_PROCESSING']).toContain(result.outcome);
    // authoritative state reached confirmed during bounded poll in this scenario
    if (result.outcome !== 'ORDER_CONFIRMED') throw new Error('expected confirmed');
    expect(calls.filter((c) => c.path === '/payments/process')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/orders' && c.method === 'POST')).toHaveLength(1);
  });

  it('keeps pending checkout when payment request times out and retries safely without new order', async () => {
    const first = fakeApi({
      'POST /orders': () => order,
      'GET /orders/order-1': () => ({ ...order, paymentStatus: 'PENDING', status: 'PENDING' }),
      'POST /orders/order-1/payment-attempts': () => attempt,
      'POST /payments/process': () => {
        throw new Error('network timeout');
      },
    });

    const err = await failure(
      runCheckout({
        request: first.request,
        userId: 'user-1',
        lines,
        poll: { maxAttempts: 1, intervalMs: 1 },
      }),
    );
    expect(err.code).toBe('PAYMENT_PROCESSING_FAILED');
    expect(err.retryable).toBe(true);
    expect(err.pending).toMatchObject({
      orderId: 'order-1',
      attemptId: 'attempt-1',
      phase: 'PROCESSING_PAYMENT',
    });

    const retry = fakeApi({
      'GET /orders/order-1': () => ({ ...order, paymentStatus: 'PENDING', status: 'PENDING' }),
      'GET /payments/order/order-1': () => [], // no recorded payment yet
      'POST /orders/order-1/payment-attempts': () => ({ ...attempt, created: false }),
      'POST /payments/process': () => ({
        paymentId: 'payment-1',
        orderId: 'order-1',
        status: 'SUCCESS',
        amountCents: 3998,
        attemptId: 'attempt-1',
      }),
    });

    const result = await resumeCheckout({
      request: retry.request,
      pending: err.pending as PendingCheckout,
      poll: { maxAttempts: 1, intervalMs: 1 },
    });
    expect(result.paymentStatus).toBe('SUCCESS');
    expect(retry.calls.some((c) => c.path === '/orders' && c.method === 'POST')).toBe(false);
    expect(retry.calls.filter((c) => c.path === '/payments/process')).toHaveLength(1);
  });

  it('reconciles after timeout by detecting existing successful payment for same attempt (no duplicate submit)', async () => {
    const pending: PendingCheckout = {
      orderId: 'order-1',
      userId: 'user-1',
      amountCents: 3998,
      attemptId: 'attempt-1',
      idempotencyKey: 'payment-attempt:order-1:1',
      phase: 'PROCESSING_PAYMENT',
      updatedAt: new Date().toISOString(),
    };
    const { request, calls } = fakeApi({
      'GET /orders/order-1': () => ({ ...order, paymentStatus: 'SUCCESS', status: 'PENDING' }),
      'GET /payments/order/order-1': () => [
        {
          paymentId: 'payment-1',
          orderId: 'order-1',
          status: 'SUCCESS',
          amountCents: 3998,
          attemptId: 'attempt-1',
        },
      ],
    });

    const result = await resumeCheckout({
      request,
      pending,
      poll: { maxAttempts: 1, intervalMs: 1 },
    });
    expect(result.orderId).toBe('order-1');
    expect(result.paymentStatus).toBe('SUCCESS');
    expect(result.paymentId).toBe('payment-1');
    expect(calls.some((c) => c.path === '/payments/process')).toBe(false);
    expect(calls.some((c) => c.path === '/orders/order-1/payment-attempts')).toBe(false);
  });

  it('treats definitive payment failure as terminal and clears pending checkout', async () => {
    const { request } = fakeApi({
      'POST /orders': () => order,
      'POST /orders/order-1/payment-attempts': () => attempt,
      'GET /payments/order/order-1': () => [],
      'POST /payments/process': () => ({
        paymentId: 'payment-1',
        orderId: 'order-1',
        status: 'FAILED',
        amountCents: 3998,
        attemptId: 'attempt-1',
      }),
    });

    const err = await failure(
      runCheckout({ request, userId: 'user-1', lines, poll: { maxAttempts: 1, intervalMs: 1 } }),
    );
    expect(err.code).toBe('PAYMENT_FAILED');
    expect(err.retryable).toBe(false);
    expect(loadPendingCheckout('user-1')).toBeNull();
  });

  it('returns payment-success/order-processing when payment succeeded but confirmation lags (no false confirm)', async () => {
    const { request, calls } = fakeApi({
      'POST /orders': () => order,
      'POST /orders/order-1/payment-attempts': () => attempt,
      'GET /payments/order/order-1': () => [],
      'POST /payments/process': () => ({
        paymentId: 'payment-1',
        orderId: 'order-1',
        status: 'SUCCESS',
        amountCents: 3998,
        attemptId: 'attempt-1',
      }),
      'GET /orders/order-1': () => ({ ...order, paymentStatus: 'SUCCESS', status: 'PENDING' }),
    });

    const result = await runCheckout({
      request,
      userId: 'user-1',
      lines,
      poll: { maxAttempts: 2, intervalMs: 1 },
    });
    expect(result.paymentStatus).toBe('SUCCESS');
    expect(result.outcome).toBe('PAYMENT_SUCCESS_ORDER_PROCESSING');
    expect(calls.filter((c) => c.path === '/payments/process')).toHaveLength(1);
  });

  it('does not start a new payment when order is already cancelled on resume', async () => {
    const pending: PendingCheckout = {
      orderId: 'order-1',
      userId: 'user-1',
      amountCents: 3998,
      attemptId: 'attempt-1',
      idempotencyKey: 'payment-attempt:order-1:1',
      phase: 'PROCESSING_PAYMENT',
      updatedAt: new Date().toISOString(),
    };
    const { request, calls } = fakeApi({
      'GET /orders/order-1': () => ({ ...order, status: 'CANCELLED', paymentStatus: 'PENDING' }),
    });
    const err = await failure(
      resumeCheckout({ request, pending, poll: { maxAttempts: 1, intervalMs: 1 } }),
    );
    expect(err.code).toBe('PAYMENT_FAILED');
    expect(err.message).toMatch(/cancelled/i);
    expect(calls.some((c) => c.path === '/payments/process')).toBe(false);
  });
  it('bounded polling stops on terminal state and tolerates transient fetch errors', async () => {
    let n = 0;
    const request: CheckoutRequest = async <T>(path: string): Promise<T> => {
      if (path !== '/orders/order-1') throw new Error('unexpected');
      n += 1;
      if (n === 1) throw new Error('temporary network');
      if (n < 3) return { ...order, paymentStatus: 'SUCCESS', status: 'PENDING' } as unknown as T;
      return { ...order, paymentStatus: 'SUCCESS', status: 'CONFIRMED' } as unknown as T;
    };

    const result = await pollOrderUntilSettled({
      request,
      orderId: 'order-1',
      maxAttempts: 5,
      intervalMs: 1,
    });
    expect(result.timedOut).toBe(false);
    expect(result.order?.status).toBe('CONFIRMED');
    expect(result.attempts).toBe(3);
  });

  it('refresh recovery: loads and clears persisted pending checkout (no token stored)', () => {
    const pending: PendingCheckout = {
      orderId: 'order-1',
      userId: 'user-1',
      amountCents: 3998,
      attemptId: 'attempt-1',
      idempotencyKey: 'payment-attempt:order-1:1',
      phase: 'PROCESSING_PAYMENT',
      updatedAt: new Date().toISOString(),
    };
    savePendingCheckout(pending);
    const loaded = loadPendingCheckout('user-1');
    expect(loaded?.orderId).toBe('order-1');
    expect((loaded as unknown as Record<string, unknown>).attemptAuthorization).toBeUndefined();
    clearPendingCheckout('user-1');
    expect(loadPendingCheckout('user-1')).toBeNull();
  });
});
