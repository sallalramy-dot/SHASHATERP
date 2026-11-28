import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { SmtpEmailSender } from './email-sender';

/** Minimal SMTP stub standing in for Mailpit: records the DATA section of each mail. */
function smtpStub(received: string[]): Server {
  return createServer((socket) => {
    let inData = false;
    let buffer = '';
    socket.write('220 stub ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          } else received.push(line);
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 stub\r\n');
        else if (cmd === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
}

describe('SMTP email sender', () => {
  it('delivers the notification email to the SMTP server', async () => {
    const received: string[] = [];
    const server = smtpStub(received);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const sender = new SmtpEmailSender(
        { host: '127.0.0.1', port, secure: false },
        'SHASHAT ERP <erp@shashat.local>',
      );
      await sender.send({
        to: 'manager@shashat.local',
        subject: '[SHASHAT ERP] Approval needed',
        text: 'Step: Line manager',
      });
      const mail = received.join('\n');
      expect(mail).toContain('To: manager@shashat.local');
      expect(mail).toContain('Subject: [SHASHAT ERP] Approval needed');
      expect(mail).toContain('Step: Line manager');
    } finally {
      server.close();
    }
  });
});
