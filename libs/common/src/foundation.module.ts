import {
  Global,
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
  type Provider,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppConfigModule } from './config/app-config.module';
import { DatabaseModule } from './database/database.module';
import { DatabaseService } from './database/database.service';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { IndexReadinessVerifier, type RequiredIndexSpec } from './health/index-readiness';
import { INDEX_READINESS_VERIFIER } from './health/index-readiness.tokens';
import { CorrelationMiddleware } from './http/correlation.middleware';
import { KafkaModule } from './infra/kafka.module';
import { RedisModule } from './infra/redis.module';
import { AppLogger } from './logging/app-logger';

export interface FoundationModuleOptions {
  mongodbUriKey?: string;
  enableMongo?: boolean;
  /** Required MongoDB indexes to verify for readiness. Read-only checks only. */
  requiredIndexes?: readonly RequiredIndexSpec[];
  /** Config key for readiness index-check cache TTL ms (default 30000). */
  indexReadinessCacheTtlMsConfigKey?: string;
}

@Global()
@Module({})
export class FoundationModule implements NestModule {
  static forRoot(options: FoundationModuleOptions): DynamicModule {
    const enableMongo = options.enableMongo ?? options.mongodbUriKey !== undefined;

    if (enableMongo && options.mongodbUriKey === undefined) {
      throw new Error('FoundationModule requires mongodbUriKey when MongoDB is enabled');
    }

    const databaseImports = enableMongo
      ? [DatabaseModule.forRoot(options.mongodbUriKey as string)]
      : [];

    const providers: Provider[] = [
      { provide: AppLogger, useFactory: () => new AppLogger('OrderFlow') },
      CorrelationMiddleware,
      HealthService,
    ];

    if (enableMongo && options.requiredIndexes && options.requiredIndexes.length > 0) {
      providers.push({
        provide: INDEX_READINESS_VERIFIER,
        inject: [DatabaseService, ConfigService],
        useFactory: (database: DatabaseService, config: ConfigService): IndexReadinessVerifier => {
          const ttlKey =
            options.indexReadinessCacheTtlMsConfigKey ?? 'READINESS_INDEX_CACHE_TTL_MS';
          const ttl = config.get<number>(ttlKey, 30000);
          return new IndexReadinessVerifier(
            () => database.getConnection(),
            options.requiredIndexes ?? [],
            typeof ttl === 'number' ? ttl : Number(ttl),
          );
        },
      });
    }

    return {
      module: FoundationModule,
      imports: [AppConfigModule.forRoot(), ...databaseImports, RedisModule, KafkaModule],
      controllers: [HealthController],
      providers,
      exports: [
        AppConfigModule,
        ...(enableMongo ? [DatabaseModule] : []),
        RedisModule,
        KafkaModule,
        AppLogger,
        CorrelationMiddleware,
        HealthService,
        ...(enableMongo && options.requiredIndexes && options.requiredIndexes.length > 0
          ? [INDEX_READINESS_VERIFIER]
          : []),
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }
}
