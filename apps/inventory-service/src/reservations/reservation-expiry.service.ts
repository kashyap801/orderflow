import { Injectable, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger, createId } from '@orderflow/common';
import { hostname } from 'node:os';
import { type ExpiryBatchResult, ReservationsService } from './reservations.service';

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_BACKOFF_MAX_MS = 300_000;

const EMPTY_RESULT: ExpiryBatchResult = { examined: 0, expired: 0, deferred: 0 };

/**
 * Bounded, lease-based expiry scheduler for Inventory reservations.
 *
 * Disabled by default. A deployment opts in with `RESERVATION_EXPIRY_ENABLED=true`.
 * The worker never runs more than one batch at a time and leaves any in-flight
 * claim to expire naturally on shutdown, so another instance can reclaim it.
 */
@Injectable()
export class ReservationExpiryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: AppLogger;

  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private inFlight: Promise<ExpiryBatchResult> | undefined;

  constructor(
    private readonly reservations: ReservationsService,
    private readonly config: ConfigService,
    @Optional() logger?: AppLogger,
  ) {
    this.logger = (logger ?? new AppLogger('OrderFlow')).withContext('ReservationExpiry');
  }

  onModuleInit(): void {
    if (!this.booleanSetting('RESERVATION_EXPIRY_ENABLED', false)) {
      this.logger.log('Disabled; expired reservations stay ACTIVE until a worker runs');
      return;
    }

    const intervalMs = this.integerSetting(
      'RESERVATION_EXPIRY_INTERVAL_MS',
      DEFAULT_INTERVAL_MS,
      1_000,
      3_600_000,
    );

    const run = (): void => {
      void this.runOnce().catch((error: unknown) => {
        this.logger.warn(
          `Expiry batch failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      });
    };

    this.timer = setInterval(run, intervalMs);
    this.timer.unref?.();
    run();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    // Stop scheduling and let the current batch finish so a claimed lease is
    // either committed or handed back instead of being abandoned mid-write.
    const inFlight = this.inFlight;
    if (inFlight === undefined) return;
    await inFlight.then(
      () => undefined,
      () => undefined,
    );
  }

  /** Runs at most one batch; exposed so tests and tooling can be deterministic. */
  async runOnce(): Promise<ExpiryBatchResult> {
    if (this.stopped || this.running) return EMPTY_RESULT;
    if (!this.booleanSetting('RESERVATION_EXPIRY_ENABLED', false)) return EMPTY_RESULT;

    this.running = true;
    const batch = this.runBatch();
    this.inFlight = batch;
    try {
      return await batch;
    } finally {
      this.running = false;
      if (this.inFlight === batch) this.inFlight = undefined;
    }
  }

  private async runBatch(): Promise<ExpiryBatchResult> {
    const result = await this.reservations.expireBatch({
      limit: this.integerSetting('RESERVATION_EXPIRY_BATCH_SIZE', DEFAULT_BATCH_SIZE, 1, 500),
      leaseMs: this.integerSetting(
        'RESERVATION_EXPIRY_LEASE_MS',
        DEFAULT_LEASE_MS,
        1_000,
        3_600_000,
      ),
      backoffMaxMs: this.integerSetting(
        'RESERVATION_EXPIRY_BACKOFF_MAX_MS',
        DEFAULT_BACKOFF_MAX_MS,
        1_000,
        86_400_000,
      ),
      owner: this.owner(),
    });

    if (result.expired > 0) {
      this.logger.log(
        `Expiry batch: examined=${result.examined} expired=${result.expired} deferred=${result.deferred}`,
      );
    }
    return result;
  }

  private owner(): string {
    return `${hostname()}:${process.pid}:${createId()}`;
  }

  private booleanSetting(key: string, defaultValue: boolean): boolean {
    const raw = this.config.get<unknown>(key, defaultValue);
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    throw new Error(`${key} must be a boolean`);
  }

  private integerSetting(key: string, defaultValue: number, min: number, max: number): number {
    const raw = this.config.get<unknown>(key, defaultValue);
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer between ${min} and ${max}`);
    }
    return value;
  }
}
