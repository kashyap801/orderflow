import { Module, type DynamicModule } from '@nestjs/common';
import { OutboxRelay } from './outbox.relay';
import { OUTBOX_MODEL, outboxModelFactory } from './outbox.schema';
import { OutboxService } from './outbox.service';

@Module({})
export class OutboxModule {
  static forRoot(): DynamicModule {
    return {
      module: OutboxModule,
      providers: [
        { provide: OUTBOX_MODEL, useFactory: outboxModelFactory },
        OutboxService,
        OutboxRelay,
      ],
      exports: [OUTBOX_MODEL, OutboxService],
    };
  }
}
