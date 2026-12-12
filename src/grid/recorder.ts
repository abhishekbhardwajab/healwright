import { spawn, type ChildProcess } from 'node:child_process';
import WebSocket from 'ws';

/**
 * Session video for local Chromium-family browsers.
 *
 * Attaches to the browser's DevTools endpoint (the debuggerAddress the driver
 * reports), streams the visible tab with Page.startScreencast, and feeds
 * ffmpeg at a steady frame rate (repeating the last frame while nothing
 * changes), so the video's timeline matches the session's. When the test
 * switches windows, the recorder follows the new tab.
 */
export interface VideoRecorderOptions {
  ffmpeg: string;
  /** host:port of the DevTools endpoint. */
  debuggerAddress: string;
  outFile: string;
  fps?: number;
  /** Largest frame width (the video is scaled down to fit). */
  maxWidth?: number;
}

interface CdpTarget { id: string; type: string; url: string; webSocketDebuggerUrl?: string }

export class VideoRecorder {
  private ffmpeg?: ChildProcess;
  private ws?: WebSocket;
  private timer?: NodeJS.Timeout;
  private last?: Buffer;
  private frames = 0;
  private target?: string;
  private stopped = false;
  private msgId = 0;
  private readonly fps: number;

  constructor(private opts: VideoRecorderOptions) { this.fps = opts.fps ?? 5; }

  get frameCount() { return this.frames; }

  /** Starts recording the first page tab. Resolves once attached (or rejects; the session goes on without video). */
  async start(): Promise<void> {
    const targets = await this.targets();
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('no page to record');
    this.ffmpeg = spawn(this.opts.ffmpeg, [
      '-loglevel', 'error', '-y',
      // Explicit codecs: the small ffmpeg Playwright ships cannot probe its input or pick an encoder by itself.
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(this.fps), '-i', 'pipe:0',
      // One frame size for the whole video, even when the window changes size or the test switches tabs.
      '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=white',
      '-c:v', 'vp8', '-b:v', '1M', '-deadline', 'realtime', '-speed', '8',
      this.opts.outFile,
    ], { stdio: ['pipe', 'ignore', 'ignore'] });
    this.ffmpeg.on('error', () => { this.stopped = true; });
    this.ffmpeg.stdin?.on('error', () => { /* ffmpeg went away; stop() reports what was written */ });
    await this.attach(page);
    this.timer = setInterval(() => this.tick(), Math.round(1000 / this.fps));
  }

  /** Follows the window the test switched to (WebDriver window handles are DevTools target ids in Chromium). */
  async follow(handle?: string): Promise<void> {
    if (this.stopped) return;
    try {
      const targets = await this.targets();
      const page = (handle && targets.find((t) => t.id === handle)) || targets.find((t) => t.type === 'page' && t.id !== this.target) || targets.find((t) => t.type === 'page');
      if (page && page.id !== this.target) await this.attach(page);
    } catch { /* keep the current tab */ }
  }

  /** Ends the video. Resolves when ffmpeg has written the file; true when it has at least one frame. */
  async stop(): Promise<boolean> {
    if (this.timer) clearInterval(this.timer);
    this.tick(); // the final state
    this.stopped = true;
    try { this.ws?.close(); } catch { /* closed */ }
    const ff = this.ffmpeg;
    if (!ff) return false;
    const done = new Promise<number | null>((r) => { ff.on('close', r); setTimeout(() => { ff.kill('SIGKILL'); r(null); }, 20_000).unref(); });
    ff.stdin?.end();
    const code = await done;
    return code === 0 && this.frames > 0;
  }

  private async targets(): Promise<CdpTarget[]> {
    const r = await fetch(`http://${this.opts.debuggerAddress}/json/list`, { signal: AbortSignal.timeout(5000) });
    return (await r.json()) as CdpTarget[];
  }

  private async attach(page: CdpTarget) {
    if (!page.webSocketDebuggerUrl) return;
    const old = this.ws;
    this.target = page.id;
    const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    ws.on('error', () => { /* tab closed */ });
    ws.on('message', (raw) => {
      let m: { method?: string; params?: { data: string; sessionId: number } };
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (!m || typeof m !== 'object' || m.method !== 'Page.screencastFrame' || !m.params) return;
      this.last = Buffer.from(m.params.data, 'base64');
      this.send(ws, 'Page.screencastFrameAck', { sessionId: m.params.sessionId });
    });
    this.send(ws, 'Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: this.opts.maxWidth ?? 1366, maxHeight: 1080, everyNthFrame: 1 });
    try { old?.close(); } catch { /* closed */ }
  }

  private send(ws: WebSocket, method: string, params: object) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: ++this.msgId, method, params }));
  }

  private tick() {
    if (this.stopped || !this.last || !this.ffmpeg?.stdin?.writable) return;
    this.ffmpeg.stdin.write(this.last);
    this.frames++;
  }
}
