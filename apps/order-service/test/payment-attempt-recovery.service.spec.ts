import type { ConfigService } from '@nestjs/config';
import type { PaymentAttemptLifecycleService } from '../src/orders/payment-attempt-lifecycle.service';
import { PaymentAttemptRecoveryService } from '../src/orders/payment-attempt-recovery.service';

const EMPTY = { examined: 0, claimed: 0, paid: 0, terminal: 0, deferred: 0 };

function configWith(values: Record<string, unknown>): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : defaultValue,
  } as unknown as ConfigService;
}

function serviceWith(
  values: Record<string, unknown>,
  recoverBatch: jest.Mock,
  reservationRecoverBatch?: jest.Mock,
): PaymentAttemptRecoveryService {
  return new PaymentAttemptRecoveryService(
    { recoverBatch } as unknown as PaymentAttemptLifecycleService,
    configWith(values),
    { withContext: () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn() }) } as never,
    reservationRecoverBatch ? ({ recoverBatch: reservationRecoverBatch } as never) : undefined,
  );
}

describe('PaymentAttemptRecoveryService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('stays idle when recovery is disabled (the default)', async () => {
    const recoverBatch = jest.fn(async () => EMPTY);
    const service = serviceWith({}, recoverBatch);

    service.onModuleInit();
    await service.runOnce();

    expect(recoverBatch).not.toHaveBeenCalled();
    service.onModuleDestroy();
  });

  it('runs a batch on start and on the configured interval when enabled', async () => {
    jest.useFakeTimers();
    const recoverBatch = jest.fn(async () => EMPTY);
    const service = serviceWith(
      { PAYMENT_RECOVERY_ENABLED: 'true', PAYMENT_RECOVERY_INTERVAL_MS: '1000' },
      recoverBatch,
    );

    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(0);
    expect(recoverBatch).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(recoverBatch).toHaveBeenCalledTimes(2);

    service.onModuleDestroy();
  });

  it('passes the configured lease, batch size and backoff to recovery', async () => {
    const recoverBatch = jest.fn(async () => EMPTY);
    const service = serviceWith(
      {
        PAYMENT_RECOVERY_ENABLED: 'true',
        PAYMENT_RECOVERY_INTERVAL_MS: '1000',
        PAYMENT_RECOVERY_LEASE_MS: '2000',
        PAYMENT_RECOVERY_BATCH_SIZE: '7',
        PAYMENT_RECOVERY_BACKOFF_MAX_MS: '5000',
      },
      recoverBatch,
    );

    await service.runOnce();

    expect(recoverBatch).toHaveBeenCalledTimes(1);
    const call = recoverBatch.mock.calls[0] as unknown as
      [{ owner: string; leaseMs: number; limit: number; backoffMaxMs: number }] | undefined;
    expect(call).toBeDefined();
    if (!call) throw new Error('expected recovery batch call');
    const arg = call[0];
    expect(typeof arg.owner).toBe('string');
    expect(arg.owner.length).toBeGreaterThan(0);
    expect(arg.leaseMs).toBe(2000);
    expect(arg.limit).toBe(7);
    expect(arg.backoffMaxMs).toBe(5000);
  });

  it('never overlaps a previous batch', async () => {
    let release: (() => void) | undefined;
    const recoverBatch = jest.fn(
      () =>
        new Promise<typeof EMPTY>((resolve) => {
          release = () => resolve(EMPTY);
        }),
    );
    const service = serviceWith({ PAYMENT_RECOVERY_ENABLED: 'true' }, recoverBatch);

    const first = service.runOnce();
    const second = service.runOnce();

    expect(recoverBatch).toHaveBeenCalledTimes(1);
    expect(await second).toEqual(EMPTY);

    release?.();
    await first;
  });

  it('rejects an unsafe lease/interval pair so a crash cannot orphan work', () => {
    expect(() =>
      serviceWith(
        {
          PAYMENT_RECOVERY_ENABLED: 'true',
          PAYMENT_RECOVERY_INTERVAL_MS: '1000',
          PAYMENT_RECOVERY_LEASE_MS: '1000',
        },
        jest.fn(async () => EMPTY),
      ),
    ).toThrow('PAYMENT_RECOVERY_LEASE_MS must be greater than PAYMENT_RECOVERY_INTERVAL_MS');
  });

  it('rejects a backoff cap below the lease duration', () => {
    expect(() =>
      serviceWith(
        {
          PAYMENT_RECOVERY_ENABLED: 'true',
          PAYMENT_RECOVERY_INTERVAL_MS: '1000',
          PAYMENT_RECOVERY_LEASE_MS: '2000',
          PAYMENT_RECOVERY_BACKOFF_MAX_MS: '1000',
        },
        jest.fn(async () => EMPTY),
      ),
    ).toThrow('PAYMENT_RECOVERY_BACKOFF_MAX_MS must be at least PAYMENT_RECOVERY_LEASE_MS');
  });

  it('survives a failing scheduled batch', async () => {
    jest.useFakeTimers();
    const recoverBatch = jest.fn(async () => {
      throw new Error('mongo unavailable');
    });
    const service = serviceWith(
      { PAYMENT_RECOVERY_ENABLED: 'true', PAYMENT_RECOVERY_INTERVAL_MS: '1000' },
      recoverBatch,
    );

    service.onModuleInit();
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(1000);
    expect(recoverBatch).toHaveBeenCalledTimes(2);

    service.onModuleDestroy();
  });

  it('runs reservation-sync recovery when explicitly enabled while payment recovery is disabled', async () => {
    const recoverBatch = jest.fn(async () => EMPTY);
    const reservationRecoverBatch = jest.fn(async () => ({
      examined: 0,
      claimed: 0,
      confirmed: 0,
      released: 0,
      deferred: 0,
    }));
    const service = serviceWith(
      { PAYMENT_RECOVERY_ENABLED: 'false', PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED: 'true' },
      recoverBatch,
      reservationRecoverBatch,
    );

    service.onModuleInit();
    await service.runOnce();

    expect(recoverBatch).not.toHaveBeenCalled();
    expect(reservationRecoverBatch).toHaveBeenCalledTimes(1);
    service.onModuleDestroy();
  });

  it('skips reservation-sync recovery when explicitly disabled while payment recovery is enabled', async () => {
    const recoverBatch = jest.fn(async () => EMPTY);
    const reservationRecoverBatch = jest.fn(async () => ({
      examined: 0,
      claimed: 0,
      confirmed: 0,
      released: 0,
      deferred: 0,
    }));
    const service = serviceWith(
      { PAYMENT_RECOVERY_ENABLED: 'true', PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED: 'false' },
      recoverBatch,
      reservationRecoverBatch,
    );

    await service.runOnce();

    expect(recoverBatch).toHaveBeenCalledTimes(1);
    expect(reservationRecoverBatch).not.toHaveBeenCalled();
  });

  it('inherits reservation-sync recovery from payment recovery by default', async () => {
    const recoverBatch = jest.fn(async () => EMPTY);
    const reservationRecoverBatch = jest.fn(async () => ({
      examined: 0,
      claimed: 0,
      confirmed: 0,
      released: 0,
      deferred: 0,
    }));
    const service = serviceWith(
      { PAYMENT_RECOVERY_ENABLED: 'true' },
      recoverBatch,
      reservationRecoverBatch,
    );

    await service.runOnce();
    expect(reservationRecoverBatch).toHaveBeenCalledTimes(1);
  });
});
