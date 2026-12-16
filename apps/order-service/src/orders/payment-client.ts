import {
  BadGatewayException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const PAYMENT_CLIENT = Symbol('PAYMENT_CLIENT');

export interface PaymentSnapshot {
  paymentId: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  status: string;
}

export interface PaymentClient {
  getPayment(paymentId: string, authorization: string): Promise<PaymentSnapshot>;
}

const DEFAULT_TIMEOUT_MS = 5000;

@Injectable()
export class HttpPaymentClient implements PaymentClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = config
      .get<string>('PAYMENT_SERVICE_URL', 'http://localhost:3003')
      .replace(/\/$/, '');

    const configuredTimeout = config.get<number | string>(
      'PAYMENT_STATUS_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
    );
    const timeoutMs =
      typeof configuredTimeout === 'number' ? configuredTimeout : Number(configuredTimeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('PAYMENT_STATUS_TIMEOUT_MS must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
  }

  async getPayment(paymentId: string, authorization: string): Promise<PaymentSnapshot> {
    if (!/^Bearer\s+\S+$/i.test(authorization.trim())) {
      throw new UnauthorizedException('A bearer token is required');
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { authorization: authorization.trim(), accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new ServiceUnavailableException('Payment service timed out');
      }
      throw new ServiceUnavailableException('Payment service is unavailable');
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new BadGatewayException('Payment service returned an invalid response');
    }

    if (response.status === 401) {
      throw new UnauthorizedException(this.readMessage(payload) ?? 'Authentication required');
    }
    if (response.status === 403) {
      throw new ForbiddenException(this.readMessage(payload) ?? 'Access denied');
    }
    if (response.status === 404) {
      throw new NotFoundException(this.readMessage(payload) ?? 'Payment was not found');
    }
    if (!response.ok) {
      throw new BadGatewayException(this.readMessage(payload) ?? 'Payment service request failed');
    }

    const data = this.unwrap(payload);
    const paymentIdValue = this.readString(data, 'paymentId');
    const orderId = this.readString(data, 'orderId');
    const userId = this.readString(data, 'userId');
    const status = this.readString(data, 'status');
    const currency = this.readString(data, 'currency');
    const amountCents = this.readNumber(data, 'amountCents');
    if (
      paymentIdValue === undefined ||
      orderId === undefined ||
      userId === undefined ||
      status === undefined ||
      currency === undefined ||
      amountCents === undefined
    ) {
      throw new BadGatewayException('Payment service returned an invalid response');
    }

    return { paymentId: paymentIdValue, orderId, userId, amountCents, currency, status };
  }

  private unwrap(payload: unknown): unknown {
    if (typeof payload !== 'object' || payload === null) return payload;
    const record = payload as Record<string, unknown>;
    if (record.data !== undefined && typeof record.data === 'object' && record.data !== null) {
      return record.data;
    }
    return record;
  }

  private readMessage(payload: unknown): string | undefined {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const record = payload as Record<string, unknown>;
    return typeof record.message === 'string' ? record.message : undefined;
  }

  private readString(payload: unknown, key: string): string | undefined {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const value = (payload as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : undefined;
  }

  private readNumber(payload: unknown, key: string): number | undefined {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const value = (payload as Record<string, unknown>)[key];
    return typeof value === 'number' ? value : undefined;
  }
}
