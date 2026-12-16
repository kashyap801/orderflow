import type { Order, PaymentAttemptIssuance } from '../types';

export type OrderPaymentStatus =
  'PENDING' | 'SUCCESS' | 'FAILED' | 'REFUNDED' | 'PARTIALLY_REFUNDED';

export type CheckoutPhase =
  | 'CREATING_ORDER'
  | 'ISSUING_PAYMENT_ATTEMPT'
  | 'PROCESSING_PAYMENT'
  | 'CHECKING_ORDER'
  | 'COMPLETED'
  | 'FAILED';

export type CheckoutUiState =
  | 'PAYMENT_PENDING'
  | 'PAYMENT_PROCESSING'
  | 'PAYMENT_SUCCESS_ORDER_PROCESSING'
  | 'ORDER_CONFIRMED'
  | 'PAYMENT_FAILED'
  | 'ORDER_CANCELLED'
  | 'OUTCOME_UNAVAILABLE';

export interface PaymentResult {
  paymentId: string;
  orderId: string;
  status: string;
  amountCents: number;
  attemptId?: string;
}

export interface PendingCheckout {
  orderId: string;
  userId: string;
  amountCents: number;
  currency?: string;
  attemptId?: string;
  attemptNumber?: number;
  authorizationId?: string;
  idempotencyKey?: string;
  paymentId?: string;
  paymentStatus?: OrderPaymentStatus;
  phase: CheckoutPhase;
  updatedAt: string;
}

export interface CheckoutLine {
  productId: string;
  quantity: number;
}

export interface RequestOptions {
  method?: string;
  body?: string;
}

export type CheckoutRequest = <T>(path: string, options?: RequestOptions) => Promise<T>;

export type CheckoutErrorCode =
  | 'ORDER_CREATE_FAILED'
  | 'ATTEMPT_ISSUE_FAILED'
  | 'PAYMENT_PROCESSING_FAILED'
  | 'PAYMENT_FAILED'
  | 'ORDER_STATUS_CHECK_FAILED';

interface CheckoutErrorOptions {
  cause?: unknown;
  pending?: PendingCheckout;
  paymentId?: string;
  retryable?: boolean;
}

export class CheckoutError extends Error {
  readonly code: CheckoutErrorCode;
  readonly orderId?: string;
  readonly pending?: PendingCheckout;
  readonly paymentId?: string;
  readonly retryable: boolean;

  constructor(message: string, code: CheckoutErrorCode, options: CheckoutErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'CheckoutError';
    this.code = code;
    this.orderId = options.pending?.orderId;
    this.pending = options.pending;
    this.paymentId = options.paymentId;
    this.retryable = options.retryable ?? false;
  }
}

const PAYMENT_TO_ORDER_STATUS: Record<string, OrderPaymentStatus> = {
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
};

export function toOrderPaymentStatus(status: string): OrderPaymentStatus {
  const mapped = PAYMENT_TO_ORDER_STATUS[status];
  if (mapped === undefined) throw new Error(`Unsupported payment status: ${status}`);
  return mapped;
}

export function pendingCheckoutKey(userId: string): string {
  return `orderflow.pendingCheckout.${userId}`;
}

export function loadPendingCheckout(userId: string): PendingCheckout | null {
  if (typeof localStorage === 'undefined') return null;
  const raw = localStorage.getItem(pendingCheckoutKey(userId));
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as PendingCheckout;
    if (typeof value.orderId !== 'string' || typeof value.userId !== 'string') return null;
    return value;
  } catch {
    return null;
  }
}

export function savePendingCheckout(pending: PendingCheckout): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(pendingCheckoutKey(pending.userId), JSON.stringify(pending));
}

export function clearPendingCheckout(userId: string): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.removeItem(pendingCheckoutKey(userId));
}

function nowIso(): string {
  return new Date().toISOString();
}

function withPhase(pending: PendingCheckout, phase: CheckoutPhase): PendingCheckout {
  return { ...pending, phase, updatedAt: nowIso() };
}

export function isTerminalPaymentStatus(status: string): boolean {
  return (
    status === 'SUCCESS' ||
    status === 'FAILED' ||
    status === 'REFUNDED' ||
    status === 'PARTIALLY_REFUNDED'
  );
}

export function isOrderConfirmed(order: Pick<Order, 'status' | 'paymentStatus'>): boolean {
  return (
    order.status === 'CONFIRMED' ||
    order.status === 'PROCESSING' ||
    order.status === 'SHIPPED' ||
    order.status === 'DELIVERED'
  );
}

export function isOrderTerminalFailure(order: Pick<Order, 'status' | 'paymentStatus'>): boolean {
  return (
    order.status === 'CANCELLED' || order.status === 'FAILED' || order.paymentStatus === 'FAILED'
  );
}

export function deriveCheckoutUiState(
  order: Pick<Order, 'status' | 'paymentStatus'>,
): CheckoutUiState {
  if (order.status === 'CANCELLED') return 'ORDER_CANCELLED';
  if (order.paymentStatus === 'FAILED' || order.status === 'FAILED') return 'PAYMENT_FAILED';
  if (order.paymentStatus === 'SUCCESS') {
    if (isOrderConfirmed(order)) return 'ORDER_CONFIRMED';
    return 'PAYMENT_SUCCESS_ORDER_PROCESSING';
  }
  if (order.paymentStatus === 'PENDING') {
    return order.status === 'PENDING' ? 'PAYMENT_PENDING' : 'PAYMENT_PROCESSING';
  }
  if (order.paymentStatus === 'REFUNDED' || order.paymentStatus === 'PARTIALLY_REFUNDED') {
    return isOrderConfirmed(order) ? 'ORDER_CONFIRMED' : 'PAYMENT_SUCCESS_ORDER_PROCESSING';
  }
  return 'OUTCOME_UNAVAILABLE';
}

export interface PollOrderOptions {
  request: CheckoutRequest;
  orderId: string;
  maxAttempts?: number;
  intervalMs?: number;
  shouldStop?: () => boolean;
  onPoll?: (order: Order, attempt: number) => void;
}

export interface PollOrderResult {
  order?: Order;
  timedOut: boolean;
  attempts: number;
}

/**
 * Bounded polling of authoritative order state. A fetch error is reported as a
 * transient unavailable outcome (never as payment failure). Polling stops on
 * terminal UI states, max attempts, or shouldStop.
 */
export async function pollOrderUntilSettled(options: PollOrderOptions): Promise<PollOrderResult> {
  const maxAttempts = options.maxAttempts ?? 6;
  const intervalMs = options.intervalMs ?? 2000;
  let lastOrder: Order | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.shouldStop?.()) return { order: lastOrder, timedOut: false, attempts: attempt - 1 };
    try {
      const order = await options.request<Order>(`/orders/${encodeURIComponent(options.orderId)}`);
      lastOrder = order;
      options.onPoll?.(order, attempt);
      const state = deriveCheckoutUiState(order);
      if (
        state === 'ORDER_CONFIRMED' ||
        state === 'PAYMENT_FAILED' ||
        state === 'ORDER_CANCELLED'
      ) {
        return { order, timedOut: false, attempts: attempt };
      }
      // PAYMENT_SUCCESS_ORDER_PROCESSING is non-terminal for polling? we want to stop when confirmed;
      // but we should keep polling a few times while processing after success.
    } catch {
      // Transient fetch failure: do not treat as payment failure.
    }
    if (attempt < maxAttempts) {
      await sleep(intervalMs, options.shouldStop);
      if (options.shouldStop?.()) return { order: lastOrder, timedOut: false, attempts: attempt };
    }
  }
  return { order: lastOrder, timedOut: true, attempts: maxAttempts };
}

async function sleep(ms: number, shouldStop?: () => boolean): Promise<void> {
  const step = 100;
  let elapsed = 0;
  while (elapsed < ms) {
    if (shouldStop?.()) return;
    const wait = Math.min(step, ms - elapsed);
    await new Promise((resolve) => setTimeout(resolve, wait));
    elapsed += wait;
  }
}

export interface RunCheckoutInput {
  request: CheckoutRequest;
  userId: string;
  lines: CheckoutLine[];
  onStep?: (step: string) => void;
  poll?: { maxAttempts?: number; intervalMs?: number };
}

export interface CheckoutResult {
  orderId: string;
  paymentStatus: OrderPaymentStatus;
  paymentId?: string;
  order?: Order;
  outcome: CheckoutUiState;
}

export async function runCheckout(input: RunCheckoutInput): Promise<CheckoutResult> {
  const { request, userId, lines, onStep } = input;

  onStep?.('Creating orderÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦');
  let order: Order;
  try {
    order = await request<Order>('/orders', {
      method: 'POST',
      body: JSON.stringify({
        userId,
        items: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
      }),
    });
  } catch (cause) {
    throw new CheckoutError(
      `Order could not be created. ${errorText(cause)}`.trim(),
      'ORDER_CREATE_FAILED',
      { cause },
    );
  }

  const pending: PendingCheckout = {
    orderId: order.orderId,
    userId,
    amountCents: order.totalAmount,
    phase: 'CREATING_ORDER',
    updatedAt: nowIso(),
  };
  savePendingCheckout(pending);

  return processCheckoutAttempt({ request, pending, onStep, poll: input.poll, fresh: true });
}

export interface ResumeCheckoutInput {
  request: CheckoutRequest;
  pending: PendingCheckout;
  onStep?: (step: string) => void;
  poll?: { maxAttempts?: number; intervalMs?: number };
}

export async function resumeCheckout(input: ResumeCheckoutInput): Promise<CheckoutResult> {
  return processCheckoutAttempt({ ...input, fresh: false });
}

async function processCheckoutAttempt(input: {
  request: CheckoutRequest;
  pending: PendingCheckout;
  onStep?: (step: string) => void;
  poll?: { maxAttempts?: number; intervalMs?: number };
  fresh?: boolean;
}): Promise<CheckoutResult> {
  const { request, onStep } = input;
  let pending = { ...input.pending, updatedAt: nowIso() };

  // Safe recovery: inspect authoritative order before creating/submitting a new payment.
  // Skip pre-check on a freshly created order (it was just created as PENDING).
  if (!input.fresh) {
    onStep?.('Checking existing order/payment state…');
    const existingOrder = await safeGetOrder(request, pending.orderId);
    if (existingOrder) {
      const state = deriveCheckoutUiState(existingOrder);
      if (state === 'ORDER_CONFIRMED' || state === 'PAYMENT_SUCCESS_ORDER_PROCESSING') {
        let paymentId = pending.paymentId;
        if (!paymentId && pending.attemptId) {
          const pmt = await findExistingAttemptPayment(request, pending);
          if (pmt && pmt.paymentId) paymentId = pmt.paymentId;
        }
        clearPendingCheckout(pending.userId);
        return {
          orderId: pending.orderId,
          paymentStatus: (existingOrder.paymentStatus as OrderPaymentStatus) ?? 'SUCCESS',
          paymentId,
          order: existingOrder,
          outcome: state,
        };
      }
      if (state === 'PAYMENT_FAILED' || state === 'ORDER_CANCELLED') {
        clearPendingCheckout(pending.userId);
        throw new CheckoutError(
          state === 'ORDER_CANCELLED'
            ? `Order ${pending.orderId} was cancelled.`
            : `Payment did not succeed for order ${pending.orderId}. The order was not confirmed.`,
          'PAYMENT_FAILED',
          { pending, retryable: false },
        );
      }
    }
  }
  // If we have an attempt context from a prior timeout, inspect existing payment records
  // for this order before submitting another payment. (Supported endpoint: GET /payments/order/:orderId)
  if (pending.attemptId) {
    const existingPayment = await findExistingAttemptPayment(request, pending);
    if (existingPayment) {
      const paymentStatus = toOrderPaymentStatus(existingPayment.status);
      pending = {
        ...pending,
        paymentId: existingPayment.paymentId,
        paymentStatus,
        phase: 'CHECKING_ORDER',
        updatedAt: nowIso(),
      };
      savePendingCheckout(pending);
      return finalizeAfterPayment({
        request,
        pending,
        payment: existingPayment,
        onStep,
        poll: input.poll,
      });
    }
  }

  onStep?.('Requesting payment attemptÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦');
  pending = withPhase(pending, 'ISSUING_PAYMENT_ATTEMPT');
  savePendingCheckout(pending);
  let attempt: PaymentAttemptIssuance;
  try {
    attempt = await request<PaymentAttemptIssuance>(
      `/orders/${encodeURIComponent(pending.orderId)}/payment-attempts`,
      { method: 'POST', body: '{}' },
    );
  } catch (cause) {
    throw new CheckoutError(
      `Payment attempt could not be created for order ${pending.orderId}. ${errorText(cause)}`.trim(),
      'ATTEMPT_ISSUE_FAILED',
      { cause, pending, retryable: true },
    );
  }

  pending = {
    ...pending,
    amountCents: attempt.amountCents,
    currency: attempt.currency,
    attemptId: attempt.attemptId,
    attemptNumber: attempt.attemptNumber,
    authorizationId: attempt.authorizationId,
    idempotencyKey: attempt.idempotencyKey,
    phase: 'ISSUING_PAYMENT_ATTEMPT',
    updatedAt: nowIso(),
  };
  savePendingCheckout(pending);

  // After attempt issuance, inspect again for an existing terminal payment for this attempt.
  const existingPaymentAfterAttempt = await findExistingAttemptPayment(request, pending);
  if (existingPaymentAfterAttempt && isTerminalPaymentStatus(existingPaymentAfterAttempt.status)) {
    pending = {
      ...pending,
      paymentId: existingPaymentAfterAttempt.paymentId,
      paymentStatus: toOrderPaymentStatus(existingPaymentAfterAttempt.status),
      phase: 'CHECKING_ORDER',
      updatedAt: nowIso(),
    };
    savePendingCheckout(pending);
    return finalizeAfterPayment({
      request,
      pending,
      payment: existingPaymentAfterAttempt,
      onStep,
      poll: input.poll,
    });
  }

  onStep?.('Processing paymentÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦');
  pending = withPhase(pending, 'PROCESSING_PAYMENT');
  savePendingCheckout(pending);
  let payment: PaymentResult;
  try {
    payment = await request<PaymentResult>('/payments/process', {
      method: 'POST',
      body: JSON.stringify({
        orderId: pending.orderId,
        userId: pending.userId,
        amountCents: pending.amountCents,
        idempotencyKey: pending.idempotencyKey,
        attemptId: pending.attemptId,
        attemptAuthorization: attempt.attemptAuthorization,
        simulate: 'SUCCESS',
      }),
    });
  } catch (cause) {
    throw new CheckoutError(
      `Payment could not be completed for order ${pending.orderId}. Do not pay again; retry from this order. ${errorText(cause)}`.trim(),
      'PAYMENT_PROCESSING_FAILED',
      { cause, pending, retryable: true },
    );
  }

  const paymentStatus = toOrderPaymentStatus(payment.status);
  pending = {
    ...pending,
    paymentId: payment.paymentId,
    paymentStatus,
    phase: 'CHECKING_ORDER',
    updatedAt: nowIso(),
  };
  savePendingCheckout(pending);
  return finalizeAfterPayment({ request, pending, payment, onStep, poll: input.poll });
}

async function finalizeAfterPayment(input: {
  request: CheckoutRequest;
  pending: PendingCheckout;
  payment: PaymentResult;
  onStep?: (step: string) => void;
  poll?: { maxAttempts?: number; intervalMs?: number };
}): Promise<CheckoutResult> {
  const { request, pending, payment, onStep } = input;
  const paymentStatus = toOrderPaymentStatus(payment.status);

  onStep?.('Checking order status…');
  const polled = await pollOrderUntilSettled({
    request,
    orderId: pending.orderId,
    maxAttempts: input.poll?.maxAttempts ?? 5,
    intervalMs: input.poll?.intervalMs ?? 1500,
  });
  const order = polled.order;

  if (paymentStatus !== 'SUCCESS') {
    clearPendingCheckout(pending.userId);
    throw new CheckoutError(
      `Payment did not succeed for order ${pending.orderId}. The order was not confirmed.`,
      'PAYMENT_FAILED',
      { pending, paymentId: payment.paymentId, retryable: false },
    );
  }

  // Success is authoritative from payment result; order reconciliation/confirmation may lag.
  const outcome = order ? deriveCheckoutUiState(order) : 'PAYMENT_SUCCESS_ORDER_PROCESSING';
  const finalOutcome =
    outcome === 'PAYMENT_FAILED' || outcome === 'ORDER_CANCELLED'
      ? 'OUTCOME_UNAVAILABLE' // should not happen for successful payment; treat as unavailable/conflict
      : outcome === 'PAYMENT_PENDING' ||
          outcome === 'PAYMENT_PROCESSING' ||
          outcome === 'OUTCOME_UNAVAILABLE'
        ? 'PAYMENT_SUCCESS_ORDER_PROCESSING'
        : outcome;

  clearPendingCheckout(pending.userId);
  return {
    orderId: pending.orderId,
    paymentStatus,
    paymentId: payment.paymentId ?? pending.paymentId,
    order,
    outcome: finalOutcome,
  };
}

async function safeGetOrder(request: CheckoutRequest, orderId: string): Promise<Order | null> {
  try {
    return await request<Order>(`/orders/${encodeURIComponent(orderId)}`);
  } catch {
    return null;
  }
}

async function findExistingAttemptPayment(
  request: CheckoutRequest,
  pending: PendingCheckout,
): Promise<PaymentResult | null> {
  if (!pending.attemptId) return null;
  try {
    const payments = await request<PaymentResult[]>(
      `/payments/order/${encodeURIComponent(pending.orderId)}`,
    );
    const match = payments.find((p) => p.attemptId === pending.attemptId);
    if (!match) return null;
    return match;
  } catch {
    return null; // unknown; caller may proceed with idempotent attempt flow
  }
}

export function isRetryableCheckoutError(error: unknown): boolean {
  return error instanceof CheckoutError && error.retryable && error.pending !== undefined;
}

function errorText(cause: unknown): string {
  if (cause instanceof Error && cause.message.length > 0) return cause.message;
  return '';
}
