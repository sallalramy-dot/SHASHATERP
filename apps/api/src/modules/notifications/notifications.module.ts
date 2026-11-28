import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DeliveryWorker } from './delivery-worker';
import { ConsoleEmailSender, EMAIL_SENDER, NoopEmailSender } from './email-sender';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Global()
@Module({
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    DeliveryWorker,
    {
      provide: EMAIL_SENDER,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) =>
        c.EMAIL_DRIVER === 'console' ? new ConsoleEmailSender() : new NoopEmailSender(),
    },
  ],
  exports: [NotificationsService, DeliveryWorker],
})
export class NotificationsModule {}
