import { Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Actor, type OrderActor, OrderActorGuard } from './order-actor';
import { PaymentAttemptsService, type PaymentAttemptIssuance } from './payment-attempts.service';

@ApiTags('Payment attempts')
@UseGuards(OrderActorGuard)
@Controller('orders')
export class PaymentAttemptsController {
  constructor(private readonly attempts: PaymentAttemptsService) {}

  @Post(':orderId/payment-attempts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Issue or reuse the active payment attempt and return a short-lived attempt authorization token',
  })
  @ApiOkResponse({
    description:
      'Attempt issued or reused. `created` distinguishes a new attempt from a reused active one.',
  })
  issue(
    @Param('orderId') orderId: string,
    @Actor() actor: OrderActor,
  ): Promise<PaymentAttemptIssuance> {
    return this.attempts.issue(orderId, actor);
  }
}
