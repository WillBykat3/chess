# Web proxy

Type any web address and the site loads through **your own proxy** (for example one from Webshare).
The site is protected by a password, so only you can use your proxy bandwidth.

```
your browser  ->  this server  ->  your Webshare proxy  ->  the website
```

## Why GitHub alone can't run it

GitHub Pages only serves fixed files. A proxy has to run code on a server for every page you open,
so the code lives on GitHub and runs on a host that runs Node.js. The steps below use
**Render**, which has a free plan and deploys straight from this GitHub repo.

## 1. Get your proxy details from Webshare

1. Open the Webshare dashboard, then **Proxy List**.
2. Set **Authentication Method** to **Username/Password**.
   (*IP Authentication* won't work here: it only accepts your own home IP address,
   and the server's IP address is different and can change.)
3. Pick a connection method:
   - **Rotating Proxy Endpoint**: a new IP address on each request. Webshare shows a host
     (`p.webshare.io`), port, username and password.
   - **Direct Connection**: one fixed IP address. Copy one row's IP, port, username and password.
     Pick this if sites keep logging you out, because a rotating IP can look suspicious to them.
4. Put them together like this (use the **HTTP** form, not SOCKS5):

   ```
   http://USERNAME:PASSWORD@HOST:PORT
   ```

   If the password has symbols such as `@ : / # ?`, replace each one with its
   percent code (`@` = `%40`, `:` = `%3A`, `/` = `%2F`, `#` = `%23`, `?` = `%3F`).

Keep this line secret. Never commit it to the repo.

## 2. Deploy on Render (free)

1. Sign in at render.com with your GitHub account.
2. Click **New > Blueprint**, pick this repository, and confirm.
3. Render asks for two values:
   - `SITE_PASSWORD`: a password of your choice (8+ characters). You type it to use the site.
   - `PROXY_URL`: the line from step 1.
4. Wait for the deploy to finish, then open the `onrender.com` address Render gives you.

On the free plan the server goes to sleep after 15 minutes without visits; the next visit
takes about a minute to wake it.

Click **Check my IP** on the home page: it should show a Webshare IP address, not Render's.

## Run it on your own computer instead

Needs Node.js 22.

```bash
npm install
SITE_PASSWORD='choose-a-password' PROXY_URL='http://USERNAME:PASSWORD@HOST:PORT' npm start
```

Then open http://localhost:3000.

## about:blank tab

The home page has an **Open in an about:blank tab** link. It opens a new tab whose address bar
shows `about:blank` and loads the site inside it. Pages you visit there don't show up in the
browser's history. Allow pop-ups for the site if nothing opens.

It only changes what the address bar and history show. Network filters and monitoring software
can still see the connection to this server. Reloading the tab empties it.

## What works and what doesn't

Works well: most normal sites, such as news, Wikipedia, blogs, docs, search results and simple forms.

Often broken or unreliable:
- Google, Microsoft, Discord and other sign-ins, and sites with strong bot checks (captchas, Cloudflare challenges).
- YouTube and other heavy video or streaming sites, live chat and anything using WebSockets.
- Sites that build links with JavaScript in unusual ways (`location.href = "https://..."` jumps out of the proxy).

A rewriting proxy can't make every site work, because each site has to be edited on the fly.

## Safety

- **Don't sign in to important accounts through it** (bank, email, school). Every site you open
  shares this server's address, so one site's scripts could read another site's data inside the proxy.
- If you use it on a school or work network, check their rules first. Getting around a filter can get you in trouble.
- Change `SITE_PASSWORD` in Render's **Environment** settings if you think someone else knows it.

## Tests

```bash
npm test
```

Runs the page-rewriting tests, plus an end-to-end test against a stand-in password-protected
proxy (it also drives a real browser when Playwright is installed).
