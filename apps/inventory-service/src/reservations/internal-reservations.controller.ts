import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ReleaseReservationDto, ReserveReservationDto } from './reservation.dto';
import type { Reservation } from './reservation.schema';
import { ReservationsService } from './reservations.service';
import { ServiceTokenGuard } from './service-token.guard';

/**
 * Service-to-service reservation routes.
 *
 * Mounted under `internal/` so the API Gateway's `/api/v1/inventory` proxy
 * never forwards them, and guarded so a user/admin token is rejected outright.
 */
@ApiTags('Internal inventory reservations')
@UseGuards(ServiceTokenGuard)
@Controller('internal/inventory/reservations')
export class InternalReservationsController {
  constructor(private readonly reservations: ReservationsService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Atomically reserve stock for every item of one order' })
  @ApiOkResponse({ description: 'The durable reservation' })
  reserve(@Body() input: ReserveReservationDto): Promise<Reservation> {
    return this.reservations.reserve({
      orderId: input.orderId,
      userId: input.userId,
      items: input.items,
      expiresAt: input.expiresAt,
    });
  }

  @Post(':reservationId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm a reservation and consume its reserved stock' })
  @ApiOkResponse({ description: 'The confirmed reservation' })
  confirm(@Param('reservationId') reservationId: string): Promise<Reservation> {
    return this.reservations.confirm(reservationId);
  }

  @Post(':reservationId/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Release an active reservation back to available stock' })
  @ApiOkResponse({ description: 'The released reservation' })
  release(
    @Param('reservationId') reservationId: string,
    @Body() input?: ReleaseReservationDto,
  ): Promise<Reservation> {
    return this.reservations.release(reservationId, input?.reason);
  }
}
