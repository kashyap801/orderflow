import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

/** Internal Inventory reservation API used by the Order Service. */
export const INVENTORY_RESERVATION_CLIENT = Symbol('INVENTORY_RESERVATION_CLIENT');

/** Scope the Order Service presents to Inventory internal reservation routes. */
export const INVENTORY_RESERVATIONS_SCOPE = 'inventory:reservations';

/** Stable service identity for Order-to-Inventory reservation calls. */
export const ORDER_SERVICE_SUBJECT = 'order-service';

const DEFAULT_INVENTORY_SERVICE_URL = 'http://localhost:3002';
const DEFAULT_TIMEOUT_MS = 5000;
const SERVICE_TOKEN_TTL = '1m';

export const RESERVATION_STATUSES = [
  'ACTIVE',
  'EXPIRING',
  'CONFIRMED',
  'RELEASED',
  'EXPIRED',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export interface ReservationItemBinding {
  productId: string;
  quantity: number;
}

/** Fields the Order Service verifies before trusting an Inventory response. */
export interface ReservationRecord {
  reservationId: string;
  orderId: string;
  userId: string;
  items: ReservationItemBinding[];
  status: ReservationStatus;
  expiresAt?: string;
}

/**
 * Expected business outcomes are returned as a union (like the Payment internal
 * client) so callers can distinguish "no reservation" from "Inventory down"
 * without guessing from an exception message.
 */
export type ReservationOutcome =
  | { state: 'OK'; reservation: ReservationRecord }
  | { state: 'NOT_FOUND' }
  | { state: 'REJECTED'; status: number; code: string; message: string }
  | { state: 'UNAVAILABLE'; reason: string };

export interface ReserveStockInput {
  orderId: string;
  userId: string;
  items: readonly ReservationItemBinding[];
}

export interface InventoryReservationClient {
  reserve(input: ReserveStockInput): Promise<ReservationOutcome>;
  confirm(reservationId: string): Promise<ReservationOutcome>;
  release(reservationId: string, reason?: string): Promise<ReservationOutcome>;
}

/**
 * Service-to-service client for the Inventory internal reservation API.
 *
 * The caller never supplies trusted quantities or prices: the Order Service
 * sends only the order id, owner and the persisted item lines it already
 * resolved from Inventory.
 */
@Injectable()
export class HttpInventoryReservationClient implements InventoryReservationClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    config: ConfigService,
    private readonly jwt: JwtService,
  ) {
    this.baseUrl = config
      .get<string>('INVENTORY_SERVICE_URL', DEFAULT_INVENTORY_SERVICE_URL)
      .replace(/\/$/, '');

    const configuredTimeout = config.get<number | string>(
      'INVENTORY_RESERVATION_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
    );
    const timeoutMs =
      typeof configuredTimeout === 'number' ? configuredTimeout : Number(configuredTimeout);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('INVENTORY_RESERVATION_TIMEOUT_MS must be a positive integer');
    }
    this.timeoutMs = timeoutMs;
  }

  async reserve(input: ReserveStockInput): Promise<ReservationOutcome> {
    const response = await this.request('POST', '/api/v1/internal/inventory/reservations', {
      orderId: input.orderId,
      userId: input.userId,
      items: input.items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
      })),
    });

    return this.readResponse(
      response,
      (reservation) =>
        reservation.orderId === input.orderId &&
        reservation.userId === input.userId &&
        sameItems(reservation.items, input.items),
    );
  }

  async confirm(reservationId: string): Promise<ReservationOutcome> {
    const response = await this.request(
      'POST',
      `/api/v1/internal/inventory/reservations/${encodeURIComponent(reservationId)}/confirm`,
      {},
    );
    return this.readResponse(
      response,
      (reservation) => reservation.reservationId === reservationId,
    );
  }

  async release(reservationId: string, reason?: string): Promise<ReservationOutcome> {
    const response = await this.request(
      'POST',
      `/api/v1/internal/inventory/reservations/${encodeURIComponent(reservationId)}/release`,
      reason === undefined ? {} : { reason },
    );
    return this.readResponse(
      response,
      (reservation) => reservation.reservationId === reservationId,
    );
  }

  private async request(
    method: 'POST',
    path: string,
    body: unknown,
  ): Promise<{ status: number; payload: unknown }> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.serviceToken()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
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

  private readResponse(
    response: { status: number; payload: unknown },
    matchesBinding: (reservation: ReservationRecord) => boolean,
  ): ReservationOutcome {
    if (response.status === 404) return { state: 'NOT_FOUND' };

    if (response.status === 400 || response.status === 409) {
      const error = readError(response.payload);
      return {
        state: 'REJECTED',
        status: response.status,
        code: error?.code ?? 'RESERVATION_REJECTED',
        message: error?.message ?? `Inventory rejected the reservation request`,
      };
    }

    if (response.status !== 200) {
      return {
        state: 'UNAVAILABLE',
        reason: `Inventory service returned ${response.status}`,
      };
    }

    const reservation = readReservation(unwrapData(response.payload));
    if (reservation === null || !matchesBinding(reservation)) {
      return {
        state: 'UNAVAILABLE',
        reason: 'Inventory service returned an invalid reservation payload',
      };
    }

    return { state: 'OK', reservation };
  }

  private serviceToken(): string {
    return this.jwt.sign(
      { role: 'SERVICE', scope: INVENTORY_RESERVATIONS_SCOPE },
      { subject: ORDER_SERVICE_SUBJECT, expiresIn: SERVICE_TOKEN_TTL },
    );
  }
}

function unwrapData(payload: unknown): unknown {
  if (!isRecord(payload)) return undefined;
  // The service wraps successful payloads as `{ data, correlationId }`, but a
  // raw reservation document is also accepted in case the interceptor changes.
  return isRecord(payload.data) ? payload.data : payload;
}

function readError(payload: unknown): { code: string; message: string } | null {
  if (!isRecord(payload)) return null;
  const code = typeof payload.code === 'string' && payload.code.length > 0 ? payload.code : null;
  const message =
    typeof payload.message === 'string' && payload.message.length > 0 ? payload.message : null;
  if (code === null) return null;
  return { code, message: message ?? code };
}

function readReservation(value: unknown): ReservationRecord | null {
  if (!isRecord(value)) return null;

  const { reservationId, orderId, userId, items, status, expiresAt } = value;
  if (
    typeof reservationId !== 'string' ||
    reservationId.length === 0 ||
    typeof orderId !== 'string' ||
    orderId.length === 0 ||
    typeof userId !== 'string' ||
    userId.length === 0 ||
    !Array.isArray(items) ||
    items.length === 0 ||
    typeof status !== 'string' ||
    !(RESERVATION_STATUSES as readonly string[]).includes(status)
  ) {
    return null;
  }

  const bindings: ReservationItemBinding[] = [];
  for (const item of items) {
    if (!isRecord(item)) return null;
    if (
      typeof item.productId !== 'string' ||
      item.productId.length === 0 ||
      typeof item.quantity !== 'number' ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1
    ) {
      return null;
    }
    bindings.push({ productId: item.productId, quantity: item.quantity });
  }

  if (expiresAt !== undefined && typeof expiresAt !== 'string') return null;

  return {
    reservationId,
    orderId,
    userId,
    items: bindings,
    status: status as ReservationStatus,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

function sameItems(
  left: readonly ReservationItemBinding[],
  right: readonly ReservationItemBinding[],
): boolean {
  if (left.length !== right.length) return false;
  const sort = (items: readonly ReservationItemBinding[]) =>
    [...items].sort((a, b) => a.productId.localeCompare(b.productId));
  const sortedLeft = sort(left);
  const sortedRight = sort(right);
  return sortedLeft.every((item, index) => {
    const other = sortedRight[index];
    return (
      other !== undefined && item.productId === other.productId && item.quantity === other.quantity
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
