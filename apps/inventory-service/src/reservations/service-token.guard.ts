import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

/** Scope the Order Service presents to Inventory internal reservation routes. */
export const INVENTORY_RESERVATIONS_SCOPE = 'inventory:reservations';

/** The only service identity allowed to create confirm or release reservations. */
export const ORDER_SERVICE_SUBJECT = 'order-service';

interface ServiceTokenPayload {
  sub?: unknown;
  role?: unknown;
  scope?: unknown;
}

/**
 * Internal reservation routes are service-to-service only. A valid user or
 * admin bearer token can never reserve, confirm or release stock directly.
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
      payload.sub !== ORDER_SERVICE_SUBJECT ||
      !hasScope(payload.scope, INVENTORY_RESERVATIONS_SCOPE)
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
