import { Transform } from 'class-transformer';
import {
  IsBooleanString,
  IsEnum,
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
