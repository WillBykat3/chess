import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetch, ProxyAgent, Agent } from 'undici';
import { PREFIX, toProxy, fromProxy, rewriteUrl, rewriteHtml, rewriteCss } from './rewrite.js';

// ---------- settings (all from environment variables) ----------
const PORT = Number(process.env.PORT) || 3000;
const SITE_PASSWORD = process.env.SITE_PASSWORD || '';
const PROXY_URL = (process.env.PROXY_URL || '').trim();

if (SITE_PASSWORD.length < 8) {
  console.error('SITE_PASSWORD must be set and at least 8 characters long. Without it anyone could use your proxy.');
  process.exit(1);
}

let dispatcher;
if (PROXY_URL) {
  let pu;
  try {
    pu = new URL(PROXY_URL);
  } catch {
    console.error('PROXY_URL is not a valid URL. Expected http://USERNAME:PASSWORD@HOST:PORT');
    process.exit(1);
  }
  if (pu.protocol !== 'http:' && pu.protocol !== 'https:') {
    console.error(`PROXY_URL uses "${pu.protocol}" which is not supported. Use the HTTP form: http://USERNAME:PASSWORD@HOST:PORT`);
    process.exit(1);
  }
  dispatcher = new ProxyAgent({ uri: PROXY_URL, headersTimeout: 30_000, bodyTimeout: 120_000 });
  console.log(`Sending traffic through proxy ${pu.hostname}:${pu.port || 80}`);
} else {
  dispatcher = new Agent({ headersTimeout: 30_000, bodyTimeout: 120_000 });
  console.warn('PROXY_URL is not set: pages are fetched directly from this server, not through your proxy.');
}

const CLIENT_JS = readFileSync(new URL('./public/client.js', import.meta.url));
const AUTH_COOKIE = '__pxauth';
const LAST_COOKIE = '__pxlast';
const AUTH_TOKEN = crypto.createHmac('sha256', SITE_PASSWORD).update('px-auth-v1').digest('base64url');

// ---------- small helpers ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const isAuthed = (req) => safeEqual(parseCookies(req.headers.cookie)[AUTH_COOKIE] || '', AUTH_TOKEN);

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (typeof fwd === 'string' && fwd.split(',')[0].trim()) || req.socket.remoteAddress || '?';
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#0f172a;color:#e2e8f0}
main{width:min(640px,92vw);text-align:center}h1{font-size:1.6rem;margin:0 0 1rem}
form{display:flex;gap:.5rem}input{flex:1;padding:.8rem 1rem;border-radius:.6rem;border:1px solid #334155;background:#1e293b;color:inherit;font:inherit}
button{padding:.8rem 1.2rem;border:0;border-radius:.6rem;background:#3b82f6;color:#fff;font:inherit;cursor:pointer}button:hover{background:#2563eb}
p{color:#94a3b8}a{color:#93c5fd}.err{color:#fca5a5}.links{margin-top:1rem;display:flex;gap:.5rem;justify-content:center;flex-wrap:wrap}
.links a{padding:.3rem .7rem;border:1px solid #334155;border-radius:999px;text-decoration:none}
</style></head><body><main>${body}</main></body></html>`;
}

function send(res, status, html, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(html);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

// ---------- block requests to private / internal addresses ----------
const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(ip, bits, 'ipv6');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4');
  if (net.isIPv6(ip)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    return mapped ? blocked.check(mapped[1], 'ipv4') : blocked.check(ip, 'ipv6');
  }
  return false;
}

async function hostAllowed(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || /\.(localhost|local|internal)$/.test(h)) return false;
  if (net.isIP(h)) return !isPrivateIp(h);
  if (!PROXY_URL) {
    // Direct mode: make sure the name does not point inside this server's network.
    try {
      const addrs = await dns.lookup(h, { all: true });
      return addrs.every((a) => !isPrivateIp(a.address));
    } catch {
      return true; // let the fetch report the DNS error
    }
  }
  return true;
}

// ---------- login ----------
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) {
    attempts.set(ip, { count: 1, reset: now + 15 * 60_000 });
    return false;
  }
  a.count += 1;
  return a.count > 10;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of attempts) if (a.reset < now) attempts.delete(ip);
}, 60_000).unref();

const loginPage = (msg = '') =>
  page('Sign in', `<h1>Sign in</h1>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
<form method="post" action="/__px/login"><input type="password" name="password" placeholder="Password" autofocus required><button>Enter</button></form>`);

async function handleLogin(req, res) {
  if (req.method !== 'POST') return send(res, 200, loginPage());
  if (tooManyAttempts(clientIp(req))) return send(res, 429, loginPage('Too many tries. Wait 15 minutes.'));
  let body;
  try {
    body = await readBody(req);
  } catch {
    return send(res, 413, loginPage('Request too large.'));
  }
  const password = new URLSearchParams(body).get('password') || '';
  if (!safeEqual(password, SITE_PASSWORD)) return send(res, 401, loginPage('Wrong password.'));
  const secure = isHttps(req) ? '; Secure' : '';
  res.writeHead(303, {
    location: '/',
    'set-cookie': `${AUTH_COOKIE}=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`,
  });
  res.end();
}

// ---------- home page and address bar ----------
const homePage = () =>
  page('Browse', `<h1>Where to?</h1>
<form action="/__px/go"><input name="url" placeholder="Type a web address or search" autofocus autocomplete="off"><button>Go</button></form>
<div class="links"><a href="/__px/go?url=https://en.wikipedia.org">Wikipedia</a><a href="/__px/go?url=https://news.ycombinator.com">Hacker News</a><a href="/__px/go?url=https://api.ipify.org">Check my IP</a></div>
<p>${PROXY_URL ? 'Traffic goes through your proxy.' : 'Warning: no proxy set, pages load straight from the server.'} <a href="/__px/logout">Sign out</a></p>
<p id="blankrow"><a href="#" id="blank">Open in an about:blank tab</a></p>
<script>
// Inside the about:blank tab there is no need for the link.
try { if (window.parent !== window && window.parent.__PX_BLANK) document.getElementById('blankrow').remove(); } catch (e) {}
var b = document.getElementById('blank');
if (b) b.onclick = function (e) {
  e.preventDefault();
  var w = window.open('about:blank', '_blank');
  if (!w) { alert('Your browser blocked the new tab. Allow pop-ups for this site and try again.'); return; }
  w.__PX_BLANK = true;
  var d = w.document;
  d.body.style.margin = '0';
  var f = d.createElement('iframe');
  f.src = location.origin + '/';
  f.allow = 'fullscreen; autoplay; clipboard-read; clipboard-write; encrypted-media; picture-in-picture';
  f.setAttribute('allowfullscreen', '');
  f.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
  d.body.appendChild(f);
};
</script>`);

function toTarget(input) {
  const s = (input || '').trim();
  if (!s) return null;
  let candidate;
  if (/^https?:\/\//i.test(s)) candidate = s;
  else if (!/\s/.test(s) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) candidate = 'https://' + s;
  else candidate = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(s);
  try {
    const u = new URL(candidate);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

// ---------- the proxy itself ----------
const DROP_REQUEST = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'cookie', 'origin', 'referer', 'accept-encoding', 'forwarded', 'via', 'x-real-ip', 'true-client-ip', 'content-length',
]);
const DROP_REQUEST_PREFIX = ['x-forwarded-', 'cf-', 'rndr-', 'render-', 'x-request-'];

const DROP_RESPONSE = new Set([
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'strict-transport-security',
  'public-key-pins', 'alt-svc', 'clear-site-data', 'report-to', 'nel', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'content-encoding', 'transfer-encoding', 'connection',
  'keep-alive', 'set-cookie', 'location', 'refresh', 'link', 'referrer-policy', 'service-worker-allowed',
  'access-control-allow-origin', 'access-control-allow-credentials', 'access-control-allow-headers',
  'access-control-allow-methods', 'access-control-expose-headers', 'permissions-policy', 'origin-agent-cluster',
  'x-xss-protection', 'content-length', 'content-type',
]);

// The browser only sends a site's cookies to that site's /_px/<scheme>/<host>/ path.
function forwardCookies(header) {
  if (!header) return null;
  const kept = header
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(AUTH_COOKIE + '=') && !c.startsWith(LAST_COOKIE + '='))
    .map((c) => (c.startsWith('__pxhost_') ? '__Host-' + c.slice(9) : c));
  return kept.length ? kept.join('; ') : null;
}

function rewriteSetCookie(cookie, target, secureSite) {
  const parts = cookie.split(';');
  let [name, ...value] = parts[0].split('=');
  name = name.trim();
  if (name === AUTH_COOKIE || name === LAST_COOKIE) return null;
  if (name.startsWith('__Host-')) name = '__pxhost_' + name.slice(7);
  const out = [`${name}=${value.join('=')}`];
  for (const p of parts.slice(1)) {
    const key = p.split('=')[0].trim().toLowerCase();
    if (key === 'domain' || key === 'path' || key === 'partitioned') continue;
    if (!secureSite && (key === 'secure' || (key === 'samesite' && /none/i.test(p)))) continue;
    out.push(p.trim());
  }
  out.push(`Path=${PREFIX}${target.protocol.slice(0, -1)}/${target.host}/`);
  return out.join('; ');
}

// The address of the proxied page that made this request, if any.
function refererTarget(req) {
  const ref = req.headers.referer;
  if (!ref) return null;
  try {
    return fromProxy(new URL(ref).pathname + new URL(ref).search);
  } catch {
    return null;
  }
}

function decodeText(buf, contentType, isHtml) {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset && isHtml) charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

function injection(target) {
  const cfg = JSON.stringify({ base: target.href }).replace(/</g, '\\u003c');
  return `<script>window.__PX=${cfg}</script><script src="/__px/client.js"></script>`;
}

async function proxyRequest(req, res) {
  const target = fromProxy(req.url);
  if (!target) return send(res, 400, page('Bad address', '<h1>That address could not be read.</h1><p><a href="/">Back</a></p>'));
  if (!(await hostAllowed(target.hostname))) {
    return send(res, 403, page('Blocked', '<h1>That address is on a private network and is blocked.</h1><p><a href="/">Back</a></p>'));
  }

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (DROP_REQUEST.has(k) || DROP_REQUEST_PREFIX.some((p) => k.startsWith(p))) continue;
    headers[k] = v;
  }
  const cookies = forwardCookies(req.headers.cookie);
  if (cookies) headers.cookie = cookies;
  const from = refererTarget(req);
  if (from) headers.referer = from.href;
  if (req.headers.origin) headers.origin = (from || target).origin;

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });

  const init = { method: req.method, headers, redirect: 'manual', dispatcher, signal: controller.signal };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req;
    init.duplex = 'half';
  }

  let up;
  try {
    up = await fetch(target.href, init);
  } catch (err) {
    if (controller.signal.aborted) return;
    const chain = [];
    for (let e = err?.cause || err; e && chain.length < 4; e = e.cause) if (e.message) chain.push(e.message);
    const reason = chain.join(': ') || 'unknown error';
    console.warn(`fetch failed for ${target.host}: ${reason}`);
    const hint = /\b407\b/.test(reason)
      ? '<p>The proxy refused the login (error 407). Check the username and password in PROXY_URL, and that your Webshare plan is active.</p>'
      : '';
    return send(res, 502, page('Could not load', `<h1>Could not load ${esc(target.host)}</h1><p class="err">${esc(reason)}</p>${hint}<p><a href="/">Back</a></p>`));
  }

  const out = {};
  for (const [k, v] of up.headers) if (!DROP_RESPONSE.has(k)) out[k] = v;
  out['referrer-policy'] = 'same-origin';

  const secureSite = isHttps(req) || ['localhost', '127.0.0.1'].includes((req.headers.host || '').split(':')[0]);
  const setCookies = up.headers.getSetCookie().map((c) => rewriteSetCookie(c, target, secureSite)).filter(Boolean);

  const location = up.headers.get('location');
  if (location) out.location = rewriteUrl(location, target.href);
  const refresh = up.headers.get('refresh');
  if (refresh) out.refresh = refresh.replace(/(url\s*=\s*)(\S+)/i, (_, p, u) => p + rewriteUrl(u, target.href));

  const contentType = up.headers.get('content-type') || '';
  const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType);
  const isCss = /text\/css/i.test(contentType);
  if (isHtml) setCookies.push(`${LAST_COOKIE}=${target.protocol.slice(0, -1)}/${target.host}; Path=/; SameSite=Lax`);
  if (setCookies.length) out['set-cookie'] = setCookies;

  const noBody = req.method === 'HEAD' || [101, 204, 205, 304].includes(up.status) || !up.body;
  if (noBody) {
    if (contentType) out['content-type'] = contentType;
    res.writeHead(up.status, out);
    return res.end();
  }

  if ((isHtml || isCss) && up.status !== 206) {
    let text = decodeText(Buffer.from(await up.arrayBuffer()), contentType, isHtml);
    text = isHtml ? rewriteHtml(text, target.href, injection(target)) : rewriteCss(text, target.href);
    out['content-type'] = contentType.replace(/;\s*charset=[^;]*/i, '') + '; charset=utf-8';
    const body = Buffer.from(text, 'utf8');
    out['content-length'] = body.length;
    res.writeHead(up.status, out);
    return res.end(body);
  }

  if (contentType) out['content-type'] = contentType;
  // undici unpacks gzip/brotli, so the original length is only right for unpacked bodies.
  if (!up.headers.get('content-encoding') && up.headers.get('content-length')) out['content-length'] = up.headers.get('content-length');
  res.writeHead(up.status, out);
  try {
    await pipeline(Readable.fromWeb(up.body), res);
  } catch {
    // client went away or the upstream connection dropped; nothing more to send
  }
}

// ---------- router ----------
async function route(req, res) {
  const path = req.url.split('?')[0];

  if (path === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
  if (path === '/__px/client.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' });
    return res.end(CLIENT_JS);
  }
  if (path === '/__px/login') return handleLogin(req, res);

  if (!isAuthed(req)) {
    const wantsPage = req.method === 'GET' && (req.headers['sec-fetch-dest'] === 'document' || /text\/html/.test(req.headers.accept || ''));
    if (wantsPage) {
      res.writeHead(302, { location: '/__px/login', 'cache-control': 'no-store' });
      return res.end();
    }
    return send(res, 401, 'Sign in first.', { 'content-type': 'text/plain' });
  }

  if (path === '/__px/logout') {
    res.writeHead(303, { location: '/__px/login', 'set-cookie': `${AUTH_COOKIE}=; Path=/; Max-Age=0` });
    return res.end();
  }
  if (path === '/__px/go') {
    const t = toTarget(new URL(req.url, 'http://x').searchParams.get('url'));
    res.writeHead(302, { location: t ? toProxy(t) : '/' });
    return res.end();
  }
  if (path.startsWith(PREFIX)) return proxyRequest(req, res);

  // A page asked for a root path like /api/x: send it to the site that page came from.
  const from = refererTarget(req);
  const isTopLevelHome = path === '/' && (req.headers['sec-fetch-dest'] === 'document' || !from);
  if (isTopLevelHome) return send(res, 200, homePage());

  let origin = from ? `${from.protocol.slice(0, -1)}/${from.host}` : null;
  if (!origin) {
    const last = parseCookies(req.headers.cookie)[LAST_COOKIE];
    if (last && /^https?\/[^/?#]+$/.test(last)) origin = last;
  }
  if (!origin) return send(res, 404, page('Not found', '<h1>Not found</h1><p><a href="/">Home</a></p>'));
  res.writeHead(307, { location: `${PREFIX}${origin}${req.url}`, 'cache-control': 'no-store' });
  res.end();
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) send(res, 500, page('Error', '<h1>Something went wrong.</h1><p><a href="/">Home</a></p>'));
    else res.destroy();
  });
});
server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));
