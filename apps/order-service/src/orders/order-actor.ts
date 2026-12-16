import {
  createParamDecorator,
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

export type OrderRole = 'USER' | 'ADMIN';

export interface OrderActor {
  userId: string;
  role: OrderRole;
}

interface OrderActorJwtPayload {
  sub: string;
  role: string;
}

type ActorRequest = Request & { orderActor?: OrderActor };

/**
 * Verifies the bearer token directly in the order service. The gateway also
 * verifies it, but re-checking here means the service never trusts identity
 * headers that a caller could spoof on the directly exposed service port.
 */
@Injectable()
export class OrderActorGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<ActorRequest>();
    const authorization = request.header('authorization');
    const token =
      authorization !== undefined && /^Bearer\s+\S+$/i.test(authorization.trim())
        ? authorization.trim().replace(/^Bearer\s+/i, '')
        : undefined;

    if (token === undefined) {
      throw new UnauthorizedException('Bearer token required');
    }

    let payload: OrderActorJwtPayload;
    try {
      payload = this.jwt.verify<OrderActorJwtPayload>(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    if (
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      (payload.role !== 'USER' && payload.role !== 'ADMIN')
    ) {
      throw new UnauthorizedException('Invalid token payload');
    }

    request.orderActor = { userId: payload.sub, role: payload.role };
    return true;
  }
}

export const Actor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): OrderActor => {
    const request = context.switchToHttp().getRequest<ActorRequest>();
    if (request.orderActor === undefined) {
      throw new UnauthorizedException('Authenticated user context required');
    }
    return request.orderActor;
  },
);
