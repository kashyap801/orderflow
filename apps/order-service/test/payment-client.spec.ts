import {
  BadGatewayException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { HttpPaymentClient } from '../src/orders/payment-client';

const AUTHORIZATION = 'Bearer caller-token';

function client(
  baseUrl = 'http://payment-service:3003',
  values: Record<string, unknown> = {},
): HttpPaymentClient {
  const config = {
    get: (key: string, fallback?: unknown) => {
      if (key === 'PAYMENT_SERVICE_URL') return baseUrl;
      if (Object.prototype.hasOwnProperty.call(values, key)) return values[key];
      return fallback;
    },
  } as unknown as ConfigService;
  return new HttpPaymentClient(config);
}

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpPaymentClient', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  it('forwards the caller authorization and returns the payment snapshot', async () => {
    fetchMock.mockResolvedValue(
      response(200, {
        data: {
          paymentId: 'pay_1',
          orderId: 'order_1',
          userId: 'user_1',
          amountCents: 2500,
          currency: 'USD',
          status: 'SUCCESS',
        },
      }),
    );

    await expect(client().getPayment('pay_1', AUTHORIZATION)).resolves.toEqual({
      paymentId: 'pay_1',
      orderId: 'order_1',
      userId: 'user_1',
      amountCents: 2500,
      currency: 'USD',
      status: 'SUCCESS',
    });

    expect(fetchMock).toHaveBeenCalledWith('http://payment-service:3003/api/v1/payments/pay_1', {
      headers: { authorization: AUTHORIZATION, accept: 'application/json' },
      signal: expect.any(AbortSignal),
    });
  });

  it('maps 401 responses to UnauthorizedException', async () => {
    fetchMock.mockResolvedValue(response(401, { message: 'Authentication required' }));

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('maps 403 responses to ForbiddenException', async () => {
    fetchMock.mockResolvedValue(response(403, { message: 'Access denied' }));

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('maps 404 responses to NotFoundException', async () => {
    fetchMock.mockResolvedValue(response(404, { message: 'Payment was not found' }));

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('maps 5xx responses to BadGatewayException', async () => {
    fetchMock.mockResolvedValue(response(500, { message: 'boom' }));

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('maps transport failures to ServiceUnavailableException', async () => {
    fetchMock.mockRejectedValue(new Error('connect failed'));

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('maps timeouts to ServiceUnavailableException', async () => {
    const timeoutError = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    fetchMock.mockRejectedValue(timeoutError);

    await expect(client().getPayment('pay_1', AUTHORIZATION)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('rejects invalid configured timeout', () => {
    expect(() => client('http://payment-service:3003', { PAYMENT_STATUS_TIMEOUT_MS: 0 })).toThrow(
      'PAYMENT_STATUS_TIMEOUT_MS must be a positive integer',
    );
  });

  it('rejects a missing bearer token before calling the network', async () => {
    await expect(client().getPayment('pay_1', 'not-a-token')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
