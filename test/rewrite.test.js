import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rewriteUrl, rewriteHtml, rewriteCss, rewriteSrcset, fromProxy, toProxy } from '../rewrite.js';

const base = 'https://example.com/dir/page.html?x=1';

test('rewriteUrl handles absolute, relative and root paths', () => {
  assert.equal(rewriteUrl('https://other.org/a?b=1#h', base), '/_px/https/other.org/a?b=1#h');
  assert.equal(rewriteUrl('img.png', base), '/_px/https/example.com/dir/img.png');
  assert.equal(rewriteUrl('/root', base), '/_px/https/example.com/root');
  assert.equal(rewriteUrl('//cdn.net/x.js', base), '/_px/https/cdn.net/x.js');
  assert.equal(rewriteUrl('http://plain.org:8080/', base), '/_px/http/plain.org:8080/');
});

test('rewriteUrl leaves special and already-proxied URLs alone', () => {
  for (const u of ['#top', 'javascript:void(0)', 'data:image/png;base64,AA', 'mailto:a@b.c', '', '/_px/https/a.com/']) {
    assert.equal(rewriteUrl(u, base), u);
  }
});

test('fromProxy reverses toProxy', () => {
  const u = new URL('https://a.com:444/p/q?r=1');
  assert.equal(fromProxy(toProxy(u)).href, u.href);
  assert.equal(fromProxy('/_px/https/a.com').href, 'https://a.com/');
  assert.equal(fromProxy('/_px/https/a.com?q=1').href, 'https://a.com/?q=1');
  assert.equal(fromProxy('/_px/ftp/a.com/'), null);
  assert.equal(fromProxy('/elsewhere'), null);
});

test('rewriteHtml rewrites attributes, styles and keeps scripts intact', () => {
  const html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<link rel="stylesheet" href="/s.css" integrity="sha384-abc"><style>body{background:url('/bg.png')}</style></head>
<body><a href="page2.html?a=1&amp;b=2">x</a><img srcset="a.png 1x, /b.png 2x" src=c.png>
<div style="background:url(&quot;/d.png&quot;)"></div>
<script src="/app.js"></script><script>var src = "/not-touched"; if (a<b) {}</script>
<form action="/search"><input></form><!-- <a href="/comment"> --></body></html>`;
  const out = rewriteHtml(html, base, '<!--INJ-->');
  assert.match(out, /<head><!--INJ-->/);
  assert.doesNotMatch(out, /Content-Security-Policy/);
  assert.doesNotMatch(out, /integrity/);
  assert.match(out, /href="\/_px\/https\/example\.com\/s\.css"/);
  assert.match(out, /url\('\/_px\/https\/example\.com\/bg\.png'\)/);
  assert.match(out, /href="\/_px\/https\/example\.com\/dir\/page2\.html\?a=1&amp;b=2"/);
  assert.match(out, /srcset="\/_px\/https\/example\.com\/dir\/a\.png 1x, \/_px\/https\/example\.com\/b\.png 2x"/);
  assert.match(out, /src="\/_px\/https\/example\.com\/dir\/c\.png"/);
  assert.match(out, /style="background:url\(&quot;\/_px\/https\/example\.com\/d\.png&quot;\)"/);
  assert.match(out, /<script src="\/_px\/https\/example\.com\/app\.js"><\/script>/);
  assert.match(out, /var src = "\/not-touched"; if \(a<b\) \{\}/);
  assert.match(out, /action="\/_px\/https\/example\.com\/search"/);
  assert.match(out, /<!-- <a href="\/comment"> -->/);
});

test('rewriteHtml follows <base href>', () => {
  const out = rewriteHtml('<head><base href="https://cdn.example.org/assets/"></head><img src="x.png">', base);
  assert.match(out, /<base href="\/_px\/https\/cdn\.example\.org\/assets\/">/);
  assert.match(out, /src="\/_px\/https\/cdn\.example\.org\/assets\/x\.png"/);
});

test('rewriteHtml handles meta refresh and pages without <head>', () => {
  const out = rewriteHtml('<meta http-equiv="refresh" content="0; url=/next">hi', base, '<i>');
  assert.match(out, /content="0; url=\/_px\/https\/example\.com\/next"/);
  assert.ok(out.startsWith('<i>'));
});

test('rewriteCss and rewriteSrcset', () => {
  assert.equal(rewriteCss('@import "a.css"; x{y:url(b.png)}', base), '@import "/_px/https/example.com/dir/a.css"; x{y:url(/_px/https/example.com/dir/b.png)}');
  assert.equal(rewriteSrcset('a.png 100w,b.png 200w', base), '/_px/https/example.com/dir/a.png 100w,/_px/https/example.com/dir/b.png 200w');
});
