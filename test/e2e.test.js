// End-to-end: a fake website, a fake password-protected HTTP proxy (like
// Webshare's), and this server pointed at it. Then a real browser drives it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const PROXY_USER = 'user1';
const PROXY_PASS = 'pass1';
const SITE_PASSWORD = 'test-password-123';
const seen = []; // hosts the fake proxy was asked to reach
let origin, proxy, app, appPort, originPort, proxyPort;

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

function startOrigin() {
  origin = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=abc; Path=/; HttpOnly', 'content-security-policy': "default-src 'none'" });
      return res.end(`<!doctype html><html><head><title>Fake site</title><link rel="stylesheet" href="/style.css"></head><body>
<h1>Hello from the fake site</h1><a id="next" href="/next?a=1&amp;b=2">next</a>
<img id="pic" src="/pic.svg"><div id="out"></div><div id="dyn"></div>
<form id="f" method="post" action="/submit"><input name="msg" value="hi there"></form>
<script>
fetch('/api/data').then(r => r.json()).then(j => { document.getElementById('out').textContent = 'api:' + j.ok; });
document.getElementById('dyn').innerHTML = '<img id="dimg" src="/dyn.svg">';
</script></body></html>`);
    }
    if (u.pathname === '/style.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end('body{background:url(/bg.svg)}');
    }
    if (u.pathname.endsWith('.svg')) {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    }
    if (u.pathname === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: req.headers.cookie === 'sid=abc' }));
    }
    if (u.pathname === '/next') {
      res.writeHead(302, { location: `http://${req.headers.host}/landed?q=${u.searchParams.get('b')}` });
      return res.end();
    }
    if (u.pathname === '/landed') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<p id="landed">landed ${u.search}</p>`);
    }
    if (u.pathname === '/submit' && req.method === 'POST') {
      let b = '';
      req.on('data', (c) => (b += c));
      return req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<p id="posted">${new URLSearchParams(b).get('msg')}</p>`);
      });
    }
    res.writeHead(404);
    res.end('nope');
  });
  return listen(origin);
}

function authOk(req) {
  const h = req.headers['proxy-authorization'] || '';
  return h === 'Basic ' + Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString('base64');
}

function startProxy() {
  proxy = http.createServer((req, res) => {
    // plain forward-proxy request (absolute URL)
    if (!authOk(req)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic' });
      return res.end();
    }
    const u = new URL(req.url);
    seen.push(u.host);
    const up = http.request({ host: '127.0.0.1', port: originPort, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  proxy.on('connect', (req, sock, head) => {
    if (!authOk(req)) {
      sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
      return;
    }
    seen.push(req.url);
    // every host is sent to the fake site
    const up = net.connect(originPort, '127.0.0.1', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  return listen(proxy);
}

async function startApp(port, proxyUrl) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), SITE_PASSWORD, PROXY_URL: proxyUrl, HTTPS_PROXY: '', HTTP_PROXY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    if (log.includes('Listening')) return child;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not start: ' + log);
}

async function freePort() {
  const s = net.createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
}

let cookie;
async function get(path, opts = {}) {
  return fetch(`http://127.0.0.1:${appPort}${path}`, { redirect: 'manual', ...opts, headers: { cookie, ...(opts.headers || {}) } });
}

before(async () => {
  originPort = await startOrigin();
  proxyPort = await startProxy();
  appPort = await freePort();
  app = await startApp(appPort, `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${proxyPort}`);
});
after(() => {
  app?.kill();
  origin?.close();
  proxy?.close();
});

test('requires the password', async () => {
  const r = await fetch(`http://127.0.0.1:${appPort}/`, { redirect: 'manual', headers: { accept: 'text/html' } });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/__px/login');
  const bad = await fetch(`http://127.0.0.1:${appPort}/__px/login`, { method: 'POST', body: 'password=wrong', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(bad.status, 401);
  const r2 = await fetch(`http://127.0.0.1:${appPort}/_px/http/site.test/`, { redirect: 'manual' });
  assert.equal(r2.status, 401);
  const ok = await fetch(`http://127.0.0.1:${appPort}/__px/login`, {
    method: 'POST', redirect: 'manual', body: 'password=' + SITE_PASSWORD, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(ok.status, 303);
  cookie = ok.headers.get('set-cookie').split(';')[0];
});

test('loads a page through the upstream proxy and rewrites it', async () => {
  seen.length = 0;
  const r = await get('/_px/http/site.test/');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-security-policy'), null);
  const html = await r.text();
  assert.match(html, /Hello from the fake site/);
  assert.match(html, /href="\/_px\/http\/site\.test\/next\?a=1&amp;b=2"/);
  assert.match(html, /<script src="\/__px\/client\.js"><\/script>/);
  assert.ok(seen.some((h) => h.includes('site.test')), 'request went through the proxy');
  const sc = r.headers.getSetCookie();
  assert.ok(sc.some((c) => c.startsWith('sid=abc') && c.includes('Path=/_px/http/site.test/')), sc.join(' | '));
});

test('rewrites redirects and blocks private addresses', async () => {
  const r = await get('/_px/http/site.test/next?a=1&b=2');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/_px/http/site.test/landed?q=2');
  const blocked = await get('/_px/http/127.0.0.1:1/');
  assert.equal(blocked.status, 403);
  const blocked2 = await get('/_px/http/localhost/');
  assert.equal(blocked2.status, 403);
});

test('wrong proxy password gives a clear error', async () => {
  const port = await freePort();
  const bad = await startApp(port, `http://${PROXY_USER}:WRONG@127.0.0.1:${proxyPort}`);
  try {
    const login = await fetch(`http://127.0.0.1:${port}/__px/login`, {
      method: 'POST', redirect: 'manual', body: 'password=' + SITE_PASSWORD, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    const c = login.headers.get('set-cookie').split(';')[0];
    const r = await fetch(`http://127.0.0.1:${port}/_px/http/site.test/`, { headers: { cookie: c } });
    assert.equal(r.status, 502);
    assert.match(await r.text(), /proxy refused/i);
  } finally {
    bad.kill();
  }
});

test('works in a real browser (links, JS fetch, cookies, forms, new images)', async () => {
  const require = createRequire(import.meta.url);
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    return; // Playwright not installed here: skip the browser part
  }
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const failed = [];
    // Record where each failed load started (a redirected load is reported at its end).
    page.on('requestfailed', (q) => {
      let first = q;
      while (first.redirectedFrom()) first = first.redirectedFrom();
      failed.push(first.url());
    });
    const base = `http://localhost:${appPort}`;
    await page.goto(base + '/');
    assert.match(page.url(), /\/__px\/login$/);
    await page.fill('input[name=password]', SITE_PASSWORD);
    await page.click('button');
    await page.waitForURL(base + '/');
    await page.fill('input[name=url]', 'http://site.test/');
    await page.click('button');
    await page.waitForSelector('h1');
    assert.equal(await page.textContent('h1'), 'Hello from the fake site');
    await page.waitForFunction(() => document.getElementById('out').textContent.startsWith('api:'));
    assert.equal(await page.textContent('#out'), 'api:true', 'root-path fetch reached the site with its cookie');
    assert.equal(await page.getAttribute('#dimg', 'src'), '/_px/http/site.test/dyn.svg');
    assert.ok(await page.evaluate(() => document.getElementById('pic').complete && document.getElementById('pic').naturalWidth > 0));
    await page.waitForFunction(() => document.getElementById('dimg').complete && document.getElementById('dimg').naturalWidth > 0);
    // Nothing on the first page failed to load. (An image added with innerHTML starts
    // loading its original address for a moment before the page script points it at
    // the proxy; that first load is cancelled, which is expected.)
    assert.deepEqual(failed.filter((u) => !u.includes('/favicon') && !u.endsWith(':' + appPort + '/dyn.svg')), []);
    await page.click('#next');
    await page.waitForSelector('#landed');
    assert.equal(await page.textContent('#landed'), 'landed ?q=2');
    await page.goBack();
    await page.waitForSelector('#f');
    await page.evaluate(() => document.getElementById('f').submit());
    await page.waitForSelector('#posted');
    assert.equal(await page.textContent('#posted'), 'hi there');
  } finally {
    await browser.close();
  }
});

test('opens the site inside an about:blank tab and browses there', async () => {
  const require = createRequire(import.meta.url);
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    return;
  }
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const base = `http://localhost:${appPort}`;
    await page.goto(base + '/');
    await page.fill('input[name=password]', SITE_PASSWORD);
    await page.click('button');
    await page.waitForURL(base + '/');
    const [tab] = await Promise.all([ctx.waitForEvent('page'), page.click('#blank')]);
    assert.equal(tab.url(), 'about:blank');
    const frame = tab.frameLocator('iframe');
    await frame.locator('input[name=url]').waitFor();
    assert.equal(await frame.locator('#blankrow').count(), 0, 'no about:blank link inside the about:blank tab');
    await frame.locator('input[name=url]').fill('http://site.test/');
    await frame.locator('button').click();
    await frame.locator('h1', { hasText: 'Hello from the fake site' }).waitFor();
    await tab.waitForFunction(() => {
      const d = document.querySelector('iframe').contentDocument;
      return d && [...d.body.children].some((el) => el.shadowRoot === null && el.style.position === 'fixed');
    });
    assert.equal(tab.url(), 'about:blank', 'the tab address stays about:blank');
  } finally {
    await browser.close();
  }
});
