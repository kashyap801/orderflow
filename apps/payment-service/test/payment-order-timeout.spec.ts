import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppLogger, validateEnvironment } from '@orderflow/common';
import {
  HttpPaymentOrderAuthorizer,
  type CanonicalPaymentIntent,
} from '../src/payments/payment-order-authorizer';

const validEnvironment = {
  NODE_ENV: 'test',
  MONGODB_URI_PAYMENT: 'mongodb://localhost:27017/payment_test',
};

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

const jwt = new JwtService({ secret: 'test-secret' });

describe('PAYMENT_ORDER_TIMEOUT_MS configuration', () => {
  it('defaults to a numeric 5000', () => {
    expect(validateEnvironment(validEnvironment).PAYMENT_ORDER_TIMEOUT_MS).toBe(5000);
  });

  it('converts an environment-provided string to a number', () => {
    const environment = validateEnvironment({
      ...validEnvironment,
      PAYMENT_ORDER_TIMEOUT_MS: '5000',
    });

    expect(environment.PAYMENT_ORDER_TIMEOUT_MS).toBe(5000);
  });

  it.each(['0', '-1', '1.5', 'not-a-number'])('rejects invalid value %s', (value) => {
    expect(() =>
      validateEnvironment({ ...validEnvironment, PAYMENT_ORDER_TIMEOUT_MS: value }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('passes a configured string setting to AbortSignal.timeout as a number', async () => {
    const environment = validateEnvironment({
      ...validEnvironment,
      PAYMENT_ORDER_TIMEOUT_MS: '7500',
    });
    const authorizer = new HttpPaymentOrderAuthorizer(
      new ConfigService(environment),
      jwt,
      new AppLogger('Test'),
    );
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      status: 200,
      json: async () => ({ data: { decision: 'GRANTED' } }),
    } as Response);

    try {
      await expect(authorizer.authorize(intent)).resolves.toEqual({ outcome: 'GRANTED' });
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(timeoutSpy.mock.calls[0]?.[0]).toBe(7500);
      expect(typeof timeoutSpy.mock.calls[0]?.[0]).toBe('number');
    } finally {
      timeoutSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('fails clearly when an uncoerced invalid timeout reaches the authorizer', () => {
    const config = new ConfigService({ PAYMENT_ORDER_TIMEOUT_MS: 'not-a-number' });

    expect(() => new HttpPaymentOrderAuthorizer(config, jwt, new AppLogger('Test'))).toThrow(
      /PAYMENT_ORDER_TIMEOUT_MS must be a positive integer/,
    );
  });
});
