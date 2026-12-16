import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../database/database.service';
import { KafkaService } from '../infra/kafka.service';
import { RedisService } from '../infra/redis.service';
import { AppLogger } from '../logging/app-logger';
import type { IndexReadinessSnapshot } from './index-readiness';
import { INDEX_READINESS_VERIFIER } from './index-readiness.tokens';

export type DependencyStatus = 'up' | 'down';

export interface DependencyHealth {
  status: DependencyStatus;
  latencyMs?: number;
  error?: string;
  checkedAt?: string;
  cacheAgeMs?: number;
  details?: unknown;
}

export interface HealthChecks {
  mongodb?: DependencyHealth;
  mongodbIndexes?: DependencyHealth;
  redis: DependencyHealth;
  kafka: DependencyHealth;
}

export interface LivenessResult {
  status: 'ok';
  uptimeSeconds: number;
  timestamp: string;
}

export interface ReadinessResult {
  status: 'ok' | 'error';
  uptimeSeconds: number;
  timestamp: string;
  checks: HealthChecks;
}

interface IndexVerifierLike {
  getSnapshot(): Promise<IndexReadinessSnapshot>;
}

@Injectable()
export class HealthService {
  private readonly logger: AppLogger;

  constructor(
    private readonly redis: RedisService,
    private readonly kafka: KafkaService,
    private readonly config: ConfigService,
    logger: AppLogger,
    @Optional() private readonly database?: DatabaseService,
    @Optional()
    @Inject(INDEX_READINESS_VERIFIER)
    private readonly indexVerifier?: IndexVerifierLike,
  ) {
    this.logger = logger.withContext('Health');
  }

  getLiveness(): LivenessResult {
    return { status: 'ok', uptimeSeconds: this.uptime(), timestamp: new Date().toISOString() };
  }

  async getReadiness(): Promise<ReadinessResult> {
    const checks: HealthChecks = {
      redis: await this.checkRedis(),
      kafka: await this.checkKafka(),
    };

    if (this.database !== undefined) {
      checks.mongodb = await this.checkMongo();
      if (this.indexVerifier) {
        checks.mongodbIndexes = await this.checkMongoIndexes(checks.mongodb.status === 'up');
      }
    }

    const status = Object.values(checks).every((check) => check.status === 'up') ? 'ok' : 'error';
    return { status, uptimeSeconds: this.uptime(), timestamp: new Date().toISOString(), checks };
  }

  private async checkMongo(): Promise<DependencyHealth> {
    const started = Date.now();
    try {
      const ready = (await this.database?.isReady()) ?? false;
      return ready
        ? { status: 'up', latencyMs: Date.now() - started }
        : { status: 'down', error: 'not connected' };
    } catch (error) {
      this.logger.error('MongoDB readiness check failed', error);
      return { status: 'down', error: this.message(error) };
    }
  }

  private async checkMongoIndexes(mongoUp: boolean): Promise<DependencyHealth> {
    if (!mongoUp) {
      return { status: 'down', error: 'MongoDB is not ready for index verification' };
    }
    const started = Date.now();
    try {
      const snapshot = (await this.indexVerifier?.getSnapshot()) ?? {
        status: 'error' as const,
        checks: [],
        error: 'Index verifier unavailable',
      };
      return {
        status: snapshot.status === 'ok' ? 'up' : 'down',
        latencyMs: Date.now() - started,
        ...(snapshot.error ? { error: snapshot.error } : {}),
        ...(snapshot.checkedAt ? { checkedAt: snapshot.checkedAt } : {}),
        ...(snapshot.cacheAgeMs !== undefined ? { cacheAgeMs: snapshot.cacheAgeMs } : {}),
        details: { status: snapshot.status, checks: snapshot.checks },
      };
    } catch (error) {
      this.logger.error('MongoDB index readiness check failed', error);
      return { status: 'down', error: this.message(error) };
    }
  }

  private async checkRedis(): Promise<DependencyHealth> {
    const enabled = this.config.get<string>('REDIS_ENABLED', 'false') === 'true';
    if (!enabled) return { status: 'up' };

    try {
      return (await this.redis.isReady())
        ? { status: 'up' }
        : { status: 'down', error: 'not connected' };
    } catch (error) {
      this.logger.error('Redis readiness check failed', error);
      return { status: 'down', error: this.message(error) };
    }
  }

  private async checkKafka(): Promise<DependencyHealth> {
    const enabled = this.config.get<string>('KAFKA_ENABLED', 'false') === 'true';
    if (!enabled) return { status: 'up' };

    try {
      return (await this.kafka.isReady())
        ? { status: 'up' }
        : { status: 'down', error: 'not connected' };
    } catch (error) {
      this.logger.error('Kafka readiness check failed', error);
      return { status: 'down', error: this.message(error) };
    }
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private uptime(): number {
    return Math.floor(process.uptime());
  }
}
