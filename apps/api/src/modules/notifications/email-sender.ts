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

/**
 * Microsoft 365 through Microsoft Graph `sendMail`, sent from one shared
 * mailbox (e.g. sales@shashat.net) by the app registration with the
 * application permission Mail.Send (client credentials, no user sign-in).
 * The email lands in that mailbox's Sent Items. Mail.Send alone lets the app
 * send as any mailbox, so production restricts it to the sender mailbox with
 * an Exchange application access policy.
 */
export class GraphEmailSender implements EmailSender {
  private token: { value: string; expires: number } | null = null;
  constructor(
    private readonly options: {
      tenantId: string;
      clientId: string;
      clientSecret: string;
      mailbox: string;
    },
    private readonly http: typeof fetch = fetch,
  ) {}

  private async accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const res = await this.http(
      `https://login.microsoftonline.com/${encodeURIComponent(this.options.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
          scope: 'https://graph.microsoft.com/.default',
        }).toString(),
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!res.ok || !body.access_token) {
      throw new Error(
        `Microsoft 365 sign-in failed: ${body.error_description?.split('\r\n')[0] ?? res.status}`,
      );
    }
    this.token = {
      value: body.access_token,
      expires: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }

  async send(m: EmailMessage) {
    const list = (v: string | string[] | undefined) =>
      (Array.isArray(v) ? v : v ? [v] : []).map((address) => ({ emailAddress: { address } }));
    const size = (m.attachments ?? []).reduce((n, a) => n + a.content.length, 0);
    // Graph takes attachments inline up to about 3 MB per request.
    if (size > 3 * 1024 * 1024) throw new Error('Attachments are larger than 3 MB');
    const message = {
      subject: m.subject,
      body: { contentType: 'Text', content: m.text },
      toRecipients: list(m.to),
      ccRecipients: list(m.cc),
      ...(m.replyTo && { replyTo: list(m.replyTo) }),
      attachments: (m.attachments ?? []).map((a) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: a.filename,
        contentType: a.contentType,
        contentBytes: a.content.toString('base64'),
      })),
    };
    const res = await this.http(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.options.mailbox)}/sendMail`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${await this.accessToken()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message, saveToSentItems: true }),
      },
    );
    if (res.status !== 202 && !res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      if (res.status === 401) this.token = null;
      throw new Error(`Microsoft 365 refused the email: ${body.error?.message ?? res.status}`);
    }
  }
}
