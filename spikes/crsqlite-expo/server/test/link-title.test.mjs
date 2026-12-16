import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { Agent, createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import Database from "better-sqlite3";
import { extensionPath } from "@vlcn.io/crsqlite";
import { Hono } from "hono";
import { createLinkResolvers, createLinkTitleResolver, htmlTitle, publicAddress } from "../src/link-title.ts";
import { installApi } from "../src/api.ts";
import { launch } from "./web-helpers.mjs";

const publicDNS = async () => [{ address: "93.184.215.14", family: 4 }];
function fixture(pages, options = {}) {
  const calls = [];
  const request = (url, opts, callback) => {
    const req = new EventEmitter();
    req.destroy = () => { req.destroyed = true; };
    req.end = () => queueMicrotask(() => {
      const page = pages[calls.length];
      calls.push({ url: url.href, opts, req });
      if (!page) { req.emit("error", new Error("network failure")); return; }
      const res = new PassThrough();
      res.statusCode = page.status ?? 200;
      res.headers = { "content-type": "text/html; charset=utf-8", ...page.headers };
      const abort = () => { res.destroy(); req.emit("error", new Error("aborted")); };
      opts.signal.addEventListener("abort", abort, { once: true });
      if (page.stallHeaders) return;
      callback(res);
      if (!page.stall && !res.destroyed) {
        for (const chunk of page.chunks ?? [page.html ?? "<title>Page title</title>"]) res.write(Buffer.from(chunk));
        if (!page.stallBody) res.end();
      }
    });
    return req;
  };
  const { resolveLinkTitle: resolve, resolveLinkArticle: combined } = createLinkResolvers({ resolve: publicDNS, request, ...options });
  return { calls, resolve, combined };
}

test("HTML parsing decodes entities, respects real HTML semantics, ignores scripts/comments and limits titles", () => {
  assert.equal(htmlTitle('<title>Default &amp; &#x1F600;</title><meta content="OG &eacute; &quot;title&quot;" property="og:title">'), 'OG é "title"');
  assert.equal(htmlTitle('<META NAME=twitter:title CONTENT="Twitter &copy;">'), "Twitter ©");
  assert.equal(htmlTitle('<title>  Hello\n World &#0; &lt;safe&gt; </title>'), "Hello World � <safe>");
  assert.equal(htmlTitle('<!-- <meta property="og:title" content="Fake"> --><script>"<meta property=og:title content=Fake>"</script><title>Real</title>'), "Real");
  assert.equal(htmlTitle('<meta property=og:title content=" "><title>Fallback</title>'), "Fallback");
  assert.equal(htmlTitle('<title>' + 'x'.repeat(1000) + '</title>').length, 500);
  assert.equal(htmlTitle('<body><template><title>Not a page title</title></template>'), null);
});

test("SAX title extraction stops at real or implicit body, ignoring inert and raw-text decoys", () => {
  for (const head of [
    '<template><meta property=og:title content=Fake><title>Fake</title></template>',
    '<template><template><title>Fake</title></template><p>Inert body</p></template>',
    '<style><meta property=og:title content=Fake></style>',
    '<noscript><meta property=og:title content=Fake></noscript>',
    '<noframes><title>Fake</title></noframes>',
    '<script><!--<script><meta property=og:title content=Fake></script>--></script>',
  ]) assert.equal(htmlTitle(head + '<title>Real &amp; decoded</title>'), 'Real & decoded', head);
  for (const body of ['</head>', '<body>', '<p>', '<svg>', 'body text']) {
    assert.equal(htmlTitle('<title>Real</title>' + body + '<meta property=og:title content=Fake>'), 'Real', body);
    assert.equal(htmlTitle(body + '<title>Fake</title>'), null, body);
  }
  assert.equal(htmlTitle('<title></title><title>Second title</title>'), null);
  assert.equal(htmlTitle('<title>First</title><title>Second</title>'), 'First');
  assert.equal(htmlTitle('<title>A &lt;meta property=og:title content=Fake&gt; title</title>'), 'A <meta property=og:title content=Fake> title');
});

test("foreign SVG/MathML boundaries conservatively exclude later raw-text and template decoys", () => {
  for (const foreign of ['<svg/>', '<svg>', '<math/>', '<math>']) {
    const decoy = '<template>' + foreign + '</template><script>"<meta property=og:title content=Fake>"</script><title>Real</title>';
    assert.equal(htmlTitle(decoy), null, foreign + ' must use the URL fallback, not the script decoy');
    assert.equal(htmlTitle('<title>Safe before foreign content</title>' + decoy), 'Safe before foreign content', foreign);
    assert.equal(htmlTitle(foreign + '<title>Not a head title</title>'), null, foreign);
  }
});

test("title parsing has a bounded head prefix and ignores late metadata", () => {
  assert.equal(htmlTitle(' '.repeat(32 * 1024) + '<title>Too late</title>'), null);
  assert.equal(htmlTitle('<title>Early</title>' + '<!--' + 'x'.repeat(32 * 1024) + '--><meta property=og:title content=Late>'), 'Early');
  assert.equal(htmlTitle('<script>' + 'x'.repeat(32 * 1024) + '</script><title>Too late</title>'), null);
});

test("malicious nesting and active-formatting reconstruction cannot allocate a DOM or block past a child deadline", () => {
  // The old DOM parser takes ~13s on nested divs and allocates ~241MiB heap
  // on the 16KiB formatting fixture. Keep the proof in a disposable capped child.
  const child = spawnSync(process.execPath, ['--max-old-space-size=128', '--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {htmlTitle} from './src/link-title.ts';
    const formatting = ('<title>ok</title><p>'+Array.from({length:1000},(_,i)=>'<b x='+i+'>').join('')+'</p>'+'<p>x</p>'.repeat(1000)).slice(0,16384);
    const inputs = ['<title>ok</title>'+'<div>'.repeat(50000), formatting,
      '<template>'+formatting.repeat(20), '<!--'+ 'x'.repeat(256*1024)];
    const start=performance.now();
    for (const input of inputs) assert.equal(htmlTitle(input), input.startsWith('<title>')?'ok':null);
    console.log(JSON.stringify({cases:inputs.length,elapsedMs:performance.now()-start,maxRssKiB:process.resourceUsage().maxRSS,heapUsed:process.memoryUsage().heapUsed}));
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 10000 });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, child.stderr);
  const metrics = JSON.parse(child.stdout.trim());
  assert.equal(metrics.cases, 4);
  console.log('SAX_BOUNDED_PARSER ' + JSON.stringify(metrics));
});

test("public-address policy excludes private, reserved, mapped, translation and tunnel IPv4/IPv6", () => {
  for (const ip of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.1.1", "192.168.1.1", "192.0.0.9", "192.0.2.1", "192.88.99.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:808:808", "64:ff9b::808:808", "2001:db8::1", "2001::1", "2002:808:808::1", "3fff::1", "4000::1", "fe80::1%lo", "bad"])
    assert.equal(publicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.215.14", "2606:4700:4700::1111", "2001:4860:4860::8888"]) assert.equal(publicAddress(ip), true, ip);
});

test("fetch pins validated DNS at the actual socket lookup and sends only fixed public headers", async () => {
  const h = fixture([{ html: '<title>Decoded &amp; title</title>' }]);
  assert.equal(await h.resolve("https://example.com/page#fragment"), "Decoded & title");
  const { opts, url } = h.calls[0];
  assert.equal(url, "https://example.com/page");
  assert.equal(opts.agent, false);
  assert.deepEqual(Object.keys(opts.headers).sort(), ["Accept", "Accept-Encoding", "User-Agent"]);
  assert.equal(opts.headers["Accept-Encoding"], "identity");
  assert.equal(opts.maxHeaderSize, 16384);
  assert.equal(opts.method, "GET");
  opts.lookup("example.com", {}, (error, address, family) => {
    assert.equal(error, null); assert.equal(address, "93.184.215.14"); assert.equal(family, 4);
  });
  opts.lookup("example.com", { all: true }, (error, addresses) => {
    assert.equal(error, null); assert.deepEqual(addresses, [{ address: "93.184.215.14", family: 4 }]);
  });
  const v6 = fixture([{}], { resolve: async () => [{ address: "2606:4700:4700::1111", family: 6 }] });
  assert.equal(await v6.resolve("http://example.com"), "Page title");
  v6.calls[0].opts.lookup("example.com", {}, (error, address, family) => {
    assert.equal(address, "2606:4700:4700::1111"); assert.equal(family, 6);
  });
});

test("real Node HTTP socket invokes the pinned lookup while preserving the original Host", async t => {
  const received = [];
  const server = createServer((req, res) => {
    received.push({ host: req.headers.host, url: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      ...(req.url.includes('declared') ? { 'Content-Length': '884583' } : {}),
    });
    if (req.url.startsWith('/large')) {
      // Never finish the response: resolution must stop at the prefix budget,
      // with either a declared large body or chunked transfer encoding.
      res.write('<title>Real large page</title>' + ' '.repeat(256 * 1024));
    } else res.end('<title>Real socket &amp; title</title>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const lookups = [];
  const requests = [];
  const agent = new Agent();
  agent.createConnection = (options, callback) => connect({ ...options, port: server.address().port }, callback);
  t.after(() => agent.destroy());
  const resolve = createLinkTitleResolver({
    resolve: publicDNS,
    // Test-only transport adapter: real http.request calls the production lookup,
    // verifies its public answer, then maps that socket to our offline fixture.
    request: (url, options, callback) => {
      requests.push(url.href);
      assert.equal(options.agent, false);
      return httpRequest(url, { ...options, agent,
        lookup: (host, lookupOptions, cb) => options.lookup(host, lookupOptions, (error, address, family) => {
          lookups.push({ host, all: lookupOptions.all ?? false });
          assert.equal(error, null);
          if (lookupOptions.all) {
            assert.deepEqual(address, [{ address: '93.184.215.14', family: 4 }]);
            cb(null, [{ address: '127.0.0.1', family: 4 }]);
          } else {
            assert.equal(address, '93.184.215.14'); assert.equal(family, 4);
            cb(null, '127.0.0.1', 4);
          }
        }),
      }, callback);
    },
  });
  assert.equal(await resolve('http://public-fixture.invalid/page?x=1#fragment'), 'Real socket & title');
  assert.deepEqual(requests, ['http://public-fixture.invalid/page?x=1']);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].host, 'public-fixture.invalid');
  assert.deepEqual(received, [{ host: 'public-fixture.invalid', url: '/page?x=1', authorization: undefined, cookie: undefined }]);
  for (const suffix of ['declared', 'chunked']) {
    assert.equal(await resolve(`http://public-fixture.invalid/large?${suffix}`), 'Real large page');
  }
});

test("invalid hosts, credentials, ports, schemes and mixed/private DNS never create a socket", async () => {
  const h = fixture([{}]);
  for (const url of ["http://localhost", "http://x.localhost", "http://x.local", "http://127.1", "http://2130706433", "http://0x7f000001", "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[fe80::1%25lo]", "https://user:pass@example.com", "https://example.com:444", "http://example.com:443", "file:///etc/passwd", "javascript:alert(1)"]) {
    assert.equal(await h.resolve(url), url.slice(0, 500));
  }
  assert.equal(h.calls.length, 0);
  for (const resolve of [async () => [], async () => { throw Error("DNS failed"); }, async () => [{ address: "10.0.0.1", family: 4 }], async () => [{ address: "1.1.1.1", family: 4 }, { address: "::1", family: 6 }], async () => [{ address: "1.1.1.1", family: 6 }]]) {
    const bad = fixture([{}], { resolve });
    assert.equal(await bad.resolve("https://example.com/"), "https://example.com/");
    assert.equal(bad.calls.length, 0);
  }
});

test("every redirect is re-resolved and checked, bounded and closed before following", async () => {
  const hosts = [];
  const h = fixture([{ status: 302, headers: { location: "https://other.example/final" } }, {}], {
    resolve: async host => { hosts.push(host); return publicDNS(); },
  });
  assert.equal(await h.resolve("http://example.com/"), "Page title");
  assert.deepEqual(hosts, ["example.com", "other.example"]);
  assert.ok(h.calls[0].req.destroyed);
  for (const location of ["http://127.0.0.1/secret", "http://[::1]/", "http://[::ffff:808:808]/", "https://u:p@other.example/", "https://other.example:8080/"]) {
    const bad = fixture([{ status: 302, headers: { location } }]);
    assert.equal(await bad.resolve("https://example.com/"), "https://example.com/");
    assert.equal(bad.calls.length, 1);
  }
  const rebound = fixture([{ status: 302, headers: { location: "/again" } }, {}], { resolve: async () => rebound.calls.length ? [{ address: "127.0.0.1", family: 4 }] : publicDNS() });
  assert.equal(await rebound.resolve("https://example.com/"), "https://example.com/");
  assert.equal(rebound.calls.length, 1);
  const loop = fixture(Array.from({ length: 8 }, () => ({ status: 302, headers: { location: "/loop" } })));
  assert.equal(await loop.resolve("https://example.com/"), "https://example.com/");
  assert.equal(loop.calls.length, 4);
});

test("large pages retain early titles regardless of Content-Length and close at the byte budget", async () => {
  const prefix = '<html><head><title>Page &amp; title</title><meta property="og:title" content="Preferred title">';
  for (const headers of [{ "content-length": "884583" }, {}]) {
    const h = fixture([{ headers, chunks: [prefix, " ".repeat(300000), '<meta property="og:title" content="Too late">'] }]);
    assert.equal(await h.resolve("https://example.com/"), "Preferred title");
    assert.ok(h.calls[0].req.destroyed);
  }
  // A single oversized chunk is sliced before buffering/parsing too.
  const single = fixture([{ html: prefix + " ".repeat(300000) }]);
  assert.equal(await single.resolve("https://example.com/"), "Preferred title");
});

test("only the bounded prefix supplies titles; split multibyte text still decodes correctly", async () => {
  const late = fixture([{ chunks: [" ".repeat(64), "<title>Too late</title>"] }], { maxBytes: 64 });
  assert.equal(await late.resolve("https://example.com/"), "https://example.com/");
  assert.ok(late.calls[0].req.destroyed);
  const html = Buffer.from('<title>Café 😀</title>');
  const split = fixture([{ chunks: [html.subarray(0, 11), html.subarray(11, 15), html.subarray(15)] }]);
  assert.equal(await split.resolve("https://example.com/"), "Café 😀");
});

test("lookup failures, missing titles, non-HTML and encodings fall back without blocking Save", async () => {
  for (const page of [undefined, { html: "<body>no title</body>" }, { status: 403 }, { headers: { "content-type": "application/json" } }, { headers: { "content-encoding": "gzip" } }, { chunks: ["a".repeat(200000), "b".repeat(200000)] }]) {
    const h = fixture([page]);
    assert.equal(await h.resolve("https://example.com/"), "https://example.com/");
  }
  const h = fixture([{ html: "<title>caf\u00e9</title>", headers: { "content-type": "text/html; charset=unknown" } }]);
  assert.equal(await h.resolve("https://example.com/"), "https://example.com/");
});

test("one deadline covers DNS, headers and a stalled body; at most four requests run concurrently", async () => {
  const dns = fixture([{}], { resolve: () => new Promise(() => {}), timeoutMs: 15 });
  assert.equal(await dns.resolve("https://example.com/"), "https://example.com/");
  assert.equal(dns.calls.length, 0);
  const body = fixture([{ stall: true }], { timeoutMs: 15 });
  assert.equal(await body.resolve("https://example.com/"), "https://example.com/");
  const stall = fixture(Array.from({ length: 4 }, () => ({ stall: true })), { timeoutMs: 30 });
  const running = Array.from({ length: 4 }, () => stall.resolve("https://example.com/"));
  assert.equal(await stall.resolve("https://example.com/fifth"), "https://example.com/fifth");
  assert.equal((await Promise.all(running)).length, 4);
  assert.equal(stall.calls.length, 4);
});

const article = "https://example.com/story";
const wayback = `https://web.archive.org/web/0id_/${article}`;
const waybackReplay = `https://web.archive.org/web/20221025190914id_/${article}`;
const archiveIs = `https://archive.is/newest/${article}`;
const archiveShort = "https://archive.is/Ab12C";
const archiveDated = `https://archive.is/20221025190914/${article}`;
const denied = { status: 403 };
const redirect = location => ({ status: 302, headers: { location } });
const snapshot = (title, original = article) => ({
  html: `<title>${title}</title>`,
  headers: { "memento-datetime": "Tue, 25 Oct 2022 19:09:14 GMT", link: `<${original}>; rel="original"` },
});
const urls = h => h.calls.map(c => c.url);

test("archives are opt-in and never queried if the original supplies a title", async () => {
  for (const option of [undefined, false]) {
    const off = fixture([denied, redirect(waybackReplay), snapshot("Do not share")]);
    assert.equal(await off.resolve(article, option), article);
    assert.deepEqual(urls(off), [article]);
  }
  for (const title of ["Internet Archive", "Access Denied: A History of Censorship"]) {
    const direct = fixture([{ html: `<title>${title}</title>` }]);
    assert.equal(await direct.resolve(article, true), title);
    assert.deepEqual(urls(direct), [article]);
  }
});

test("a URL placeholder from the page or a replay does not stop archive fallback", async () => {
  const h = fixture([{ html: `<title>${article}</title>` }, redirect(waybackReplay), snapshot(article), redirect(archiveShort), snapshot("Archived story")]);
  assert.equal(await h.resolve(article, true), "Archived story");
  assert.deepEqual(urls(h), [article, wayback, waybackReplay, archiveIs, archiveShort]);
});

test("live HTTP 200 challenges use the URL or, when opted in, the verified replay title", async () => {
  for (const page of [
    { headers: { "cf-mitigated": "Challenge" } },
    { html: "<title>Just a moment…</title>" },
    { html: '<meta property=og:title content="Generic site"><title> Just a moment&hellip; </title>' },
    { html: "<title>Attention Required! | Cloudflare</title>" },
  ]) {
    const off = fixture([page]);
    assert.equal(await off.resolve(article), article);
    assert.deepEqual(urls(off), [article]);
    const on = fixture([page, redirect(waybackReplay), snapshot("Archived story")]);
    assert.equal(await on.resolve(article, true), "Archived story");
    assert.deepEqual(urls(on), [article, wayback, waybackReplay]);
  }
});

test("live redirects cannot share with the configured providers; opt-in uses the original URL through fallback", async () => {
  for (const location of ["https://web.archive.org/save/private?secret=redirect", "//ARCHIVE.IS./Ab12C?secret=redirect"]) {
    const hosts = [];
    const off = fixture([redirect("https://other.example/moved"), redirect(location), {}], {
      resolve: async host => { hosts.push(host); return publicDNS(); },
    });
    assert.equal(await off.resolve(article), article);
    assert.deepEqual(urls(off), [article, "https://other.example/moved"]);
    assert.deepEqual(hosts, ["example.com", "other.example"]);
    const on = fixture([redirect(location), redirect(waybackReplay), snapshot("Archived story")]);
    assert.equal(await on.resolve(article, true), "Archived story");
    assert.deepEqual(urls(on), [article, wayback, waybackReplay]);
  }
  const queried = article + "?secret=original";
  const skip = fixture([redirect(archiveShort + "?secret=redirect"), {}]);
  assert.equal(await skip.resolve(queried, true), queried);
  assert.deepEqual(urls(skip), [queried]);
});

test("explicitly pasted archive URLs are still eligible for direct title lookup", async () => {
  for (const url of [waybackReplay, archiveShort + "?explicit=1"]) {
    const h = fixture([{ html: "<title>Archived page</title>" }]);
    assert.equal(await h.resolve(url), "Archived page");
    assert.deepEqual(urls(h), [url]);
  }
});

test("Wayback then archive.is prefer matching existing captures and never forward the fragment or redirect destination", async () => {
  const originalRedirect = "https://other.example/signed?secret=origin-only";
  const viaWayback = fixture([redirect(originalRedirect), denied, redirect(waybackReplay), snapshot("Wayback &amp; title")]);
  assert.equal(await viaWayback.resolve(`${article}#private-note`, true), "Wayback & title");
  assert.deepEqual(urls(viaWayback), [article, originalRedirect, wayback, waybackReplay]);
  for (const archiveReplay of [archiveShort, archiveDated, `https://archive.is/2022.10.25-190914/${article}`]) {
    const viaArchiveIs = fixture([{ html: "<body>No title</body>" }, { status: 404 }, redirect(archiveReplay), snapshot("archive.is title")]);
    assert.equal(await viaArchiveIs.resolve(article, true), "archive.is title");
    assert.deepEqual(urls(viaArchiveIs), [article, wayback, archiveIs, archiveReplay]);
    assert.ok(viaArchiveIs.calls.every(({ opts }) => opts.method === "GET" && opts.agent === false && !opts.headers.Cookie && !opts.headers.Referer));
  }
});

test("archive sharing skips query URLs, unsupported URLs and non-public original DNS", async () => {
  for (const suffix of ["?password=private", "?", "?password=private#fragment"]) {
    const h = fixture([denied]);
    assert.equal(await h.resolve(article + suffix, true), article + suffix);
    assert.deepEqual(urls(h), [(article + suffix).split("#")[0]]);
  }
  for (const value of ["http://localhost/story", "http://127.0.0.1/story", "https://user:pass@example.com/story", "https://example.com:444/story", "file:///story"]) {
    const h = fixture([denied]);
    assert.equal(await h.resolve(value, true), value);
    assert.equal(h.calls.length, 0);
  }
  const hosts = [];
  const mixed = fixture([denied], { resolve: async host => {
    hosts.push(host);
    return [...await publicDNS(), { address: "10.0.0.1", family: 4 }];
  } });
  assert.equal(await mixed.resolve(article, true), article);
  assert.deepEqual(hosts, ["example.com"]);
  assert.equal(mixed.calls.length, 0);
});

test("archives cannot follow redirects to unrelated, nonpublic, non-replay, credentialed or query targets", async () => {
  for (const location of ["https://attacker.example/", "http://127.0.0.1/", waybackReplay.replace("example.com", "other.example"),
    waybackReplay.replace("https://web", "https://x:y@web"), waybackReplay + "?secret=untrusted", "https://web.archive.org/save/" + article,
    waybackReplay.replace("id_/", "/")]) {
    const h = fixture([denied, redirect(location), denied]);
    assert.equal(await h.resolve(article, true), article);
    assert.deepEqual(urls(h), [article, wayback, archiveIs]);
  }
  for (const location of ["https://archive.ph/Ab12C", "/submit/", "/newest/https://other.example/", archiveDated.replace("example.com", "other.example"), archiveShort + "?secret=untrusted"]) {
    const h = fixture([denied, denied, redirect(location)]);
    assert.equal(await h.resolve(article, true), article);
    assert.deepEqual(urls(h), [article, wayback, archiveIs]);
  }
});

test("only verified snapshot titles count, not archive lookup wrappers, unbound IDs or interstitials", async () => {
  const challenged = snapshot("Challenge header on a plausible title");
  for (const page of [snapshot("Wrong original", "https://other.example/"), { html: "<title>Archive.is search</title>" },
    { ...snapshot("Blocked snapshot"), status: 403 }, snapshot("Just a moment…"), snapshot("Wayback Machine"),
    { ...challenged, headers: { ...challenged.headers, "x-archive-orig-cf-mitigated": "challenge" } },
    { html: "<title>Unbound capture</title>", headers: { "memento-datetime": snapshot("x").headers["memento-datetime"] } }]) {
    const h = fixture([denied, snapshot("Wayback search wrapper"), redirect(archiveShort), page]);
    assert.equal(await h.resolve(article, true), article);
    assert.deepEqual(urls(h), [article, wayback, archiveIs, archiveShort]);
  }
  const wrapper = fixture([denied, redirect(waybackReplay), { html: "<title>Archive toolbar</title>" }, snapshot("archive.is index")]);
  assert.equal(await wrapper.resolve(article, true), article);
  assert.deepEqual(urls(wrapper), [article, wayback, waybackReplay, archiveIs]);
});

test("Memento original relations bind the exact URL across Link parameters and relation lists", async () => {
  const wrong = "https://other.example/a,b";
  const bound = snapshot("Bound title");
  const page = link => ({ ...bound, headers: { ...bound.headers, link } });
  for (const link of [
    `<${article}>; rel=original`,
    `<${article}>; type="text/html"; rel=original; foo=bar`,
    `<${wrong}>; rel=alternate; title="Not an original, with a ; semicolon and a \\"quote\\"", <${article}>; rel="alternate Original"; type="text/html"`,
    `<${article}>; rel="original", <${article}>; title="Same URL"; rel=original`,
    `, \t<${wrong}>; rel=alternate, , <${article}>; rel=original,\t, `,
  ]) {
    const h = fixture([denied, denied, redirect(archiveShort), page(link)]);
    assert.equal(await h.resolve(article, true), "Bound title", link);
    assert.deepEqual(urls(h), [article, wayback, archiveIs, archiveShort]);
  }
  for (const link of [`<${wrong}>; title=original; rel="alternate x-original"`, ", \t, "]) {
    const unbound = fixture([denied, denied, redirect(archiveShort), page(link)]);
    assert.equal(await unbound.resolve(article, true), article);
    const dated = fixture([denied, redirect(waybackReplay), page(link)]);
    assert.equal(await dated.resolve(article, true), "Bound title");
  }
  for (const link of [
    `<${wrong}>; type="text/html"; rel=original`,
    `<${wrong}>; type="text/html"; rel="alternate original", <${article}>; rel="original"`,
    `, <${article}>; rel="original", , <${wrong}>; title="Wrong"; rel=original, `,
    `<${article}>; rel="original" <${article}>; rel="original"`,
    `<${article}>; rel="original"; rel=alternate`,
    `<${article}>; rel="original"; anchor="${wrong}"`,
    `<${article}>; rel="original"; title="unterminated`,
    `<${article}>; rel="original"; title="${"x".repeat(16384)}"`,
  ]) {
    const h = fixture([denied, redirect(waybackReplay), page(link), redirect(archiveShort), page(link)]);
    assert.equal(await h.resolve(article, true), article, link.slice(0, 120));
    assert.deepEqual(urls(h), [article, wayback, waybackReplay, archiveIs, archiveShort]);
  }
});

test("archive connections are pinned and revalidated, with bounded redirects and snapshot bytes", async () => {
  const hosts = [];
  const h = fixture([denied, redirect(waybackReplay), redirect(archiveShort), snapshot("Archived story")], { resolve: async host => {
    hosts.push(host);
    return hosts.length === 3 ? [{ address: "127.0.0.1", family: 4 }] : publicDNS();
  } });
  assert.equal(await h.resolve(article, true), "Archived story");
  assert.deepEqual(hosts, ["example.com", "web.archive.org", "web.archive.org", "archive.is", "archive.is"]);
  assert.deepEqual(urls(h), [article, wayback, archiveIs, archiveShort]);
  h.calls[3].opts.lookup("archive.is", {}, (error, address) => { assert.equal(error, null); assert.equal(address, "93.184.215.14"); });
  const loop = fixture([denied, ...Array.from({ length: 4 }, () => redirect(waybackReplay)), denied]);
  assert.equal(await loop.resolve(article, true), article);
  assert.deepEqual(urls(loop), [article, wayback, waybackReplay, waybackReplay, waybackReplay, archiveIs]);
  const large = fixture([denied, redirect(waybackReplay), { ...snapshot("Early"), chunks: ["<title>Early</title>", " ".repeat(32768), "<meta property=og:title content=Late>"] }]);
  assert.equal(await large.resolve(article, true), "Early");
  assert.ok(large.calls[2].req.destroyed);
});

test("per-source deadlines recover from stalls without releasing the lookup concurrency slot early", async () => {
  const timeout = fixture([{ stall: true }, redirect(waybackReplay), { ...snapshot("Stalled capture"), stall: true }, redirect(archiveShort), snapshot("Next source")], { timeoutMs: 30 });
  assert.equal(await timeout.resolve(article, true), "Next source");
  assert.deepEqual(urls(timeout), [article, wayback, waybackReplay, archiveIs, archiveShort]);
  const saturated = fixture([...Array(4).fill(denied), ...Array(4).fill({ stallHeaders: true }), ...Array(4).fill(denied)], { timeoutMs: 65 });
  const running = Array.from({ length: 4 }, () => saturated.resolve(article, true));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saturated.calls.length, 8);
  assert.equal(await saturated.resolve("https://example.com/fifth", true), "https://example.com/fifth");
  assert.deepEqual(await Promise.all(running), Array(4).fill(article));
  assert.deepEqual(urls(saturated), [...Array(4).fill(article), ...Array(4).fill(wayback), ...Array(4).fill(archiveIs)]);
});

const paragraph = "The seed library distributes locally adapted plants to gardeners, who return part of each harvest for next year's collections.";
const post = `<article><p>${paragraph}</p></article>`;
const noArticle = { title: null, article_text: null };

test("combined resolution gets both fields in one direct fetch, without needing a title for success", async () => {
  for (const [head, title] of [["<title>A field guide</title>", "A field guide"], ["", null], [`<title>${article}</title>`, null]]) {
    const h = fixture([{ html: head + post }, denied]);
    assert.deepEqual(await h.combined(`${article}#private-note`), { title, article_text: paragraph, article_html: post });
    assert.deepEqual(urls(h), [article]);
    assert.deepEqual(Object.keys(h.calls[0].opts.headers).sort(), ["Accept", "Accept-Encoding", "User-Agent"]);
    assert.match(h.calls[0].opts.headers.Accept, /text\/plain/);
  }
  const plain = fixture([{ headers: { "content-type": "text/plain; charset=utf-8" }, chunks: ["Café program\r\n\r\n", " Our seed guide. \r\n"] }, denied]);
  assert.deepEqual(await plain.combined(article), { title: null, article_text: "Café program\n\nOur seed guide." });
  assert.deepEqual(urls(plain), [article]);
});

test("article images use the final direct URL or original replay source without fetching subresources", async () => {
  const html = `<article><p>${paragraph}</p><img src="photo.jpg" onerror="bad()"></article>`;
  const direct = fixture([redirect("https://reader.example/books/story"), { html }]);
  const replay = fixture([denied, redirect(waybackReplay), { ...snapshot("Archived"), html }]);
  const page = await direct.combined(article);
  assert.match(page.article_html, /src="https:\/\/reader.example\/books\/photo.jpg"/);
  assert.doesNotMatch(page.article_html, /onerror|bad\(/);
  assert.match((await replay.combined(article)).article_html, /src="https:\/\/example.com\/photo.jpg"/);
  const pasted = fixture([{ html }]);
  assert.match((await pasted.combined(waybackReplay)).article_html, /src="https:\/\/example.com\/photo.jpg"/);
  assert.deepEqual(urls(pasted), [waybackReplay]);
  assert.deepEqual(urls(direct), [article, "https://reader.example/books/story"]);
  assert.deepEqual(urls(replay), [article, wayback, waybackReplay]);
});

test("combined archives fill vacant fields in order, without replacing an earlier good field", async () => {
  const saved = snapshot("Later title");
  const long = `<title>Later title</title><!-- ${"padding ".repeat(10000)} -->${post}`;
  const fromWayback = fixture([{ html: "<title>Live title</title>" }, redirect(waybackReplay), { ...saved, html: long }]);
  assert.deepEqual(await fromWayback.combined(article), { title: "Live title", article_text: paragraph, article_html: post });
  assert.deepEqual(urls(fromWayback), [article, wayback, waybackReplay]);

  const fromBoth = fixture([denied, redirect(waybackReplay), snapshot("First title"), redirect(archiveShort), { ...saved, html: long }]);
  assert.deepEqual(await fromBoth.combined(article), { title: "First title", article_text: paragraph, article_html: post });
  assert.deepEqual(urls(fromBoth), [article, wayback, waybackReplay, archiveIs, archiveShort]);

  const noBody = fixture([denied, redirect(waybackReplay), snapshot("Only title"), denied]);
  assert.deepEqual(await noBody.combined(article), { title: "Only title", article_text: null });
});

test("a walled lead and recommendations cannot stop fallback or replace an article with a preview", async () => {
  const preview = `<title>Real headline</title><article><p>${paragraph}</p><h2>More from this section</h2>
    <div>${paragraph.repeat(8)}</div></article>`;
  const pageState = '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"walled":true,"paywallCheck":{"shouldDropPaywall":false}}}}</script>';
  const wallInfo = '<script>\n window.wallInfo = {"status":"walled","type":"walled-regwall","props":{"numberOfElements":1}};\n</script>';
  const saved = snapshot("Fallback title");
  for (const html of [preview + pageState, preview + wallInfo, `<head>${pageState}<title>Real headline</title></head><body>${post}</body>`]) {
    const fallback = fixture([denied, redirect(waybackReplay), { ...saved, html }, redirect(archiveShort), { ...saved, html: saved.html + post }]);
    assert.deepEqual(await fallback.combined(article), { title: "Real headline", article_text: paragraph, article_html: post });
    assert.deepEqual(urls(fallback), [article, wayback, waybackReplay, archiveIs, archiveShort]);
  }
  const miss = fixture([{ html: preview + pageState }, redirect(waybackReplay), { ...saved, html: preview + wallInfo }, redirect(archiveShort), snapshot("example.com")]);
  assert.deepEqual(await miss.combined(article), { title: "Real headline", article_text: null });
  assert.deepEqual(urls(miss), [article, wayback, waybackReplay, archiveIs, archiveShort]);
  const empty = fixture([denied, denied, redirect(archiveShort), snapshot("example.com")]);
  assert.deepEqual(await empty.combined(article), noArticle);
  const privateLink = fixture([{ html: preview + pageState }]);
  assert.deepEqual(await privateLink.combined(article + "?private=1"), { title: "Real headline", article_text: null });
  assert.deepEqual(urls(privateLink), [article + "?private=1"]);
});

test("combined replay requires a bound capture, public unqueried original, and read-only paths", async () => {
  const snapshotWithBody = snapshot("Looks good", "https://other.example/");
  const h = fixture([denied, redirect(waybackReplay), { ...snapshotWithBody, html: snapshotWithBody.html + post }, redirect(archiveShort), { html: post }]);
  assert.deepEqual(await h.combined(article), noArticle);
  assert.deepEqual(urls(h), [article, wayback, waybackReplay, archiveIs, archiveShort]);
  for (const blocked of ["http://127.0.0.1/story", `https://web.archive.org/save/${article}`, "https://archive.today/submit/"]) {
    const h = fixture([{ html: post }]);
    assert.deepEqual(await h.combined(blocked), noArticle);
    assert.equal(h.calls.length, 0);
  }
  const pasted = fixture([{ html: `<title>Existing capture</title>${post}` }]);
  assert.deepEqual(await pasted.combined(waybackReplay), { title: "Existing capture", article_text: paragraph, article_html: post });
  assert.deepEqual(urls(pasted), [waybackReplay]);
  const blockedCapture = fixture([{ html: `<title>Original</title>${post}`, headers: { "x-archive-orig-cf-mitigated": "challenge" } }, denied, denied]);
  assert.deepEqual(await blockedCapture.combined(waybackReplay), noArticle);
  const saveRedirect = fixture([redirect(`https://web.archive.org/save/${article}`), denied, denied]);
  assert.deepEqual(await saveRedirect.combined(waybackReplay), noArticle);
  assert.equal(saveRedirect.calls.some(c => c.url.includes("/save/")), false);
  for (const suffix of ["?", "?private=token#secret"]) {
    const h = fixture([redirect(`https://archive.ph/Ab12C${suffix}`)]);
    assert.deepEqual(await h.combined(article + suffix), noArticle);
    assert.deepEqual(urls(h), [(article + suffix).split("#")[0]]);
  }
});

test("combined rejects challenge, interstitial and incomplete bodies but retains a complete title on a partial response", async () => {
  const good = "<title>Live title</title>" + post;
  for (const input of [
    { page: { chunks: [good, "x"] }, options: { maxBytes: Buffer.byteLength(good) } },
    { page: { html: good, headers: { "content-length": String(Buffer.byteLength(good) + 1) } } },
    { page: { html: good, headers: { "content-range": "bytes 0-99/300" } } },
    { page: { html: good, stallBody: true }, options: { timeoutMs: 30 } },
  ]) {
    const h = fixture([input.page, denied, denied], input.options);
    assert.deepEqual(await h.combined(article), { title: "Live title", article_text: null });
    assert.deepEqual(urls(h), [article, wayback, archiveIs]);
  }
  const atLimit = fixture([{ html: good }], { maxBytes: Buffer.byteLength(good) });
  assert.deepEqual(await atLimit.combined(article), { title: "Live title", article_text: paragraph, article_html: post });
  const partialTitle = fixture([{ html: "<title>Partial ti", stallBody: true }, denied, denied], { timeoutMs: 30 });
  assert.deepEqual(await partialTitle.combined(article), noArticle);
  for (const page of [
    { html: '<meta property="og:title" content="Plausible"><title>Just a moment…</title>' + post },
    { html: good, headers: { "cf-mitigated": "challenge" } },
    { html: good, status: 206 },
    { html: `<main><h1>Verify you are human</h1><div>${paragraph.repeat(3)}</div></main>` },
    { html: '<main><h1>Site</h1><p>Verify you are human before proceeding to the requested site, and then we will automatically redirect you.</p></main>' },
  ]) {
    const saved = snapshot("Wayback Machine");
    const h = fixture([page, redirect(waybackReplay), { ...saved, html: saved.html + post }, denied]);
    assert.deepEqual(await h.combined(article), noArticle);
    assert.deepEqual(urls(h), [article, wayback, waybackReplay, archiveIs]);
  }
});

test("combined and legacy lookups share the four-lookup cap", async () => {
  const h = fixture([...Array(4).fill({ stallHeaders: true }), ...Array(4).fill(denied)], { timeoutMs: 30 });
  const running = [h.resolve(article), h.combined(article), h.resolve(article), h.combined(article)];
  assert.equal(await h.resolve(article + "-saturated"), article + "-saturated");
  assert.deepEqual(await h.combined(article + "-saturated"), noArticle);
  await Promise.all(running);
  assert.deepEqual(urls(h).slice(0, 4), Array(4).fill(article));
  assert.deepEqual(urls(h).slice(4).sort(), [wayback, wayback, archiveIs, archiveIs].sort());
});

test("authenticated metadata route never acquires SQLite, forwards only URL and opt-in, and performs no mutation", async () => {
  const app = new Hono();
  const resolved = [];
  installApi(app, { use() { throw Error("Metadata must not acquire DB"); } }, "owner", () => { throw Error("No notification"); }, null, async (...args) => { resolved.push(args); return "Fixture page"; });
  for (const fields of [{}, { archiveFallback: false }, { archiveFallback: true }]) {
    const res = await app.request("http://localhost/api/link-title", {
      method: "POST", headers: { "X-Auth-User": "owner", "X-Stash-Request": "1", "Content-Type": "application/json", Authorization: "Basic private" },
      body: JSON.stringify({ url: "https://example.com", ...fields }),
    });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { title: "Fixture page" });
  }
  assert.deepEqual(resolved, [["https://example.com/", false], ["https://example.com/", false], ["https://example.com/", true]]);
});

test("one authenticated metadata request can resolve an existing snapshot after the live page and Wayback miss, without SQLite", async () => {
  const url = `${article}#private-note`;
  for (const found of [true, false]) {
    const h = fixture([denied, denied, ...(found ? [redirect(archiveShort), snapshot("Archived story")] : [denied])]);
    const app = new Hono();
    installApi(app, { use() { throw Error("Metadata must not acquire DB"); } }, "owner", () => { throw Error("No notification"); }, null, h.resolve);
    const res = await app.request("http://localhost/api/link-title", {
      method: "POST", headers: { "X-Auth-User": "owner", "X-Stash-Request": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ url, archiveFallback: true }),
    });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { title: found ? "Archived story" : url });
    assert.deepEqual(urls(h), [article, wayback, archiveIs, ...(found ? [archiveShort] : [])]);
  }
});

test("saved title refresh only changes the observed link and rejects stale lookups", async t => {
  const h = await launch(t);
  const { id: folderId } = await h.json("/folders", "POST", { name: "Reading" });
  const url = "https://example.com/story";
  const { id } = await h.json("/items", "POST", { type: "url", content: url, folderId });
  const path = `/items/${id}`;
  const patch = { title: "Fetched title", ifLink: { url, title: null } };
  await h.json(path, "PATCH", { archived: true });
  const db = new Database(join(h.tmp, "stash-backend"));
  db.loadExtension(extensionPath);
  try {
    db.prepare("UPDATE sync_items SET description=?, article_text=? WHERE id=?").run("Saved description", "Saved article", id);
    const before = await h.json(path);
    assert.equal(before.article_text, "Saved article");
    assert.equal((await h.api(path, "PATCH", { ...patch, content: url })).status, 400);
    assert.equal((await h.api(path, "PATCH", { ...patch, ifLink: { url } })).status, 400);
    assert.equal((await h.api(path, "PATCH", { ...patch, ifLink: { url, title: 42 } })).status, 400);
    await h.json(path, "PATCH", patch);
    const updated = await h.json(path);
    assert.notEqual(updated.articleRevision, before.articleRevision);
    assert.deepEqual(updated, { ...before, title: patch.title, articleRevision: updated.articleRevision });
    assert.equal((await h.api(path, "PATCH", { ...patch, title: "Late result" })).status, 409);
    const changed = url + "-edited";
    await h.json(path, "PATCH", { content: changed, title: null, ifArticleRevision: updated.articleRevision });
    assert.equal((await h.api(path, "PATCH", patch)).status, 409);
    const { articleRevision, ...edited } = await h.json(path);
    assert.notEqual(articleRevision, updated.articleRevision);
    assert.deepEqual({ ...edited, articleRevision }, { ...before, content: changed, article_text: null, articleRevision });
    db.prepare("UPDATE sync_items SET content=? WHERE id=?").run("legacy-invalid-url", id);
    assert.equal((await h.api(path, "PATCH", patch)).status, 409);
    assert.deepEqual(await h.json(path), { ...edited, content: null });
  } finally {
    db.prepare("SELECT crsql_finalize()").get();
    db.close();
  }
});

test("real metadata route inherits auth, CSRF, body limits and validation; private URL lookup is read-only fallback", async t => {
  const h = await launch(t);
  const before = await (await fetch(h.base + "/healthz")).json();
  assert.equal((await fetch(h.base + "/api/link-title", { method: "POST" })).status, 401);
  for (const headers of [{ "X-Stash-Request": "" }, { Origin: "https://attacker.example" }, { "Sec-Fetch-Site": "cross-site" }])
    assert.equal((await h.api("/link-title", "POST", { url: "https://example.com/" }, headers)).status, 403);
  for (const data of [{}, { url: "file:///etc/passwd" }, { url: "https://u:p@example.com" }, { url: "https://example.com", auth: "bad" },
    ...["true", null, 1, {}].map(archiveFallback => ({ url: "https://example.com", archiveFallback }))])
    assert.equal((await h.api("/link-title", "POST", data)).status, 400);
  assert.equal((await h.api("/link-title", "POST", { url: "a".repeat(70000) })).status, 413);
  assert.deepEqual(await h.json("/link-title", "POST", { url: "http://127.0.0.1/", archiveFallback: true }), { title: "http://127.0.0.1/" });
  const after = await (await fetch(h.base + "/healthz")).json();
  assert.deepEqual(after, before);
});
