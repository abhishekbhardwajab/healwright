/**
 * A small web app for the code project tests: the fixture pages plus a tea
 * shop with a sign-in, an API with cookies, dialogs, downloads and pages that
 * are awkward to automate. `broken` serves the same pages with dead buttons,
 * as after a bad release: exported tests must fail against it.
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/site');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.json': 'application/json' };
const BREAK = `<script>for (const type of ['click', 'submit', 'change', 'dblclick', 'contextmenu', 'drop', 'touchend', 'keydown', 'input']) window.addEventListener(type, (e) => { e.stopImmediatePropagation(); if (type !== 'touchend') e.preventDefault(); }, true);</script>`;

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body>${body}</body></html>`;

const PAGES: Record<string, string> = {
  '/shop/sign-in': page('Tea shop', `<h1>Sign in</h1><form action="/shop/session" method="post"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`),
  '/shop/sign-up': page('Join', `<h1>Join</h1><label>Name <input id="n"></label><label>Email <input id="e"></label><label>Order code <input id="c"></label><button id="b">Join</button><p data-testid="hello"></p><p data-testid="email"></p>
    <script>b.onclick = () => { document.querySelector('[data-testid=hello]').textContent = 'Hello ' + n.value; document.querySelector('[data-testid=email]').textContent = e.value + ' / ' + c.value; }</script>`),
  '/shop/echo': page('Echo', `<h1>Echo</h1><label>Say <input id="say"></label><label>Notes <textarea id="notes"></textarea></label><button id="b">Echo</button><output data-testid="out"></output><pre data-testid="notes-out"></pre>
    <script>b.onclick = () => { document.querySelector('[data-testid=out]').textContent = say.value; document.querySelector('[data-testid=notes-out]').textContent = JSON.stringify(notes.value); }</script>`),
  '/shop/banner': page('Banner', `<h1>Welcome</h1><button id="b">Slow report</button><p data-testid="state">waiting</p>
    <script>if (location.search.includes('cookies')) { const x = document.createElement('div'); x.innerHTML = '<div style="position:fixed;inset:0;background:#fff"><p>We use cookies</p><button>Accept cookies</button></div>'; document.body.append(x); x.querySelector('button').onclick = () => x.remove(); }
    b.onclick = () => setTimeout(() => { document.querySelector('[data-testid=state]').textContent = 'ready'; }, 2500);</script>`),
  '/shop/dialogs': page('Dialogs', `<button id="a">Tell me</button><button id="c">Delete</button><button id="p">Rename</button><p data-testid="log"></p><script>const log = (t) => { document.querySelector('[data-testid=log]').textContent += t + ';'; };
    a.onclick = () => { alert('Hi'); log('told'); }; c.onclick = () => log(confirm('Sure?') ? 'deleted' : 'kept'); p.onclick = () => log('name=' + prompt('Name?', 'old'));</script>`),
  '/shop/controls': page('Controls', `<style>.pretty input{position:absolute;opacity:0;width:0;height:0}.pretty span::before{content:'[ ] '}.pretty input:checked+span::before{content:'[x] '}.shout{text-transform:uppercase}.menu ul{display:none}.menu:hover ul{display:block}.far{margin-top:2500px}</style>
    <label>Delivery day <input type="date" id="day"></label><label>Colour <input type="color" id="colour"></label><label>Strength <input type="range" id="range" min="0" max="10" value="1"></label>
    <label class="pretty"><input type="checkbox" id="gift"><span>Gift wrap</span></label><label>Extras <select id="extras" multiple><option value="m">Milk</option><option value="s">Sugar</option><option value="l">Lemon &amp; honey</option></select></label>
    <div contenteditable="true" role="textbox" aria-label="Card message">old</div><div role="checkbox" tabindex="0" aria-checked="false" id="aria">Express</div>
    <p class="shout" data-testid="shout">Special   offer&nbsp;today</p><button disabled>Pay</button><ul><li>Green</li><li>Black</li><li hidden>Secret</li></ul><a href="/shop/echo" title="Go there">Echo page</a>
    <div class="menu"><button>Menu</button><ul><li><a href="#teas" id="teas">All teas</a></li></ul></div><button id="dbl">Double</button><button id="ctx">Context</button><button id="mod">Modified</button>
    <button id="end" class="far">At the end</button><p data-testid="log"></p>
    <script>const logEl = document.querySelector('[data-testid=log]'); const log = (t) => { logEl.textContent += t + ';'; };
    for (const id of ['day', 'colour', 'range']) document.getElementById(id).addEventListener('change', (e) => log(id + '=' + e.target.value)); gift.onchange = () => log('gift=' + gift.checked);
    extras.onchange = () => log('extras=' + [...extras.selectedOptions].map((o) => o.value)); aria.onclick = () => { aria.setAttribute('aria-checked', String(aria.getAttribute('aria-checked') !== 'true')); log('express'); };
    teas.onclick = () => log('teas'); dbl.ondblclick = () => log('double'); ctx.oncontextmenu = (e) => { e.preventDefault(); log('context'); }; mod.onclick = (e) => log('shift=' + e.shiftKey); document.getElementById('end').onclick = () => log('end');</script>`),
  '/shop/frames': page('Frames', `<h1>Frames</h1><iframe title="Outer" src="/shop/outer" width="600" height="400"></iframe>`),
  '/shop/outer': page('Outer', `<p>Outer</p><button>Pay</button><iframe name="inner" src="/shop/inner" width="500" height="250"></iframe>`),
  '/shop/inner': page('Inner', `<label>Card <input id="card"></label><button id="pay">Pay</button><p role="status"></p><script>pay.onclick = () => { document.querySelector('[role=status]').textContent = 'Paid with ' + card.value; }</script>`),
  '/shop/files': page('Files', `<a href="/shop/invoice.csv" download="invoice.csv">Download invoice</a><a href="/shop/echo" target="_blank">Open echo</a><p>Files page</p>`),
  '/shop/stock': page('Stock', `<h1>Stock</h1><button id="b">Load</button><p data-testid="stock">-</p><script>b.onclick = async () => { const r = await fetch('/shop/api/stock'); document.querySelector('[data-testid=stock]').textContent = r.ok ? (await r.json()).tea + ' boxes' : 'Error ' + r.status; fetch('/shop/api/track', { method: 'POST' }).catch(() => {}); }</script>`),
};

export async function startApp(options: { broken?: boolean } = {}) {
  let orders = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const user = /(?:^|;\s*)user=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
      const send = (status: number, content: string | Buffer, type: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
        res.end(options.broken && type.startsWith('text/html') ? String(content).replace(/<head>|^(?!.*<head>)/, (m) => `${m}${BREAK}`) : content);
      };
      const json = (status: number, v: unknown, headers = {}) => send(status, JSON.stringify(v), 'application/json', headers);
      const p = url.pathname;
      if (p === '/shop/session' && req.method === 'POST') {
        const f = new URLSearchParams(body);
        if (f.get('password') !== 's3cret!') return send(200, page('Tea shop', `<h1>Sign in</h1><p role="alert">Wrong password for ${f.get('email')?.replace(/</g, '&lt;')}</p>`), TYPES['.html']);
        return send(303, '', 'text/plain', { location: '/shop/home', 'set-cookie': `user=${encodeURIComponent(f.get('email') ?? '')}; Path=/` });
      }
      if (p === '/shop/home') return send(200, page('Home', user ? `<h1>Home</h1><p data-testid="who">Signed in as ${decodeURIComponent(user)}</p><p data-testid="orders">${orders} orders</p><a href="/shop/sign-in">Sign out</a>` : '<h1>Please sign in</h1>'), TYPES['.html']);
      if (p === '/shop/api/session' && req.method === 'POST') {
        const b = JSON.parse(body || '{}');
        return b.password === 's3cret!' ? json(200, { ok: true, user: { email: b.email, roles: ['buyer', 'admin'], age: 41, note: null }, items: [{ id: 7, name: 'Assam' }, { id: 9, name: 'Déjà "vu"' }] }, { 'set-cookie': `user=${encodeURIComponent(b.email)}; Path=/; HttpOnly`, 'x-shop': 'tea' }) : json(401, { error: 'no' });
      }
      if (p === '/shop/api/orders') {
        if (!user) return json(401, { error: 'sign in first' });
        if (req.method === 'POST') { orders++; return json(201, { id: `T-${orders}`, count: orders, got: body, type: req.headers['content-type'] }); }
        if (req.method === 'DELETE') { orders = 0; return json(200, { count: 0 }); }
        return json(200, { count: orders });
      }
      if (p === '/shop/api/stock') return json(200, { tea: 12 });
      if (p === '/shop/api/track') return json(200, {});
      if (p === '/shop/invoice.csv') return send(200, 'tea,2\n', 'text/csv', { 'content-disposition': 'attachment; filename="invoice.csv"' });
      if (PAGES[p]) return send(200, PAGES[p], TYPES['.html']);
      const file = path.join(SITE, path.normalize(p.replace(/^\/fixtures\/?/, '/')));
      if (p.startsWith('/fixtures/') && file.startsWith(SITE) && existsSync(file)) return send(200, readFileSync(file), TYPES[path.extname(file)] ?? 'application/octet-stream');
      return send(404, 'Not found', 'text/plain');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, orders: () => orders, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
