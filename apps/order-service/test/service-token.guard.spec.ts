import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ServiceTokenGuard } from '../src/orders/service-token.guard';

const jwt = new JwtService({ secret: 'test-secret' });
const guard = new ServiceTokenGuard(jwt);

function contextWith(authorization?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        header: (name: string) =>
          name.toLowerCase() === 'authorization' ? authorization : undefined,
      }),
    }),
  } as unknown as ExecutionContext;
}

function token(payload: Record<string, unknown>, expiresIn: string | number = '1m'): string {
  return jwt.sign(payload, { expiresIn });
}

function validToken(overrides: Record<string, unknown> = {}): string {
  return token({
    sub: 'payment-service',
    role: 'SERVICE',
    scope: 'orders:payment-attempts',
    ...overrides,
  });
}

function expectUnauthorized(authorization?: string): void {
  expect(() => guard.canActivate(contextWith(authorization))).toThrow(UnauthorizedException);
}

describe('Order ServiceTokenGuard', () => {
  it('accepts the Payment Service token with the required scope', () => {
    expect(guard.canActivate(contextWith(`Bearer ${validToken()}`))).toBe(true);
  });

  it('accepts a scope list containing the required scope', () => {
    const scoped = validToken({ scope: ['something:else', 'orders:payment-attempts'] });
    expect(guard.canActivate(contextWith(`Bearer ${scoped}`))).toBe(true);
  });

  it('rejects a missing bearer token', () => {
    expectUnauthorized();
    expectUnauthorized('Basic abc');
  });

  it('rejects a malformed token', () => {
    expectUnauthorized('Bearer not-a-jwt');
  });

  it('rejects an expired token', () => {
    expectUnauthorized(
      `Bearer ${token({ sub: 'payment-service', role: 'SERVICE', scope: 'orders:payment-attempts' }, -10)}`,
    );
  });

  it('rejects a user role', () => {
    expectUnauthorized(`Bearer ${validToken({ role: 'USER' })}`);
  });

  it('rejects an admin role', () => {
    expectUnauthorized(`Bearer ${validToken({ role: 'ADMIN' })}`);
  });

  it('rejects a different service subject', () => {
    expectUnauthorized(`Bearer ${validToken({ sub: 'inventory-service' })}`);
  });

  it('rejects a missing or wrong scope', () => {
    expectUnauthorized(`Bearer ${validToken({ scope: 'payments:internal' })}`);
    expectUnauthorized(`Bearer ${validToken({ scope: undefined })}`);
  });

  it('rejects the user attempt-authorization token', () => {
    const attemptToken = token({
      sub: 'customer-1',
      scope: 'payment:attempt',
      attemptId: 'attempt-1',
    });
    expectUnauthorized(`Bearer ${attemptToken}`);
  });
});
