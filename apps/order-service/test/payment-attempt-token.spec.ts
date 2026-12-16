import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import { OrderActorGuard } from '../src/orders/order-actor';
import {
  PAYMENT_ATTEMPT_SCOPE,
  PaymentAttemptTokenSigner,
} from '../src/orders/payment-attempt-token';
import type { PaymentAttempt } from '../src/orders/payment-attempt.schema';

const SECRET = 'test-secret';
const jwt = new JwtService({ secret: SECRET });

function configWith(ttl: unknown = 300): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      key === 'PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS' ? ttl : defaultValue,
  } as unknown as ConfigService;
}

function attempt(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  return {
    _id: 'attempt-1',
    attemptId: 'attempt-1',
    orderId: 'order-1',
    userId: 'customer-1',
    attemptNumber: 1,
    idempotencyKey: 'payment-attempt:order-1:1',
    amountCents: 1234,
    currency: 'USD',
    authorizationId: 'authorization-1',
    status: 'PENDING',
    deadlineAt: new Date('2026-12-08T10:15:00.000Z'),
    issuedAt: new Date('2026-12-08T10:00:00.000Z'),
    activeAttemptKey: 'order-1',
    createdAt: new Date('2026-12-08T10:00:00.000Z'),
    updatedAt: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  };
}

interface DecodedPayload {
  scope?: unknown;
  attemptId?: unknown;
  authorizationId?: unknown;
  orderId?: unknown;
  userId?: unknown;
  amountCents?: unknown;
  currency?: unknown;
  idempotencyKey?: unknown;
  sub?: unknown;
  iat?: number;
  exp?: number;
  role?: unknown;
  deadlineAt?: unknown;
}

function decode(token: string): DecodedPayload {
  return jwt.verify<DecodedPayload>(token);
}

describe('PaymentAttemptTokenSigner', () => {
  it('signs the exact claims required by the Payment Service verifier', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const payload = decode(signer.sign(attempt()));

    expect(payload).toMatchObject({
      scope: PAYMENT_ATTEMPT_SCOPE,
      attemptId: 'attempt-1',
      authorizationId: 'authorization-1',
      orderId: 'order-1',
      userId: 'customer-1',
      amountCents: 1234,
      currency: 'USD',
      idempotencyKey: 'payment-attempt:order-1:1',
      sub: 'customer-1',
    });
  });

  it('mirrors the Payment claim validation rules', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const payload = decode(signer.sign(attempt()));

    expect(payload.scope).toBe('payment:attempt');
    expect(typeof payload.attemptId).toBe('string');
    expect((payload.attemptId as string).length).toBeGreaterThan(0);
    expect(typeof payload.authorizationId).toBe('string');
    expect((payload.authorizationId as string).length).toBeGreaterThan(0);
    expect((payload.authorizationId as string).length).toBeLessThanOrEqual(200);
    expect(typeof payload.orderId).toBe('string');
    expect((payload.orderId as string).length).toBeGreaterThan(0);
    expect(typeof payload.userId).toBe('string');
    expect((payload.userId as string).length).toBeGreaterThan(0);
    expect(typeof payload.amountCents).toBe('number');
    expect(Number.isSafeInteger(payload.amountCents)).toBe(true);
    expect(payload.amountCents as number).toBeGreaterThanOrEqual(0);
    expect(payload.currency).toMatch(/^[A-Z]{3}$/);
    expect(typeof payload.idempotencyKey).toBe('string');
    expect((payload.idempotencyKey as string).length).toBeGreaterThan(0);
  });

  it('carries only the attempt scope, not user roles or permissions', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const payload = decode(signer.sign(attempt()));

    expect(payload.role).toBeUndefined();
    expect(Object.keys(payload).sort()).toEqual(
      [
        'amountCents',
        'attemptId',
        'authorizationId',
        'currency',
        'exp',
        'iat',
        'idempotencyKey',
        'orderId',
        'scope',
        'sub',
        'userId',
      ].sort(),
    );
  });

  it('uses the configured TTL instead of the module-level JWT_EXPIRES_IN', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith(45));
    const payload = decode(signer.sign(attempt()));

    expect(payload.exp).toBeDefined();
    expect(payload.iat).toBeDefined();
    expect((payload.exp as number) - (payload.iat as number)).toBe(45);
  });

  it('keeps the authorization identity stable while re-signing', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const first = decode(signer.sign(attempt()));
    const second = decode(signer.sign(attempt()));

    expect(second.authorizationId).toBe(first.authorizationId);
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.amountCents).toBe(first.amountCents);
    expect(second.deadlineAt).toBeUndefined();
  });

  it('stays within the Payment Service 4096-character authorization limit', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const token = signer.sign(
      attempt({
        attemptId: 'a'.repeat(120),
        orderId: 'o'.repeat(120),
        userId: 'u'.repeat(120),
        idempotencyKey: 'k'.repeat(200),
        authorizationId: 'z'.repeat(200),
      }),
    );

    expect(token.length).toBeLessThanOrEqual(4096);
  });

  it('rejects invalid TTL configuration instead of signing an unsafe token', () => {
    for (const ttl of [29, 3601, 0, -1, 1.5, 'abc']) {
      const signer = new PaymentAttemptTokenSigner(jwt, configWith(ttl));
      expect(() => signer.sign(attempt())).toThrow(/PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS/);
    }
  });

  it('cannot be used as a user bearer token on Order routes', () => {
    const signer = new PaymentAttemptTokenSigner(jwt, configWith());
    const token = signer.sign(attempt());
    const guard = new OrderActorGuard(jwt);

    const context = {
      switchToHttp: () => ({
        getRequest: () => ({
          header: () => `Bearer ${token}`,
        }),
      }),
    } as unknown as ExecutionContext;

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
  });
});
