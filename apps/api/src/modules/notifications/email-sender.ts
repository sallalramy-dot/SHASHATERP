import { Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';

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

/**
 * SMTP. Locally this points at Mailpit (docker-compose), which captures every
 * email in a web inbox at http://localhost:8025 and delivers nothing. Later it
 * can point at Microsoft 365 SMTP or any mail relay.
 */
export class SmtpEmailSender implements EmailSender {
  private readonly transport: Transporter;
  constructor(
    options: { host: string; port: number; secure: boolean; user?: string; password?: string },
    private readonly from: string,
  ) {
    this.transport = createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      ...(options.user && { auth: { user: options.user, pass: options.password } }),
    });
  }

  async send(m: EmailMessage) {
    await this.transport.sendMail({ from: this.from, to: m.to, subject: m.subject, text: m.text });
  }
}

// ASSUMPTION: production email goes through Microsoft Graph `sendMail` from a
// shared mailbox (e.g. erp@shashat.ae) using the app registration's
// application permission Mail.Send, restricted to that mailbox with an
// Exchange application access policy. Implemented when the tenant is ready.
