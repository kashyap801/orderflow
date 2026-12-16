import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AbandonPaymentAttemptDto } from './dto';
import type { Payment } from './payment.schema';
import type { PaymentAbandonResult } from './payments.service';
import { PaymentsService } from './payments.service';
import { ServiceTokenGuard } from './service-token.guard';

/**
 * Service-to-service recovery routes. They are not forwarded by the API
 * Gateway, and they reject user/admin bearer tokens outright.
 */
@ApiTags('Internal Payments')
@UseGuards(ServiceTokenGuard)
@Controller('internal/payments')
export class InternalPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('attempts/:attemptId')
  @ApiOperation({ summary: 'Look up the payment intent bound to an Order payment attempt' })
  @ApiOkResponse({ description: 'Payment intent (PENDING or terminal)' })
  findAttempt(@Param('attemptId') attemptId: string): Promise<Payment> {
    return this.payments.findAttempt(attemptId);
  }

  @Post('attempts/:attemptId/abandon')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Abandon a PENDING intent after a verified Order fence' })
  @ApiOkResponse({ description: 'The resulting payment and whether this call transitioned it' })
  abandon(
    @Param('attemptId') attemptId: string,
    @Body() input: AbandonPaymentAttemptDto,
  ): Promise<PaymentAbandonResult> {
    return this.payments.abandon(attemptId, input.fenceId, input.reason);
  }
}
