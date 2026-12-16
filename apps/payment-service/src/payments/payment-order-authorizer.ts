import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppLogger } from '@orderflow/common';

export const PAYMENT_ORDER_AUTHORIZER = Symbol('PAYMENT_ORDER_AUTHORIZER');

/** Scope the payment service presents to Order Service internal routes. */
export const ORDER_PAYMENT_ATTEMPTS_SCOPE = 'orders:payment-attempts';

const DEFAULT_ORDER_SERVICE_URL = 'http://localhost:3001';
const DEFAULT_TIMEOUT_MS = 5000;
const SERVICE_TOKEN_TTL = '1m';

export interface CanonicalPaymentIntent {
  paymentIntentId: string;
  attemptId: string;
  authorizationId: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
}

/**
 * The Order Service answer to an authorization request. Only GRANTED permits a
 * capture; REJECTED is a definitive, verified business rejection. RETRYABLE
 * covers timeouts, transport failures, 5xx, 404 and unexpected responses and
 * must leave the intent PENDING.
 */
export type AuthorizeOutcome =
  | { outcome: 'GRANTED' }
  | { outcome: 'REJECTED'; reason?: string }
  | { outcome: 'RETRYABLE'; reason?: string };

/**
 * The authoritative Order-side view used when a local token has expired or an
 * authorization response was lost. Only FENCED and REJECTED are terminal.
 */
export type ReconcileOutcome =
  | { outcome: 'GRANTED' }
  | { outcome: 'FENCED'; reason?: string }
  | { outcome: 'REJECTED'; reason?: string }
  | { outcome: 'PENDING'; reason?: string }
  | { outcome: 'UNKNOWN'; reason?: string }
  | { outcome: 'SUCCEEDED'; reason?: string }
  | { outcome: 'CONFLICT'; reason?: string };

export interface FenceVerificationInput {
  attemptId: string;
  paymentIntentId: string;
  fenceId: string;
}

export type FenceVerification =
  { verified: true; reason?: string } | { verified: false; retryable: boolean; reason?: string };

export interface PaymentOrderAuthorizer {
  authorize(intent: CanonicalPaymentIntent): Promise<AuthorizeOutcome>;
  reconcile(intent: CanonicalPaymentIntent): Promise<ReconcileOutcome>;
  verifyFence(input: FenceVerificationInput): Promise<FenceVerification>;
}

interface InternalResponse {
  status: number;
  data: Record<string, unknown> | undefined;
}

@Injectable()
export class HttpPaymentOrderAuthorizer implements PaymentOrderAuthorizer {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly logger: AppLogger;

  constructor(
    config: ConfigService,
    private readonly jwt: JwtService,
    logger: AppLogger,
  ) {
    this.baseUrl = config
      .get<string>('ORDER_SERVICE_URL', DEFAULT_ORDER_SERVICE_URL)
      .replace(/\/$/, '');
    // ConfigService does not coerce values. Environment validation normally
    // supplies a number, but a directly supplied string must not reach
    // AbortSignal.timeout(): an invalid value fails startup instead of turning
    // every Order call into a silent retryable transport failure.
    const configuredTimeout = config.get<number | string>(
      'PAYMENT_ORDER_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
    );
    const timeoutMs =
      typeof configuredTimeout === 'number' ? configuredTimeout : Number(configuredTimeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('PAYMENT_ORDER_TIMEOUT_MS must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
    this.logger = logger.withContext('PaymentOrderAuthorizer');
  }

  async authorize(intent: CanonicalPaymentIntent): Promise<AuthorizeOutcome> {
    const response = await this.post(
      `/api/v1/internal/payment-attempts/${encodeURIComponent(intent.attemptId)}/authorize`,
      intent,
    );

    if (response.status === 200 || response.status === 201) {
      const decision = readString(response.data, 'decision');
      if (decision === 'GRANTED') return { outcome: 'GRANTED' };
      if (decision === 'REJECTED' || decision === 'FENCED') {
        return { outcome: 'REJECTED', ...reasonOf(response.data) };
      }
      // PENDING/UNKNOWN or an unrecognised decision is not proof of failure.
      return { outcome: 'RETRYABLE', ...reasonOf(response.data) };
    }

    if (response.status === 409 || response.status === 410 || response.status === 422) {
      return { outcome: 'REJECTED', ...reasonOf(response.data) };
    }

    return { outcome: 'RETRYABLE', ...reasonOf(response.data) };
  }

  async reconcile(intent: CanonicalPaymentIntent): Promise<ReconcileOutcome> {
    const response = await this.post(
      `/api/v1/internal/payment-attempts/${encodeURIComponent(intent.attemptId)}/reconcile`,
      intent,
    );

    if (response.status === 200 || response.status === 201) {
      const decision = readString(response.data, 'decision');
      switch (decision) {
        case 'GRANTED':
          return { outcome: 'GRANTED' };
        case 'FENCED':
          return { outcome: 'FENCED', ...reasonOf(response.data) };
        case 'REJECTED':
          return { outcome: 'REJECTED', ...reasonOf(response.data) };
        case 'PENDING':
          return { outcome: 'PENDING', ...reasonOf(response.data) };
        case 'SUCCEEDED':
          return { outcome: 'SUCCEEDED', ...reasonOf(response.data) };
        case 'CONFLICT':
          return { outcome: 'CONFLICT', ...reasonOf(response.data) };
        default:
          return { outcome: 'UNKNOWN', ...reasonOf(response.data) };
      }
    }

    if (response.status === 409) return { outcome: 'CONFLICT', ...reasonOf(response.data) };
    if (response.status === 410 || response.status === 422) {
      return { outcome: 'REJECTED', ...reasonOf(response.data) };
    }

    // 404, 5xx, transport failures and auth misconfiguration are all uncertain.
    return { outcome: 'UNKNOWN', ...reasonOf(response.data) };
  }

  async verifyFence(input: FenceVerificationInput): Promise<FenceVerification> {
    const response = await this.post(
      `/api/v1/internal/payment-attempts/${encodeURIComponent(input.attemptId)}/fence/verify`,
      { paymentIntentId: input.paymentIntentId, fenceId: input.fenceId },
    );

    if (response.status === 200 || response.status === 201) {
      const data = response.data;
      if (data === undefined) {
        return { verified: false, retryable: true, reason: 'EMPTY_FENCE_RESPONSE' };
      }
      if (data.verified !== true) {
        return {
          verified: false,
          retryable: data.retryable === true,
          ...reasonOf(data),
        };
      }
      // A verified flag is only trusted when the fence echoes exactly this
      // attempt and payment intent. Anything else is stale or mismatched.
      if (
        data.fenceId !== input.fenceId ||
        data.attemptId !== input.attemptId ||
        data.paymentIntentId !== input.paymentIntentId
      ) {
        this.logger.warn(
          `Rejected fence ${input.fenceId}: Order response did not echo the requested attempt/intent`,
        );
        return { verified: false, retryable: false, reason: 'MISMATCHED_FENCE' };
      }
      return { verified: true, ...reasonOf(data) };
    }

    if (response.status === 409 || response.status === 422) {
      return { verified: false, retryable: false, ...reasonOf(response.data) };
    }

    return { verified: false, retryable: true, ...reasonOf(response.data) };
  }

  private async post(path: string, body: unknown): Promise<InternalResponse> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.serviceToken()}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      this.logger.warn(
        `Order Service call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return { status: 0, data: undefined };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }

    return { status: response.status, data: unwrap(payload) };
  }

  private serviceToken(): string {
    return this.jwt.sign(
      { role: 'SERVICE', scope: ORDER_PAYMENT_ATTEMPTS_SCOPE },
      { subject: 'payment-service', expiresIn: SERVICE_TOKEN_TTL },
    );
  }
}

function unwrap(payload: unknown): Record<string, unknown> | undefined {
  if (!isRecord(payload)) return undefined;
  const data = payload.data;
  return isRecord(data) ? data : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(data: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = data?.[key];
  return typeof value === 'string' ? value : undefined;
}

function reasonOf(data: Record<string, unknown> | undefined): { reason?: string } {
  const reason = readString(data, 'reason');
  return reason === undefined ? {} : { reason };
}
