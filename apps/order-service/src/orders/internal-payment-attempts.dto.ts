import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

/**
 * Exact body sent by the Payment Service `HttpPaymentOrderAuthorizer` for the
 * authorize and reconcile routes. The path attempt id must equal `attemptId`.
 */
export class CanonicalPaymentIntentDto {
  @ApiProperty({ example: 'attempt-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  attemptId!: string;

  @ApiProperty({ example: 'payment-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  paymentIntentId!: string;

  @ApiProperty({ example: 'authorization-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  authorizationId!: string;

  @ApiProperty({ example: 'order-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  orderId!: string;

  @ApiProperty({ example: 'customer-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  userId!: string;

  @ApiProperty({ description: 'Integer minor units', example: 6000 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  amountCents!: number;

  @ApiProperty({ example: 'USD' })
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency!: string;

  @ApiProperty({ example: 'payment-attempt:order-1:1' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  idempotencyKey!: string;
}

/**
 * The fence verifier only needs the Payment intent and the durable fence id.
 * The attempt id is taken from the path and echoed back in the response.
 */
export class VerifyPaymentAttemptFenceDto {
  @ApiProperty({ example: 'payment-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  paymentIntentId!: string;

  @ApiProperty({ example: 'fence-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  fenceId!: string;
}
