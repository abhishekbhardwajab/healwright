import net from 'node:net';

/** Plain SMTP server (no TLS): records envelopes and messages, wants AUTH PLAIN when a user is set. */
export class FakeSmtp {
  mails: Array<{ from: string; to: string[]; data: string; auth?: string }> = [];
  server!: net.Server;
  port = 0;
  async start() {
    this.server = net.createServer((sock) => {
      let buf = '', inData = false, cur: { from: string; to: string[]; data: string; auth?: string } = { from: '', to: [], data: '' };
      sock.write('220 fake ESMTP\r\n');
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (inData) {
            if (line === '.') { inData = false; this.mails.push(cur); cur = { from: '', to: [], data: '' }; sock.write('250 2.0.0 queued as 42\r\n'); }
            else cur.data += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
            continue;
          }
          const up = line.toUpperCase();
          if (up.startsWith('EHLO')) sock.write('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000000\r\n');
          else if (up.startsWith('AUTH PLAIN')) { cur.auth = Buffer.from(line.slice(11), 'base64').toString('utf8'); sock.write(cur.auth.endsWith('\0good-password') ? '235 ok\r\n' : '535 bad credentials\r\n'); }
          else if (up.startsWith('MAIL FROM:')) { cur.from = line.slice(10); sock.write('250 ok\r\n'); }
          else if (up.startsWith('RCPT TO:')) { cur.to.push(line.slice(8)); sock.write('250 ok\r\n'); }
          else if (up === 'DATA') { inData = true; sock.write('354 go\r\n'); }
          else if (up === 'QUIT') { sock.end('221 bye\r\n'); }
          else sock.write('502 ?\r\n');
        }
      });
      sock.on('error', () => {});
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  close() { return new Promise((r) => this.server.close(r)); }
}
