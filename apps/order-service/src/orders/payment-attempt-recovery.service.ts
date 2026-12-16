import { Injectable, type OnModuleDestroy, type OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger, createId } from '@orderflow/common';
import { hostname } from 'node:os';
import {
  OrderReservationSyncService,
  type ReservationRecoveryResult,
} from './order-reservation-sync.service';
import {
  PaymentAttemptLifecycleService,
  type RecoveryBatchResult,
} from './payment-attempt-lifecycle.service';

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_BACKOFF_MAX_MS = 300_000;

/**
 * Bounded, lease-based recovery scheduler for Order payment attempts.
 *
 * Disabled by default. A deployment opts in with `PAYMENT_RECOVERY_ENABLED=true`.
 * The worker never runs more than one batch at a time and shuts down cleanly on
 * the Nest lifecycle hook, leaving any in-flight lease to expire naturally.
 */
@Injectable()
export class PaymentAttemptRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: AppLogger;
  private readonly enabled: boolean;
  private readonly reservationSyncEnabled: boolean;
  private readonly intervalMs: number;
  private readonly leaseMs: number;
  private readonly batchSize: number;
  private readonly backoffMaxMs: number;
  private readonly owner: string;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly attempts: PaymentAttemptLifecycleService,
    config: ConfigService,
    logger: AppLogger,
    @Optional() private readonly reservationSync?: OrderReservationSyncService,
  ) {
    this.logger = logger.withContext('PaymentAttemptRecovery');
    this.enabled = config.get<string>('PAYMENT_RECOVERY_ENABLED', 'false') === 'true';
    const reservationSyncSetting = config.get<string>(
      'PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED',
      'inherit',
    );
    this.reservationSyncEnabled =
      reservationSyncSetting === 'inherit' ? this.enabled : reservationSyncSetting === 'true';
    this.intervalMs = readPositiveInt(
      config.get('PAYMENT_RECOVERY_INTERVAL_MS', DEFAULT_INTERVAL_MS),
      DEFAULT_INTERVAL_MS,
    );
    this.leaseMs = readPositiveInt(
      config.get('PAYMENT_RECOVERY_LEASE_MS', DEFAULT_LEASE_MS),
      DEFAULT_LEASE_MS,
    );
    this.batchSize = readPositiveInt(
      config.get('PAYMENT_RECOVERY_BATCH_SIZE', DEFAULT_BATCH_SIZE),
      DEFAULT_BATCH_SIZE,
    );
    this.backoffMaxMs = readPositiveInt(
      config.get('PAYMENT_RECOVERY_BACKOFF_MAX_MS', DEFAULT_BACKOFF_MAX_MS),
      DEFAULT_BACKOFF_MAX_MS,
    );
    if (this.leaseMs <= this.intervalMs) {
      throw new Error(
        'PAYMENT_RECOVERY_LEASE_MS must be greater than PAYMENT_RECOVERY_INTERVAL_MS',
      );
    }
    if (this.backoffMaxMs < this.leaseMs) {
      throw new Error('PAYMENT_RECOVERY_BACKOFF_MAX_MS must be at least PAYMENT_RECOVERY_LEASE_MS');
    }
    this.owner = `${hostname()}:${process.pid}:${createId()}`;
  }

  onModuleInit(): void {
    if (!this.enabled && !this.reservationSyncEnabled) {
      this.logger.log('Payment/reservation recovery worker disabled');
      return;
    }
    if (!this.enabled && this.reservationSyncEnabled) {
      this.logger.log('Payment attempt recovery disabled; reservation-sync recovery enabled');
    }
    this.logger.log(
      `Payment recovery worker enabled (interval ${this.intervalMs}ms, lease ${this.leaseMs}ms, batch ${this.batchSize}, reservationSync=${this.reservationSyncEnabled})`,
    );
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
    void this.runOnce();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Single bounded batch; never overlaps with itself. */
  async runOnce(): Promise<RecoveryBatchResult & { reservationSync?: ReservationRecoveryResult }> {
    if (this.running) {
      return { examined: 0, claimed: 0, paid: 0, terminal: 0, deferred: 0 };
    }

    this.running = true;
    try {
      const result = this.enabled
        ? await this.attempts.recoverBatch({
            owner: this.owner,
            leaseMs: this.leaseMs,
            limit: this.batchSize,
            backoffMaxMs: this.backoffMaxMs,
          })
        : { examined: 0, claimed: 0, paid: 0, terminal: 0, deferred: 0 };

      const reservationResult =
        this.reservationSyncEnabled && this.reservationSync
          ? await this.reservationSync.recoverBatch({
              owner: this.owner,
              leaseMs: this.leaseMs,
              limit: this.batchSize,
              backoffMaxMs: this.backoffMaxMs,
            })
          : undefined;

      if (this.enabled && result.examined > 0) {
        this.logger.log(
          `Recovery batch: examined=${result.examined} claimed=${result.claimed} paid=${result.paid} terminal=${result.terminal} deferred=${result.deferred}`,
        );
      }
      if (reservationResult && reservationResult.examined > 0) {
        this.logger.log(
          `Reservation sync recovery: examined=${reservationResult.examined} claimed=${reservationResult.claimed} resolved=${reservationResult.resolved} deferred=${reservationResult.deferred}`,
        );
      }

      return { ...result, ...(reservationResult ? { reservationSync: reservationResult } : {}) };
    } catch (error) {
      this.logger.error('Payment attempt recovery batch failed', error);
      return { examined: 0, claimed: 0, paid: 0, terminal: 0, deferred: 0 };
    } finally {
      this.running = false;
    }
  }
}

function readPositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.floor(parsed);
}
