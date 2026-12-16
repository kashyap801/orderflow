import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

/**
 * Scope carried by the short-lived token the Order Service issues when it
 * authorizes a payment attempt. The token proves the canonical intent and is
 * deliberately separate from the user's bearer token.
 */
export const PAYMENT_ATTEMPT_SCOPE = 'payment:attempt';

/** Mirrors the schema limits so a malformed claim never reaches Mongoose. */
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_AUTHORIZATION_ID_LENGTH = 200;

export interface AttemptAuthorizationClaims {
  attemptId: string;
  authorizationId: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
}

export type AttemptAuthorizationResult =
  | { status: 'VALID'; claims: AttemptAuthorizationClaims }
  | { status: 'EXPIRED'; claims: AttemptAuthorizationClaims };

interface AttemptAuthorizationPayload {
  scope?: unknown;
  attemptId?: unknown;
  authorizationId?: unknown;
  orderId?: unknown;
  userId?: unknown;
  amountCents?: unknown;
  currency?: unknown;
  idempotencyKey?: unknown;
}

/**
 * Verifies attempt authorization tokens locally with the shared JWT secret.
 * Expiry is reported separately instead of throwing: an expired token never
 * fails an existing PENDING intent, it only forces reconciliation with the
 * Order Service. A missing or invalid token is still rejected outright.
 */
@Injectable()
export class AttemptAuthorizationVerifier {
  constructor(private readonly jwt: JwtService) {}

  verify(token: string): AttemptAuthorizationResult {
    let payload: AttemptAuthorizationPayload;
    let expired = false;

    try {
      payload = this.jwt.verify<AttemptAuthorizationPayload>(token);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TokenExpiredError') {
        throw new UnauthorizedException('Invalid attempt authorization token');
      }
      expired = true;
      try {
        // Re-verify with the same signature and claim checks but ignore expiry.
        // Decoding alone would not prove the Order Service signed the token.
        payload = this.jwt.verify<AttemptAuthorizationPayload>(token, {
          ignoreExpiration: true,
        });
      } catch {
        throw new UnauthorizedException('Invalid attempt authorization token');
      }
    }

    const claims = toClaims(payload);
    return expired ? { status: 'EXPIRED', claims } : { status: 'VALID', claims };
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function toClaims(payload: AttemptAuthorizationPayload): AttemptAuthorizationClaims {
  if (
    payload.scope !== PAYMENT_ATTEMPT_SCOPE ||
    !isNonEmptyString(payload.attemptId) ||
    !isNonEmptyString(payload.authorizationId) ||
    payload.authorizationId.length > MAX_AUTHORIZATION_ID_LENGTH ||
    !isNonEmptyString(payload.orderId) ||
    !isNonEmptyString(payload.userId) ||
    typeof payload.amountCents !== 'number' ||
    !Number.isSafeInteger(payload.amountCents) ||
    payload.amountCents < 0 ||
    !isNonEmptyString(payload.currency) ||
    !CURRENCY_PATTERN.test(payload.currency) ||
    !isNonEmptyString(payload.idempotencyKey)
  ) {
    throw new UnauthorizedException('Invalid attempt authorization token');
  }

  return {
    attemptId: payload.attemptId,
    authorizationId: payload.authorizationId,
    orderId: payload.orderId,
    userId: payload.userId,
    amountCents: payload.amountCents,
    currency: payload.currency,
    idempotencyKey: payload.idempotencyKey,
  };
}
