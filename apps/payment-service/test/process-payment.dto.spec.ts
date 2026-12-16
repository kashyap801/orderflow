import { BadRequestException } from '@nestjs/common';
import { type AttemptAuthorizationVerifier } from '../src/payments/attempt-authorization';
import { ProcessPaymentDto } from '../src/payments/dto';
import { type PaymentModel } from '../src/payments/payment.schema';
import { type PaymentOrderAuthorizer } from '../src/payments/payment-order-authorizer';
import { PaymentsService } from '../src/payments/payments.service';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

const base = {
  orderId: 'order-1',
  userId: 'customer-1',
  amountCents: 5000,
  idempotencyKey: 'key-1',
};

const actor = { userId: 'customer-1', role: 'USER' } as const;

function errorsFor(input: Record<string, unknown>): string[] {
  return validateSync(plainToInstance(ProcessPaymentDto, input)).map((error) => error.property);
}

describe('ProcessPaymentDto attempt fields', () => {
  it('allows both fields to be omitted (legacy mode)', () => {
    const dto = plainToInstance(ProcessPaymentDto, base);

    expect(errorsFor(base)).toEqual([]);
    expect(dto.attemptId).toBeUndefined();
    expect(dto.attemptAuthorization).toBeUndefined();
  });

  it('rejects explicit null for both fields', () => {
    expect(errorsFor({ ...base, attemptId: null, attemptAuthorization: null })).toEqual(
      expect.arrayContaining(['attemptId', 'attemptAuthorization']),
    );
  });

  it('rejects explicit null for either field individually', () => {
    expect(errorsFor({ ...base, attemptId: null, attemptAuthorization: 'token' })).toContain(
      'attemptId',
    );
    expect(errorsFor({ ...base, attemptId: 'attempt-1', attemptAuthorization: null })).toContain(
      'attemptAuthorization',
    );
  });

  it('rejects empty strings', () => {
    expect(errorsFor({ ...base, attemptId: '', attemptAuthorization: '' })).toEqual(
      expect.arrayContaining(['attemptId', 'attemptAuthorization']),
    );
  });

  it('accepts both fields when supplied together', () => {
    expect(errorsFor({ ...base, attemptId: 'attempt-1', attemptAuthorization: 'token' })).toEqual(
      [],
    );
  });

  it('leaves the partial-supply rule to the service, which rejects it with 400', async () => {
    const service = new PaymentsService(
      {} as PaymentModel,
      {} as PaymentOrderAuthorizer,
      {} as AttemptAuthorizationVerifier,
    );

    expect(errorsFor({ ...base, attemptId: 'attempt-1' })).toEqual([]);
    await expect(
      service.process(
        plainToInstance(ProcessPaymentDto, { ...base, attemptId: 'attempt-1' }),
        actor,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.process(
        plainToInstance(ProcessPaymentDto, { ...base, attemptAuthorization: 'token' }),
        actor,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects explicit null at the service boundary even without DTO validation', async () => {
    const service = new PaymentsService(
      {} as PaymentModel,
      {} as PaymentOrderAuthorizer,
      {} as AttemptAuthorizationVerifier,
    );
    const input = {
      ...base,
      attemptId: null,
      attemptAuthorization: null,
    } as unknown as ProcessPaymentDto;

    await expect(service.process(input, actor)).rejects.toBeInstanceOf(BadRequestException);
  });
});
