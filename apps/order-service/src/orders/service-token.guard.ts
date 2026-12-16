import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

/** Scope the Payment Service presents to Order Service internal routes. */
export const ORDER_PAYMENT_ATTEMPTS_SCOPE = 'orders:payment-attempts';

/** The only service identity allowed to call the internal attempt routes. */
export const PAYMENT_SERVICE_SUBJECT = 'payment-service';

interface ServiceTokenPayload {
  sub?: unknown;
  role?: unknown;
  scope?: unknown;
}

/**
 * Internal payment-attempt routes are service-to-service only. This guard is
 * deliberately separate from `OrderActorGuard`, so a valid user or admin bearer
 * token can never authorize, reconcile or verify an attempt.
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
      payload.sub !== PAYMENT_SERVICE_SUBJECT ||
      !hasScope(payload.scope, ORDER_PAYMENT_ATTEMPTS_SCOPE)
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
