import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class ReservationItemDto {
  @ApiProperty({ example: '2f4bd8de-9a0e-4f18-8b1c-9c1e9f0a6a11' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  productId!: string;

  @ApiProperty({ minimum: 1, example: 2 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quantity!: number;
}

export class ReserveReservationDto {
  @ApiProperty({ example: 'order-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  orderId!: string;

  @ApiProperty({ example: 'user-1' })
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  userId!: string;

  @ApiProperty({ type: [ReservationItemDto] })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => ReservationItemDto)
  items!: ReservationItemDto[];

  @ApiPropertyOptional({
    description: 'Hold deadline. Defaults to RESERVATION_TTL_MINUTES from now.',
    example: '2026-12-08T10:15:00.000Z',
  })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}

export class ReleaseReservationDto {
  @ApiPropertyOptional({ description: 'Reason recorded on the reservation', example: 'CUSTOMER' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
