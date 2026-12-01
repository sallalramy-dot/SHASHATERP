import { GraphEmailSender } from './email-sender';

type Call = { url: string; init: RequestInit };

function fakeGraph(sendStatus = 202) {
  const calls: Call[] = [];
  const http = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/oauth2/v2.0/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    return sendStatus === 202
      ? new Response(null, { status: 202 })
      : new Response(JSON.stringify({ error: { message: 'Access is denied.' } }), {
          status: sendStatus,
        });
  }) as unknown as typeof fetch;
  const sender = new GraphEmailSender(
    { tenantId: 't-1', clientId: 'c-1', clientSecret: 's-1', mailbox: 'sales@example.com' },
    http,
  );
  return { sender, calls };
}

describe('GraphEmailSender', () => {
  it('signs in once and sends from the shared mailbox with the PDF attached', async () => {
    const { sender, calls } = fakeGraph();
    const msg = {
      to: ['buyer@customer.example'],
      cc: ['pm@customer.example'],
      replyTo: 'estimator@example.com',
      subject: 'Quotation QT-26-001',
      text: 'Dear Sir,\nPlease find attached.',
      attachments: [
        {
          filename: 'QT-26-001.pdf',
          content: Buffer.from('%PDF-1.7'),
          contentType: 'application/pdf',
        },
      ],
    };
    await sender.send(msg);
    await sender.send(msg);

    expect(calls.filter((c) => c.url.includes('/token'))).toHaveLength(1);
    const token = calls[0];
    expect(token.url).toBe('https://login.microsoftonline.com/t-1/oauth2/v2.0/token');
    expect(String(token.init.body)).toContain('grant_type=client_credentials');
    expect(String(token.init.body)).toContain('scope=https%3A%2F%2Fgraph.microsoft.com%2F.default');

    const send = calls[1];
    expect(send.url).toBe('https://graph.microsoft.com/v1.0/users/sales%40example.com/sendMail');
    expect((send.init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const body = JSON.parse(String(send.init.body));
    expect(body.saveToSentItems).toBe(true);
    expect(body.message.toRecipients).toEqual([
      { emailAddress: { address: 'buyer@customer.example' } },
    ]);
    expect(body.message.ccRecipients).toEqual([
      { emailAddress: { address: 'pm@customer.example' } },
    ]);
    expect(body.message.replyTo).toEqual([{ emailAddress: { address: 'estimator@example.com' } }]);
    expect(body.message.body).toEqual({ contentType: 'Text', content: msg.text });
    expect(body.message.attachments[0]).toEqual({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: 'QT-26-001.pdf',
      contentType: 'application/pdf',
      contentBytes: Buffer.from('%PDF-1.7').toString('base64'),
    });
  });

  it('reports what Microsoft 365 said when it refuses', async () => {
    const { sender } = fakeGraph(403);
    await expect(sender.send({ to: 'a@b.example', subject: 's', text: 't' })).rejects.toThrow(
      'Microsoft 365 refused the email: Access is denied.',
    );
  });

  it('refuses attachments over the 3 MB inline limit before calling Graph', async () => {
    const { sender, calls } = fakeGraph();
    const big = Buffer.alloc(3 * 1024 * 1024 + 1);
    await expect(
      sender.send({
        to: 'a@b.example',
        subject: 's',
        text: 't',
        attachments: [{ filename: 'x.pdf', content: big, contentType: 'application/pdf' }],
      }),
    ).rejects.toThrow('larger than 3 MB');
    expect(calls).toHaveLength(0);
  });
});
