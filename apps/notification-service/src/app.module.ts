import { Module } from '@nestjs/common';
import { FoundationModule } from '@orderflow/common';
import { OrderCreatedConsumer } from './events/order-created.consumer';
import { EMAIL_SENDER, SimulatedEmailSender } from './notifications/email-sender';
import { NOTIFICATION_MODEL, notificationModelFactory } from './notifications/notification.schema';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';

const NOTIFICATION_REQUIRED_INDEXES = [
  {
    collection: 'notifications',
    name: 'notificationId_1',
    keys: { notificationId: 1 },
    unique: true,
  },
  {
    collection: 'notifications',
    name: 'eventId_1',
    keys: { eventId: 1 },
    unique: true,
    sparse: true,
  },
  {
    collection: 'notifications',
    name: 'userId_1_createdAt_-1',
    keys: { userId: 1, createdAt: -1 },
  },
] as const;

@Module({
  imports: [
    FoundationModule.forRoot({
      mongodbUriKey: 'MONGODB_URI_NOTIFICATION',
      requiredIndexes: NOTIFICATION_REQUIRED_INDEXES,
    }),
  ],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    OrderCreatedConsumer,
    { provide: NOTIFICATION_MODEL, useFactory: notificationModelFactory },
    { provide: EMAIL_SENDER, useClass: SimulatedEmailSender },
  ],
  exports: [NotificationsService],
})
export class AppModule {}
