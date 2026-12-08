// Pure functions that turn a page's URLs into URLs on this proxy.
// A target URL https://example.com/a?b=1 becomes /_px/https/example.com/a?b=1

export const PREFIX = '/_px/';
const PROXIED_RE = /^\/_px\/https?\//;
const SKIP_RE = /^(?:#|(?:data|blob|javascript|mailto|tel|sms|about|chrome|intent):)/i;

export function toProxy(u) {
  return PREFIX + u.protocol.slice(0, -1) + '/' + u.host + u.pathname + u.search + u.hash;
}

// Turn a proxy path (/_px/https/host/path?query) back into the real URL.
export function fromProxy(path) {
  const m = /^\/_px\/(https?)\/([^/?#]+)([^#]*)/.exec(path);
  if (!m) return null;
  let rest = m[3] || '/';
  if (rest[0] === '?') rest = '/' + rest;
  try {
    const u = new URL(`${m[1]}://${m[2]}${rest}`);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

export function rewriteUrl(raw, base) {
  const s = String(raw).trim();
  if (!s || SKIP_RE.test(s) || PROXIED_RE.test(s)) return raw;
  let u;
  try {
    u = new URL(s, base);
  } catch {
    return raw;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
  return toProxy(u);
}

export function rewriteSrcset(value, base) {
  return value
    .split(/,(?=\s*\S)/)
    .map((part) => {
      const m = /^(\s*)(\S+)(.*)$/s.exec(part);
      return m ? m[1] + rewriteUrl(m[2], base) + m[3] : part;
    })
    .join(',');
}

export function rewriteCss(css, base) {
  return css
    .replace(/url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi, (_, q, u) => `url(${q}${rewriteUrl(u, base)}${q})`)
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (_, q, u) => `@import ${q}${rewriteUrl(u, base)}${q}`);
}

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    try {
      return String.fromCodePoint(code);
    } catch {
      return m;
    }
  });
}

function encodeAttr(s) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'background', 'data', 'ping', 'manifest', 'longdesc', 'cite']);
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);
const ATTR_RE = /(\s)([^\s"'<>\/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function getAttr(tag, name) {
  const re = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i');
  const m = re.exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

function rewriteTag(tag, ctx) {
  const nm = /^<([a-zA-Z][^\s\/>]*)/.exec(tag);
  if (!nm) return tag;
  const tagName = nm[1].toLowerCase();

  if (tagName === 'meta') {
    const equiv = (getAttr(tag, 'http-equiv') || '').toLowerCase();
    const name = (getAttr(tag, 'name') || '').toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'content-security-policy-report-only' || name === 'referrer') {
      return '';
    }
    if (equiv === 'refresh') {
      const content = getAttr(tag, 'content');
      if (content) {
        const fixed = content.replace(/(url\s*=\s*['"]?)([^'";]+)/i, (_, p, u) => p + rewriteUrl(u, ctx.base));
        return tag.replace(/(\scontent\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, (_, p) => `${p}"${encodeAttr(fixed)}"`);
      }
    }
    return tag;
  }

  if (tagName === 'base') {
    const href = getAttr(tag, 'href');
    if (href) {
      try {
        ctx.base = new URL(href.trim(), ctx.base).href;
      } catch {}
    }
  }

  const head = nm[0];
  const rest = tag.slice(head.length).replace(ATTR_RE, (full, ws, rawName, eq, dq, sq, uq) => {
    if (eq === undefined) return full;
    const name = rawName.toLowerCase();
    const value = decodeEntities(dq ?? sq ?? uq ?? '');
    if (name === 'integrity') return '';
    if (name === 'data' && tagName !== 'object') return full;
    let out;
    if (URL_ATTRS.has(name)) out = rewriteUrl(value, ctx.base);
    else if (SRCSET_ATTRS.has(name)) out = rewriteSrcset(value, ctx.base);
    else if (name === 'style') out = rewriteCss(value, ctx.base);
    else return full;
    return `${ws}${rawName}="${encodeAttr(out)}"`;
  });
  return head + rest;
}

// One pass over the page. Script, style, textarea and title bodies are kept
// whole so text inside them is never mistaken for tags.
const TOKEN_RE =
  /<!--[\s\S]*?-->|<(script|style|textarea|title)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

export function rewriteHtml(html, pageUrl, injection = '') {
  const ctx = { base: pageUrl };
  let out = html.replace(TOKEN_RE, (full, rawTag, attrs, body) => {
    if (full.startsWith('<!--')) return full;
    if (rawTag) {
      const tag = rawTag.toLowerCase();
      const open = rewriteTag(`<${rawTag}${attrs}>`, ctx);
      const inner = tag === 'style' ? rewriteCss(body, ctx.base) : body;
      return `${open}${inner}</${rawTag}>`;
    }
    return rewriteTag(full, ctx);
  });

  if (injection) {
    const m = /<head\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(out) || /<html\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(out);
    if (m) {
      const at = m.index + m[0].length;
      out = out.slice(0, at) + injection + out.slice(at);
    } else {
      const doctype = /^\s*<!doctype[^>]*>/i.exec(out);
      const at = doctype ? doctype[0].length : 0;
      out = out.slice(0, at) + injection + out.slice(at);
    }
  }
  return out;
}
