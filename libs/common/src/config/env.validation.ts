import { Transform } from 'class-transformer';
import {
  IsBooleanString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';
import { plainToInstance } from 'class-transformer';

const NODE_ENVIRONMENTS = ['development', 'test', 'production'] as const;
const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'verbose'] as const;
const ASSISTANT_PROVIDERS = ['ollama', 'fallback'] as const;
const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;
const WEAK_JWT_SECRETS = new Set([
  'orderflow-dev-secret-change-me',
  'replace-with-a-long-random-secret',
  'admin',
  'changeme',
  'change-me',
  'dev',
  'development',
  'orderflow',
  'password',
  'secret',
  'test',
]);

function integer(defaultValue: number) {
  return ({ value }: { value: unknown }): number => {
    if (value === undefined || value === null || value === '') return defaultValue;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : Number.NaN;
  };
}

function strictInteger(defaultValue: number) {
  return ({ value }: { value: unknown }): number => {
    if (value === undefined || value === null || value === '') return defaultValue;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : Number.NaN;
  };
}

/**
 * Normalizes a boolean-like environment value (trim + lowercase) and accepts the
 * common forms used by existing env parsing/tests. The stored value is always the
 * literal string `true` or `false`; unknown values are passed through so @IsIn
 * rejects them with a clear validation error.
 */
function normalizeBooleanString({ value }: { value: unknown }): unknown {
  if (typeof value !== 'string') return value;
  const normalized = value.trim().toLowerCase();
  if (['1', 'yes', 'y', 'on', 'true'].includes(normalized)) return 'true';
  if (['0', 'no', 'n', 'off', 'false'].includes(normalized)) return 'false';
  return normalized;
}

export class EnvironmentVariables {
  @IsEnum(NODE_ENVIRONMENTS)
  NODE_ENV: (typeof NODE_ENVIRONMENTS)[number] = 'development';

  @IsOptional()
  @IsEnum(LOG_LEVELS)
  LOG_LEVEL: (typeof LOG_LEVELS)[number] = 'info';

  @Transform(integer(3001))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT = 3001;

  @Transform(integer(3000))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT_API_GATEWAY = 3000;

  @Transform(integer(3001))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT_ORDER_SERVICE = 3001;

  @Transform(integer(3002))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT_INVENTORY_SERVICE = 3002;

  @Transform(integer(3003))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT_PAYMENT_SERVICE = 3003;

  @Transform(integer(3004))
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT_NOTIFICATION_SERVICE = 3004;

  @IsString()
  @MinLength(1)
  CORS_ORIGINS = 'http://localhost:5173';

  @IsOptional()
  @IsString()
  @MinLength(1)
  JWT_SECRET = 'orderflow-dev-secret-change-me';

  @IsOptional()
  @IsString()
  @MinLength(1)
  JWT_EXPIRES_IN = '1h';

  @Transform(integer(10))
  @IsInt()
  @Min(4)
  @Max(15)
  BCRYPT_ROUNDS = 10;

  @IsOptional()
  @IsString()
  @MinLength(1)
  MONGODB_URI_ORDER?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  MONGODB_URI_INVENTORY?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  MONGODB_URI_PAYMENT?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  MONGODB_URI_NOTIFICATION?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  ORDER_SERVICE_URL = 'http://localhost:3001';

  @Transform(strictInteger(5000))
  @IsInt()
  @Min(1)
  PAYMENT_ORDER_TIMEOUT_MS = 5000;

  @Transform(integer(5000))
  @IsInt()
  @Min(100)
  @Max(30000)
  PAYMENT_STATUS_TIMEOUT_MS = 5000;

  @Transform(strictInteger(30000))
  @IsInt()
  @Min(1000)
  @Max(300000)
  READINESS_INDEX_CACHE_TTL_MS = 30000;

  @IsOptional()
  @IsString()
  @MinLength(1)
  INVENTORY_SERVICE_URL = 'http://localhost:3002';

  @IsOptional()
  @IsString()
  @MinLength(1)
  PAYMENT_SERVICE_URL = 'http://localhost:3003';

  @IsOptional()
  @IsString()
  @MinLength(1)
  NOTIFICATION_SERVICE_URL = 'http://localhost:3004';

  @Transform(integer(5000))
  @IsInt()
  @Min(100)
  MONGODB_SERVER_SELECTION_TIMEOUT_MS = 5000;

  @Transform(integer(5))
  @IsInt()
  @Min(0)
  @Max(20)
  MONGODB_MAX_RETRIES = 5;

  @Transform(integer(1000))
  @IsInt()
  @Min(100)
  MONGODB_RETRY_DELAY_MS = 1000;

  @IsOptional()
  @IsBooleanString()
  MONGODB_AUTO_INDEX = 'false';

  @IsOptional()
  @IsBooleanString()
  REDIS_ENABLED = 'false';

  @IsOptional()
  @IsString()
  @MinLength(1)
  REDIS_URL = 'redis://localhost:6379';

  @Transform(integer(300))
  @IsInt()
  @Min(1)
  @Max(86400)
  CACHE_TTL_SECONDS = 300;

  @IsOptional()
  @IsBooleanString()
  KAFKA_ENABLED = 'false';

  @IsOptional()
  @IsString()
  @MinLength(1)
  KAFKA_BROKERS = 'localhost:9092';

  @IsOptional()
  @IsString()
  @MinLength(1)
  KAFKA_CLIENT_ID = 'orderflow';

  @IsOptional()
  @IsString()
  @MinLength(1)
  KAFKA_CONSUMER_GROUP_ID = 'orderflow-notification';

  @IsOptional()
  @IsBooleanString()
  SAGA_ENABLED = 'false';

  @Transform(strictInteger(300))
  @IsInt()
  @Min(30)
  @Max(3600)
  PAYMENT_ATTEMPT_TOKEN_TTL_SECONDS = 300;

  @Transform(integer(3))
  @IsInt()
  @Min(1)
  @Max(10)
  PAYMENT_MAX_ATTEMPTS = 3;

  @Transform(integer(15))
  @IsInt()
  @Min(1)
  PAYMENT_WINDOW_MINUTES = 15;

  @Transform(integer(15))
  @IsInt()
  @Min(1)
  RESERVATION_TTL_MINUTES = 15;

  @Transform(normalizeBooleanString)
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: 'RESERVATION_EXPIRY_ENABLED must be either true or false',
  })
  RESERVATION_EXPIRY_ENABLED = 'false';

  @Transform(strictInteger(60000))
  @IsInt()
  @Min(1000)
  @Max(3600000)
  RESERVATION_EXPIRY_INTERVAL_MS = 60000;

  @Transform(strictInteger(120000))
  @IsInt()
  @Min(1000)
  @Max(3600000)
  RESERVATION_EXPIRY_LEASE_MS = 120000;

  @Transform(strictInteger(25))
  @IsInt()
  @Min(1)
  @Max(500)
  RESERVATION_EXPIRY_BATCH_SIZE = 25;

  @Transform(strictInteger(300000))
  @IsInt()
  @Min(1000)
  @Max(86400000)
  RESERVATION_EXPIRY_BACKOFF_MAX_MS = 300000;

  @Transform(normalizeBooleanString)
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: 'PAYMENT_RECOVERY_ENABLED must be either true or false',
  })
  PAYMENT_RECOVERY_ENABLED = 'false';

  // When 'inherit', reservation-sync recovery follows PAYMENT_RECOVERY_ENABLED (preserves existing behavior).
  @Transform(({ value }: { value: unknown }): string => {
    if (value === undefined || value === null || value === '') return 'inherit';
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'yes', 'y', 'on', 'true'].includes(normalized)) return 'true';
    if (['0', 'no', 'n', 'off', 'false'].includes(normalized)) return 'false';
    if (normalized === 'inherit') return 'inherit';
    return String(value).trim();
  })
  @IsOptional()
  @IsIn(['true', 'false', 'inherit'], {
    message: 'PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED must be true, false, or inherit',
  })
  PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED = 'inherit';

  @Transform(strictInteger(60000))
  @IsInt()
  @Min(1000)
  @Max(3600000)
  PAYMENT_RECOVERY_INTERVAL_MS = 60000;

  @Transform(strictInteger(120000))
  @IsInt()
  @Min(1000)
  @Max(3600000)
  PAYMENT_RECOVERY_LEASE_MS = 120000;

  @Transform(strictInteger(25))
  @IsInt()
  @Min(1)
  @Max(500)
  PAYMENT_RECOVERY_BATCH_SIZE = 25;

  @Transform(strictInteger(300000))
  @IsInt()
  @Min(1000)
  @Max(86400000)
  PAYMENT_RECOVERY_BACKOFF_MAX_MS = 300000;

  @Transform(strictInteger(5000))
  @IsInt()
  @Min(100)
  @Max(60000)
  PAYMENT_RECOVERY_TIMEOUT_MS = 5000;

  @Transform(integer(5000))
  @IsInt()
  @Min(1)
  SAGA_SWEEP_INTERVAL_MS = 5000;

  @Transform(integer(30000))
  @IsInt()
  @Min(1)
  SAGA_LEASE_DURATION_MS = 30000;

  @Transform(strictInteger(3))
  @IsInt()
  @Min(1)
  KAFKA_RETRY_MAX_ATTEMPTS = 3;

  @Transform(integer(1000))
  @IsInt()
  @Min(1)
  KAFKA_RETRY_BASE_DELAY_MS = 1000;

  @IsOptional()
  @IsBooleanString()
  OUTBOX_ENABLED = 'false';

  @Transform(strictInteger(1000))
  @IsInt()
  @Min(1)
  OUTBOX_POLL_INTERVAL_MS = 1000;

  @Transform(strictInteger(50))
  @IsInt()
  @Min(1)
  @Max(1000)
  OUTBOX_BATCH_SIZE = 50;

  @Transform(strictInteger(30000))
  @IsInt()
  @Min(1)
  OUTBOX_LEASE_DURATION_MS = 30000;

  @Transform(strictInteger(60000))
  @IsInt()
  @Min(1)
  OUTBOX_BACKOFF_MAX_MS = 60000;

  @IsOptional()
  @IsEnum(ASSISTANT_PROVIDERS)
  ASSISTANT_PROVIDER: (typeof ASSISTANT_PROVIDERS)[number] = 'ollama';

  @IsOptional()
  @IsString()
  @MinLength(1)
  OLLAMA_BASE_URL = 'http://localhost:11434';

  @IsOptional()
  @IsString()
  @MinLength(1)
  OLLAMA_MODEL = 'qwen2.5:1.5b';

  @Transform(integer(3000))
  @IsInt()
  @Min(100)
  @Max(30000)
  OLLAMA_TIMEOUT_MS = 3000;

  @Transform(integer(3000))
  @IsInt()
  @Min(100)
  @Max(30000)
  ASSISTANT_CATALOG_TIMEOUT_MS = 3000;
}

export function validateEnvironment(raw: Record<string, unknown>): EnvironmentVariables {
  const environment = plainToInstance(EnvironmentVariables, raw, {
    enableImplicitConversion: false,
  });
  const errors = validateSync(environment, { forbidUnknownValues: false });
  const details = errors.flatMap((error) => Object.values(error.constraints ?? {}));

  if (environment.NODE_ENV === 'production' && isWeakProductionJwtSecret(environment.JWT_SECRET)) {
    details.push(
      `JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters and must not be a known default in production`,
    );
  }

  if (environment.SAGA_LEASE_DURATION_MS <= environment.SAGA_SWEEP_INTERVAL_MS) {
    details.push('SAGA_LEASE_DURATION_MS must be greater than SAGA_SWEEP_INTERVAL_MS');
  }

  if (environment.OUTBOX_LEASE_DURATION_MS <= environment.OUTBOX_POLL_INTERVAL_MS) {
    details.push('OUTBOX_LEASE_DURATION_MS must be greater than OUTBOX_POLL_INTERVAL_MS');
  }

  if (environment.PAYMENT_RECOVERY_LEASE_MS <= environment.PAYMENT_RECOVERY_INTERVAL_MS) {
    details.push('PAYMENT_RECOVERY_LEASE_MS must be greater than PAYMENT_RECOVERY_INTERVAL_MS');
  }

  if (environment.PAYMENT_RECOVERY_BACKOFF_MAX_MS < environment.PAYMENT_RECOVERY_LEASE_MS) {
    details.push(
      'PAYMENT_RECOVERY_BACKOFF_MAX_MS must be greater than or equal to PAYMENT_RECOVERY_LEASE_MS',
    );
  }

  if (environment.RESERVATION_EXPIRY_LEASE_MS <= environment.RESERVATION_EXPIRY_INTERVAL_MS) {
    details.push('RESERVATION_EXPIRY_LEASE_MS must be greater than RESERVATION_EXPIRY_INTERVAL_MS');
  }

  if (environment.RESERVATION_EXPIRY_BACKOFF_MAX_MS < environment.RESERVATION_EXPIRY_LEASE_MS) {
    details.push(
      'RESERVATION_EXPIRY_BACKOFF_MAX_MS must be greater than or equal to RESERVATION_EXPIRY_LEASE_MS',
    );
  }

  if (
    environment.ASSISTANT_PROVIDER === 'ollama' &&
    !isSafeOllamaBaseUrl(environment.OLLAMA_BASE_URL)
  ) {
    details.push('OLLAMA_BASE_URL must be a safe http(s) origin without credentials or a path');
  }

  if (details.length > 0) {
    throw new Error(`Invalid environment configuration: ${details.join('; ')}`);
  }

  return environment;
}

function isWeakProductionJwtSecret(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  return (
    normalized.length < MIN_PRODUCTION_JWT_SECRET_LENGTH ||
    WEAK_JWT_SECRETS.has(normalized) ||
    /^(.)\1+$/.test(normalized)
  );
}

function isSafeOllamaBaseUrl(value: string): boolean {
  if (value !== value.trim()) return false;

  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === '' &&
      (url.pathname === '' || url.pathname === '/') &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}
