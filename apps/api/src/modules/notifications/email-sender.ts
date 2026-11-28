import { Logger } from '@nestjs/common';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

export const EMAIL_SENDER = Symbol('EMAIL_SENDER');

/** Development: print emails to the log instead of sending them. */
export class ConsoleEmailSender implements EmailSender {
  private readonly logger = new Logger('Email');
  async send(m: EmailMessage) {
    this.logger.log(`To: ${m.to} | ${m.subject}\n${m.text}`);
  }
}

/** Drops emails (tests). */
export class NoopEmailSender implements EmailSender {
  async send() {}
}

// ASSUMPTION: production email goes through Microsoft Graph `sendMail` from a
// shared mailbox (e.g. erp@shashat.ae) using the app registration's
// application permission Mail.Send, restricted to that mailbox with an
// Exchange application access policy. Implemented when the tenant is ready.
