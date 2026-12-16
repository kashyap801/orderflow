import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CreateOrderDto,
  ListOrdersQueryDto,
  UpdateOrderStatusDto,
  UpdatePaymentStatusDto,
} from './dto';
import { Actor, type OrderActor, OrderActorGuard } from './order-actor';
import type { Order, OrderHistoryEntry } from './order.schema';
import type { OrderListResult } from './orders.service';
import { OrdersService } from './orders.service';

@ApiTags('Orders')
@UseGuards(OrderActorGuard)
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post()
  @ApiOperation({
    summary: 'Create an order; prices are resolved from Inventory, never from the request',
  })
  @ApiCreatedResponse({ description: 'Order created' })
  async create(@Body() input: CreateOrderDto, @Actor() actor: OrderActor): Promise<Order> {
    return this.orders.create(input, actor);
  }

  @Get()
  @ApiOperation({ summary: 'List orders with pagination and filtering' })
  @ApiOkResponse({ description: 'Paginated order list' })
  list(@Query() query: ListOrdersQueryDto, @Actor() actor: OrderActor): Promise<OrderListResult> {
    return this.orders.list(query, actor);
  }

  @Get('customer/:userId')
  @ApiOperation({ summary: 'Retrieve all orders for a customer' })
  @ApiOkResponse({ description: 'Customer orders' })
  findByCustomer(@Param('userId') userId: string, @Actor() actor: OrderActor): Promise<Order[]> {
    return this.orders.findByCustomer(userId, actor);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Retrieve an order by ID' })
  @ApiOkResponse({ description: 'Order details' })
  findById(@Param('id') id: string, @Actor() actor: OrderActor): Promise<Order> {
    return this.orders.findById(id, actor);
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Retrieve order status history' })
  @ApiOkResponse({ description: 'Status history' })
  history(@Param('id') id: string, @Actor() actor: OrderActor): Promise<OrderHistoryEntry[]> {
    return this.orders.history(id, actor);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Update order status with transition validation' })
  @ApiOkResponse({ description: 'Updated order' })
  updateStatus(
    @Param('id') id: string,
    @Body() input: UpdateOrderStatusDto,
    @Actor() actor: OrderActor,
  ): Promise<Order> {
    return this.orders.updateStatus(id, input, actor);
  }

  @Patch(':id/payment-status')
  @ApiOperation({ summary: 'Synchronize order payment status from a verified payment record' })
  @ApiOkResponse({ description: 'Updated order' })
  updatePaymentStatus(
    @Param('id') id: string,
    @Body() input: UpdatePaymentStatusDto,
    @Actor() actor: OrderActor,
    @Headers('authorization') authorization: string,
  ): Promise<Order> {
    return this.orders.updatePaymentStatus(id, input.paymentId, actor, authorization);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel an order from a cancellable status' })
  @ApiOkResponse({ description: 'Cancelled order' })
  cancel(@Param('id') id: string, @Actor() actor: OrderActor): Promise<Order> {
    return this.orders.cancel(id, actor);
  }
}
