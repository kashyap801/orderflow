import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

/** Payment Service internal recovery API used by the Order Service. */
export const PAYMENT_INTERNAL_CLIENT = Symbol('PAYMENT_INTERNAL_CLIENT');

/** Scope the Order Service presents to Payment Service internal routes. */
export const PAYMENT_INTERNAL_SCOPE = 'payments:internal';

/** Stable service identity for Order-to-Payment recovery calls. */
export const ORDER_SERVICE_SUBJECT = 'order-service';

const DEFAULT_PAYMENT_SERVICE_URL = 'http://localhost:3003';
const DEFAULT_TIMEOUT_MS = 5000;
const SERVICE_TOKEN_TTL = '1m';

export const PAYMENT_INTENT_STATUSES = [
  'PENDING',
  'SUCCESS',
  'FAILED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
] as const;
export type PaymentIntentStatus = (typeof PAYMENT_INTENT_STATUSES)[number];

/**
 * The subset of a Payment intent that the Order Service can verify. Every
 * field here is compared with the persisted attempt before an intent is
 * trusted or bound.
 */
export interface PaymentIntentSnapshot {
  paymentId: string;
  attemptId: string;
  authorizationId?: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  status: PaymentIntentStatus;
  idempotencyKey: string;
}

export type PaymentIntentLookup =
  | { state: 'FOUND'; payment: PaymentIntentSnapshot }
  | { state: 'NOT_FOUND' }
  | { state: 'UNAVAILABLE'; reason: string };

export type PaymentAbandonOutcome =
  | { state: 'TRANSITIONED'; payment: PaymentIntentSnapshot }
  | { state: 'TERMINAL'; payment: PaymentIntentSnapshot }
  | { state: 'NOT_FOUND' }
  | { state: 'UNAVAILABLE'; reason: string };

export interface PaymentInternalClient {
  findAttempt(attemptId: string): Promise<PaymentIntentLookup>;
  abandon(attemptId: string, fenceId: string, reason?: string): Promise<PaymentAbandonOutcome>;
}

/**
 * Service-to-service client for the Payment internal recovery routes.
 *
 * Expected business outcomes are returned as a discriminated union rather than
 * thrown so recovery can distinguish "no intent" from "Payment unavailable"
 * without guessing. Transport and malformed responses are always UNAVAILABLE.
 */
@Injectable()
export class HttpPaymentInternalClient implements PaymentInternalClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    config: ConfigService,
    private readonly jwt: JwtService,
  ) {
    this.baseUrl = config
      .get<string>('PAYMENT_SERVICE_URL', DEFAULT_PAYMENT_SERVICE_URL)
      .replace(/\/$/, '');

    const configuredTimeout = config.get<number | string>(
      'PAYMENT_RECOVERY_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
    );
    const timeoutMs =
      typeof configuredTimeout === 'number' ? configuredTimeout : Number(configuredTimeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('PAYMENT_RECOVERY_TIMEOUT_MS must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
  }

  async findAttempt(attemptId: string): Promise<PaymentIntentLookup> {
    const response = await this.request(
      'GET',
      `/api/v1/internal/payments/attempts/${encodeURIComponent(attemptId)}`,
    );

    if (response.status === 404) return { state: 'NOT_FOUND' };
    if (response.status !== 200) {
      return { state: 'UNAVAILABLE', reason: `Payment service returned ${response.status}` };
    }

    const payment = readPaymentIntent(unwrapData(response.payload));
    if (payment === null || payment.attemptId !== attemptId) {
      return { state: 'UNAVAILABLE', reason: 'Payment service returned an invalid intent' };
    }
    return { state: 'FOUND', payment };
  }

  async abandon(
    attemptId: string,
    fenceId: string,
    reason?: string,
  ): Promise<PaymentAbandonOutcome> {
    const body = reason === undefined ? { fenceId } : { fenceId, reason };
    const response = await this.request(
      'POST',
      `/api/v1/internal/payments/attempts/${encodeURIComponent(attemptId)}/abandon`,
      body,
    );

    if (response.status === 404) return { state: 'NOT_FOUND' };
    if (response.status !== 200) {
      return { state: 'UNAVAILABLE', reason: `Payment service returned ${response.status}` };
    }

    const data = unwrapData(response.payload);
    if (data === null || typeof data.transitioned !== 'boolean') {
      return { state: 'UNAVAILABLE', reason: 'Payment service returned an invalid abandon result' };
    }

    const payment = readPaymentIntent(data.payment);
    if (payment === null || payment.attemptId !== attemptId) {
      return { state: 'UNAVAILABLE', reason: 'Payment service returned an invalid intent' };
    }

    return data.transitioned ? { state: 'TRANSITIONED', payment } : { state: 'TERMINAL', payment };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; payload: unknown }> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.serviceToken()}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { status: 0, payload: undefined };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    return { status: response.status, payload };
  }

  private serviceToken(): string {
    return this.jwt.sign(
      { role: 'SERVICE', scope: PAYMENT_INTERNAL_SCOPE },
      { subject: ORDER_SERVICE_SUBJECT, expiresIn: SERVICE_TOKEN_TTL },
    );
  }
}

function unwrapData(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  const data = payload.data;
  return isRecord(data) ? data : null;
}

function readPaymentIntent(value: unknown): PaymentIntentSnapshot | null {
  if (!isRecord(value)) return null;

  const {
    paymentId,
    attemptId,
    authorizationId,
    orderId,
    userId,
    amountCents,
    currency,
    status,
    idempotencyKey,
  } = value;

  if (
    typeof paymentId !== 'string' ||
    paymentId.length === 0 ||
    typeof attemptId !== 'string' ||
    attemptId.length === 0 ||
    typeof orderId !== 'string' ||
    orderId.length === 0 ||
    typeof userId !== 'string' ||
    userId.length === 0 ||
    typeof amountCents !== 'number' ||
    !Number.isSafeInteger(amountCents) ||
    amountCents < 0 ||
    typeof currency !== 'string' ||
    currency.length === 0 ||
    typeof idempotencyKey !== 'string' ||
    idempotencyKey.length === 0 ||
    typeof status !== 'string' ||
    !(PAYMENT_INTENT_STATUSES as readonly string[]).includes(status)
  ) {
    return null;
  }

  if (authorizationId !== undefined && typeof authorizationId !== 'string') {
    return null;
  }

  return {
    paymentId,
    attemptId,
    ...(authorizationId === undefined ? {} : { authorizationId }),
    orderId,
    userId,
    amountCents,
    currency,
    status: status as PaymentIntentStatus,
    idempotencyKey,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
