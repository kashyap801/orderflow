import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { PaymentAttempt } from './payment-attempt.schema';

/** Must match `AttemptAuthorizationVerifier` in the Payment Service. */
export const PAYMENT_ATTEMPT_SCOPE = 'payment:attempt';

export const DEFAULT_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS = 300;
export const MIN_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS = 30;
export const MAX_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS = 3600;

export interface PaymentAttemptTokenClaims {
  scope: typeof PAYMENT_ATTEMPT_SCOPE;
  attemptId: string;
  authorizationId: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
}

/**
 * Signs the short-lived attempt authorization token consumed by the Payment
 * Service. The token carries only the canonical intent; it never carries the
 * user's role, so it cannot be used on user-facing Order routes.
 */
@Injectable()
export class PaymentAttemptTokenSigner {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  sign(attempt: PaymentAttempt): string {
    const claims: PaymentAttemptTokenClaims = {
      scope: PAYMENT_ATTEMPT_SCOPE,
      attemptId: attempt.attemptId,
      authorizationId: attempt.authorizationId,
      orderId: attempt.orderId,
      userId: attempt.userId,
      amountCents: attempt.amountCents,
      currency: attempt.currency,
      idempotencyKey: attempt.idempotencyKey,
    };

    return this.jwt.sign(claims, {
      // Per-call expiry intentionally overrides the module-level JWT_EXPIRES_IN
      // so user bearer tokens keep their existing lifetime.
      expiresIn: this.ttlSeconds(),
      subject: attempt.userId,
    });
  }

  /**
   * Reads the TTL defensively. Startup validation normally catches bad values,
   * but a direct ConfigService or a test double must not produce a token with
   * an unintended lifetime.
   */
  private ttlSeconds(): number {
    const raw = this.config.get<unknown>(
      'PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS',
      DEFAULT_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS,
    );
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (
      !Number.isInteger(value) ||
      value < MIN_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS ||
      value > MAX_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS
    ) {
      throw new Error(
        `PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS must be an integer between ${MIN_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS} and ${MAX_PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS}`,
      );
    }
    return value;
  }
}
