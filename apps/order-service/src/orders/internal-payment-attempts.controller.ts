import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  CanonicalPaymentIntentDto,
  VerifyPaymentAttemptFenceDto,
} from './internal-payment-attempts.dto';
import {
  PaymentAttemptAuthorizationService,
  type AuthorizeResult,
  type FenceVerificationResult,
  type ReconcileResult,
} from './payment-attempt-authorization.service';
import { ServiceTokenGuard } from './service-token.guard';

/**
 * Service-to-service recovery routes. They are not forwarded by the API
 * Gateway, and they reject user/admin bearer tokens outright.
 */
@ApiTags('Internal payment attempts')
@UseGuards(ServiceTokenGuard)
@Controller('internal/payment-attempts')
export class InternalPaymentAttemptsController {
  constructor(private readonly authorization: PaymentAttemptAuthorizationService) {}

  @Post(':attemptId/authorize')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authorize a PENDING attempt for one Payment intent' })
  @ApiOkResponse({ description: 'GRANTED, REJECTED or FENCED decision' })
  authorize(
    @Param('attemptId') attemptId: string,
    @Body() input: CanonicalPaymentIntentDto,
  ): Promise<AuthorizeResult> {
    return this.authorization.authorize(attemptId, input);
  }

  @Post(':attemptId/reconcile')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Read the authoritative Order-side attempt state' })
  @ApiOkResponse({ description: 'GRANTED, FENCED, REJECTED, PENDING or SUCCEEDED decision' })
  reconcile(
    @Param('attemptId') attemptId: string,
    @Body() input: CanonicalPaymentIntentDto,
  ): Promise<ReconcileResult> {
    return this.authorization.reconcile(attemptId, input);
  }

  @Post(':attemptId/fence/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify an exact durable Order-side fence (read-only)' })
  @ApiOkResponse({ description: 'Whether the exact fence is durable for this attempt and intent' })
  verifyFence(
    @Param('attemptId') attemptId: string,
    @Body() input: VerifyPaymentAttemptFenceDto,
  ): Promise<FenceVerificationResult> {
    return this.authorization.verifyFence(attemptId, input);
  }
}
