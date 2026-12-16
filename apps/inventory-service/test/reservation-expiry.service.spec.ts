import { ConfigService } from '@nestjs/config';
import { AppLogger } from '@orderflow/common';
import { ReservationExpiryService } from '../src/reservations/reservation-expiry.service';
import type {
  ExpiryBatchResult,
  ReservationsService,
} from '../src/reservations/reservations.service';

const EMPTY: ExpiryBatchResult = { examined: 0, expired: 0, deferred: 0 };

function fakeConfig(values: Record<string, unknown>): ConfigService {
  return {
    get(key: string, fallback?: unknown) {
      return values[key] ?? fallback;
    },
  } as unknown as ConfigService;
}

function fakeReservations(result: ExpiryBatchResult = EMPTY) {
  return {
    expireBatch: jest.fn(async () => result),
  } as unknown as ReservationsService & { expireBatch: jest.Mock };
}

describe('ReservationExpiryService', () => {
  it('does nothing while disabled', async () => {
    const reservations = fakeReservations();
    const service = new ReservationExpiryService(
      reservations,
      fakeConfig({}),
      new AppLogger('Test'),
    );

    service.onModuleInit();

    await expect(service.runOnce()).resolves.toEqual(EMPTY);
    expect(reservations.expireBatch).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('runs a bounded, configured batch when enabled', async () => {
    const reservations = fakeReservations({ examined: 2, expired: 1, deferred: 1 });
    const service = new ReservationExpiryService(
      reservations,
      fakeConfig({
        RESERVATION_EXPIRY_ENABLED: 'true',
        RESERVATION_EXPIRY_BATCH_SIZE: 10,
        RESERVATION_EXPIRY_LEASE_MS: 5_000,
        RESERVATION_EXPIRY_BACKOFF_MAX_MS: 60_000,
      }),
      new AppLogger('Test'),
    );

    await expect(service.runOnce()).resolves.toEqual({
      examined: 2,
      expired: 1,
      deferred: 1,
    });

    expect(reservations.expireBatch).toHaveBeenCalledTimes(1);
    expect(reservations.expireBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: 10,
        leaseMs: 5_000,
        backoffMaxMs: 60_000,
        owner: expect.any(String),
      }),
    );
  });

  it('waits for an in-flight batch before shutting down', async () => {
    let resolveBatch: ((result: ExpiryBatchResult) => void) | undefined;
    const pending = new Promise<ExpiryBatchResult>((resolve) => {
      resolveBatch = resolve;
    });
    const reservations = {
      expireBatch: jest.fn(() => pending),
    } as unknown as ReservationsService;

    const service = new ReservationExpiryService(
      reservations,
      fakeConfig({ RESERVATION_EXPIRY_ENABLED: 'true' }),
      new AppLogger('Test'),
    );

    const running = service.runOnce();
    const shutdown = service.onModuleDestroy();

    resolveBatch?.({ examined: 1, expired: 1, deferred: 0 });

    await expect(running).resolves.toEqual({ examined: 1, expired: 1, deferred: 0 });
    await expect(shutdown).resolves.toBeUndefined();
  });

  it('rejects invalid settings instead of silently clamping them', async () => {
    const service = new ReservationExpiryService(
      fakeReservations(),
      fakeConfig({
        RESERVATION_EXPIRY_ENABLED: 'true',
        RESERVATION_EXPIRY_BATCH_SIZE: 'not-a-number',
      }),
      new AppLogger('Test'),
    );

    await expect(service.runOnce()).rejects.toThrow(
      /RESERVATION_EXPIRY_BATCH_SIZE must be an integer/,
    );
  });
});
