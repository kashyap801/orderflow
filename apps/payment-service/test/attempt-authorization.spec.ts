import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AttemptAuthorizationVerifier } from '../src/payments/attempt-authorization';

const jwt = new JwtService({ secret: 'test-secret' });
const verifier = new AttemptAuthorizationVerifier(jwt);

const claims = {
  attemptId: 'attempt-1',
  authorizationId: 'auth-1',
  orderId: 'order-1',
  userId: 'customer-1',
  amountCents: 5000,
  currency: 'USD',
  idempotencyKey: 'attempt-key-1',
};

function token(overrides: Record<string, unknown> = {}, expiresIn = '5m'): string {
  return jwt.sign({ scope: 'payment:attempt', ...claims, ...overrides }, { expiresIn });
}

describe('AttemptAuthorizationVerifier claim validation', () => {
  it('accepts canonical claims', () => {
    expect(verifier.verify(token())).toEqual({
      status: 'VALID',
      claims,
    });
  });

  it.each([
    ['currency longer than the schema limit', { currency: 'EUROPE' }],
    ['lowercase currency', { currency: 'usd' }],
    ['non-alphabetic currency', { currency: 'U5D' }],
    ['authorizationId longer than the schema limit', { authorizationId: 'a'.repeat(201) }],
  ])('rejects %s with a controlled authentication error', (_label, overrides) => {
    expect(() => verifier.verify(token(overrides))).toThrow(UnauthorizedException);
  });

  it('still reports a valid but expired token as EXPIRED for reconciliation', () => {
    expect(verifier.verify(token({}, '-1s'))).toEqual({ status: 'EXPIRED', claims });
  });
});
