import { Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface EmailMessage {
  /** One address, or several for a document sent to a customer or supplier. */
  to: string | string[];
  cc?: string[];
  /** Replies go to the person who sent the document, not to the ERP mailbox. */
  replyTo?: string;
  subject: string;
  text: string;
  attachments?: EmailAttachment[];
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

export const EMAIL_SENDER = Symbol('EMAIL_SENDER');

/** Development: print emails to the log instead of sending them. */
export class ConsoleEmailSender implements EmailSender {
  private readonly logger = new Logger('Email');
  async send(m: EmailMessage) {
    const to = Array.isArray(m.to) ? m.to.join(', ') : m.to;
    const files = m.attachments?.length
      ? `\n[attached: ${m.attachments.map((a) => a.filename).join(', ')}]`
      : '';
    this.logger.log(`To: ${to} | ${m.subject}\n${m.text}${files}`);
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
    await this.transport.sendMail({
      from: this.from,
      to: m.to,
      ...(m.cc?.length && { cc: m.cc }),
      ...(m.replyTo && { replyTo: m.replyTo }),
      subject: m.subject,
      text: m.text,
      ...(m.attachments?.length && { attachments: m.attachments }),
    });
  }
}

// ASSUMPTION: production email goes through Microsoft Graph `sendMail` from a
// shared mailbox (e.g. erp@shashat.ae) using the app registration's
// application permission Mail.Send, restricted to that mailbox with an
// Exchange application access policy. Implemented when the tenant is ready.
