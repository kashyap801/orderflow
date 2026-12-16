import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

/** Scope required on service tokens calling Payment Service internal routes. */
export const PAYMENTS_INTERNAL_SCOPE = 'payments:internal';

interface ServiceTokenPayload {
  sub?: unknown;
  role?: unknown;
  scope?: unknown;
}

/**
 * Internal routes are service-to-service only. A user or admin bearer token must
 * never be able to abandon or inspect an attempt through these paths.
 */
@Injectable()
export class ServiceTokenGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const authorization = request.header('authorization');
    const token =
      authorization !== undefined && /^Bearer\s+\S+$/i.test(authorization.trim())
        ? authorization.trim().replace(/^Bearer\s+/i, '')
        : undefined;

    if (token === undefined) {
      throw new UnauthorizedException('Service bearer token required');
    }

    let payload: ServiceTokenPayload;
    try {
      payload = this.jwt.verify<ServiceTokenPayload>(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired service token');
    }

    if (
      payload.role !== 'SERVICE' ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      !hasScope(payload.scope, PAYMENTS_INTERNAL_SCOPE)
    ) {
      throw new UnauthorizedException('Invalid service token payload');
    }

    return true;
  }
}

function hasScope(scope: unknown, required: string): boolean {
  if (typeof scope === 'string') return scope.split(/\s+/).includes(required);
  if (Array.isArray(scope)) return scope.includes(required);
  return false;
}
