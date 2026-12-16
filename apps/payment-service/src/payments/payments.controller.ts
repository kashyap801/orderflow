import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ListPaymentsQueryDto, ProcessPaymentDto, RefundPaymentDto } from './dto';
import { Actor, type PaymentActor, PaymentActorGuard } from './payment-actor';
import type { Payment, PaymentHistoryEntry } from './payment.schema';
import type { PaymentListResult } from './payments.service';
import { PaymentsService } from './payments.service';

@ApiTags('Payments')
@UseGuards(PaymentActorGuard)
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('process')
  @ApiOperation({ summary: 'Process a simulated payment; idempotencyKey prevents duplicates' })
  @ApiCreatedResponse({ description: 'Payment processed' })
  process(@Body() input: ProcessPaymentDto, @Actor() actor: PaymentActor): Promise<Payment> {
    return this.payments.process(input, actor);
  }

  @Get()
  @ApiOperation({ summary: 'List payments with pagination and filtering' })
  @ApiOkResponse({ description: 'Paginated payment list' })
  list(
    @Query() query: ListPaymentsQueryDto,
    @Actor() actor: PaymentActor,
  ): Promise<PaymentListResult> {
    return this.payments.list(query, actor);
  }

  @Get('order/:orderId')
  @ApiOperation({ summary: 'Retrieve payment history for an order' })
  @ApiOkResponse({ description: 'Order payments' })
  findByOrder(@Param('orderId') orderId: string, @Actor() actor: PaymentActor): Promise<Payment[]> {
    return this.payments.findByOrderId(orderId, actor);
  }

  @Get('customer/:userId')
  @ApiOperation({ summary: 'Retrieve payment history for a customer' })
  @ApiOkResponse({ description: 'Customer payments' })
  findByCustomer(
    @Param('userId') userId: string,
    @Actor() actor: PaymentActor,
  ): Promise<Payment[]> {
    return this.payments.findByCustomer(userId, actor);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Retrieve payment details' })
  @ApiOkResponse({ description: 'Payment details' })
  findById(@Param('id') id: string, @Actor() actor: PaymentActor): Promise<Payment> {
    return this.payments.findById(id, actor);
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Retrieve payment status history' })
  @ApiOkResponse({ description: 'Payment history' })
  history(@Param('id') id: string, @Actor() actor: PaymentActor): Promise<PaymentHistoryEntry[]> {
    return this.payments.history(id, actor);
  }

  @Post(':id/refunds')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Process a full or partial refund (ADMIN only)' })
  @ApiOkResponse({ description: 'Updated payment' })
  refund(
    @Param('id') id: string,
    @Body() input: RefundPaymentDto,
    @Actor() actor: PaymentActor,
  ): Promise<Payment> {
    return this.payments.refund(id, input, actor);
  }
}
