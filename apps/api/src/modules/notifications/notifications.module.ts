import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DeliveryWorker } from './delivery-worker';
import { ConsoleEmailSender, EMAIL_SENDER, NoopEmailSender, SmtpEmailSender } from './email-sender';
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
      useFactory: (c: AppConfig) => {
        if (c.EMAIL_DRIVER === 'smtp') {
          return new SmtpEmailSender(
            {
              host: c.SMTP_HOST,
              port: c.SMTP_PORT,
              secure: c.SMTP_SECURE,
              user: c.SMTP_USER,
              password: c.SMTP_PASSWORD,
            },
            c.EMAIL_FROM,
          );
        }
        return c.EMAIL_DRIVER === 'console' ? new ConsoleEmailSender() : new NoopEmailSender();
      },
    },
  ],
  exports: [NotificationsService, DeliveryWorker, EMAIL_SENDER],
})
export class NotificationsModule {}
