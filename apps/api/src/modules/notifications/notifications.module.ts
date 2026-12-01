import { Global, Module } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DeliveryWorker } from './delivery-worker';
import {
  ConsoleEmailSender,
  EMAIL_SENDER,
  GraphEmailSender,
  NoopEmailSender,
  SmtpEmailSender,
} from './email-sender';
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
        if (c.EMAIL_DRIVER === 'graph') {
          // The same app registration as the OneDrive sync, when that is set up.
          const tenantId = c.GRAPH_TENANT_ID ?? process.env.ONEDRIVE_TENANT_ID;
          const clientId = c.GRAPH_CLIENT_ID ?? process.env.ONEDRIVE_CLIENT_ID;
          const clientSecret = c.GRAPH_CLIENT_SECRET ?? process.env.ONEDRIVE_CLIENT_SECRET;
          if (!tenantId || !clientId || !clientSecret || !c.GRAPH_SENDER_MAILBOX) {
            throw new Error(
              'EMAIL_DRIVER=graph needs GRAPH_SENDER_MAILBOX and the tenant, client id and secret (GRAPH_* or ONEDRIVE_*)',
            );
          }
          return new GraphEmailSender({
            tenantId,
            clientId,
            clientSecret,
            mailbox: c.GRAPH_SENDER_MAILBOX,
          });
        }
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
