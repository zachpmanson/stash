import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { MAX_ARTICLE_INPUT, htmlArticle, htmlArticleText, plainArticleText, savedArticleHtml, savedArticleText } from "../src/article-text.ts";

const one = "The first paragraph tells the reader what happened and why it was significant.";
const two = "The second paragraph adds context, with names and other details about the event.";

test("WordPress entry prose wins over large comments, metadata and boilerplate", () => {
  const html = `<!doctype html><html><head><title>Example</title></head><body>
    <nav><p>${"Navigation and links for all sections. ".repeat(12)}</p></nav>
    <div class="entry">
      <p>${one}</p><p>The second paragraph adds <em>context</em>, with names and other details about the event.</p>
      <p class="postmetadata alt">RSS, trackbacks and more information about comments follow this post.</p>
      <div id="comments"><p>${("A reader comment with its own story and more details. ").repeat(7000)}</p></div>
      <aside><p>${"Readers also liked this article. ".repeat(12)}</p></aside>
    </div>
    <section id="comments"><p>${("More comments after the entry. ").repeat(7000)}</p></section>
    <footer>Copyright</footer></body></html>`;
  assert.ok(html.length > 500_000 && html.length < MAX_ARTICLE_INPUT);
  assert.equal(htmlArticleText(html), `${one}\n\n${two}`);
});

test("semantic and generic prose preserve paragraph boundaries, not invisible content or links-only layouts", () => {
  const hidden = `<div hidden>${one}</div><p aria-hidden=true>${two}</p><p style="display: none">${one}</p>`;
  for (const wrap of [text => `<article>${text}</article>`, text => `<main>${text}</main>`, text => `<div>${text}</div>`, text => text]) {
    const html = `<header><nav>Site nav</nav></header>${wrap(`<p>${one}<p>${two}</p>${hidden}`)}`;
    assert.equal(htmlArticleText(html), `${one}\n\n${two}`);
  }
  assert.equal(htmlArticleText(`<article><p>${one}</p><p hidden>Hidden<p>${two}</p></article>`), `${one}\n\n${two}`);
  assert.equal(htmlArticleText(`<main><p><a href="https://other.example/">${one.repeat(4)}</a></p></main>`), null);
  for (const lead of ["404 Not Found", "Please enable JavaScript and cookies to continue", "Subscribe to continue reading", "Verify you are human"]) {
    assert.equal(htmlArticleText(`<main><h1>${lead}</h1><p>${one}</p></main>`), null, lead);
    assert.equal(plainArticleText(`${lead}\n\n${one}`), null, lead);
  }
});

test("preview detection uses explicit active page state, not length, subscription metadata or article prose", () => {
  const short = `<article><p>${one}</p></article>`;
  for (const extra of [
    '<script type="application/ld+json">{"isAccessibleForFree":false}</script>',
    '<script id="__NEXT_DATA__">{"props":{"pageProps":{"walled":false,"featureFlags":{"walled":true}}}}</script>',
    '<script id="__NEXT_DATA__">{"props":{"pageProps":{"walled":true,"paywallCheck":{"shouldDropPaywall":true}}}}</script>',
    '<script id="__NEXT_DATA__">invalid JSON</script>',
    '<script>window.wallInfo = {"status":"open"};</script>',
    '<pre>window.wallInfo = {"status":"walled"};</pre>',
    '<template><script>window.wallInfo = {"status":"walled"};</script></template>',
    '<script type="text/plain">window.wallInfo = {"status":"walled"};</script>',
  ]) assert.equal(htmlArticleText(short + extra), one);
  const walled = short + '<script>window.wallInfo = {"status":"walled"};</script>';
  assert.equal(htmlArticleText(walled), null);
  assert.equal(savedArticleText(walled), one, "never reinterpret an already saved Android copy as a failed fetch");
});

test("saved Android HTML accepts fragments, including short text and multiple sibling nodes", () => {
  assert.equal(savedArticleText("A single &amp; short line."), "A single & short line.");
  assert.equal(savedArticleText(`<p>First <em>item</em><br>more.</p><div>Second&nbsp;item</div><p>Third &#x1F331;</p>`),
    "First item\nmore.\n\nSecond item\n\nThird 🌱");
  assert.equal(savedArticleText(`<article><p>First</p></article><article><p>Second</p></article>`), "First\n\nSecond");
  assert.equal(savedArticleText(`<!doctype html><html><head><title>Ignored</title></head><body><p>Keep me</p></body></html>`), "Keep me");
  assert.equal(savedArticleText(`<p>A<!-- ignored --> &lt;b&gt;</p><script><p>script</p></script><style>style</style><template>template</template><nav>nav</nav><p>End</p>`),
    "A <b>\n\nEnd");
  assert.equal(savedArticleText("<!-- nothing --><style>nothing</style>"), null);
});

const source = "https://story.example/posts/current.html?original=1";

test("rich remote extraction uses the same winner and text as text-only extraction", () => {
  const html = `<main><article><h2>Other story</h2><p>${one.repeat(8)}</p><img src="loser.png"></article>
    <section class="entry-content"><h1>A story</h1><p>${one}<p>The second paragraph adds <em>context</em>, with names and other details about the event.
    <figure><img src="../images/scene.jpg?size=large&amp;format=jpg" alt="A &quot;scene&quot;"><figcaption>A caption</figcaption></figure>
    <blockquote>A quote with <a href="details?one=1&amp;two=2">more detail</a>.</blockquote></section>
    <p>${two}</p></main>`;
  const article = htmlArticle(html, source);
  assert.equal(article.article_text, htmlArticleText(html));
  assert.equal(article.article_text, `A story\n\n${one}\n\n${two}\n\nA caption\n\nA quote with more detail.`);
  assert.ok(article.article_html);
  assert.match(article.article_html, /^<section><h1>A story<\/h1>/);
  assert.match(article.article_html, /<em>context<\/em>/);
  assert.ok(article.article_html.includes('<img src="https://story.example/images/scene.jpg?size=large&amp;format=jpg" alt="A &quot;scene&quot;" />'));
  assert.ok(article.article_html.includes('<a href="https://story.example/posts/details?one=1&amp;two=2">more detail</a>'));
  assert.doesNotMatch(article.article_html, /Other story|loser\.png|class=/);
  assert.equal(savedArticleText(article.article_html), article.article_text);
  assert.deepEqual(htmlArticle(`<article><h1>Not found</h1><p>${one}</p></article>`, source), { article_text: null });
  assert.deepEqual(htmlArticle(`<p><img src="lonely.jpg"></p>`, source), { article_text: null });
});

test("remote sibling fragments get one Android reader root; optional definition and table closes are balanced", () => {
  const siblings = `<h2>Beginning</h2><p>${one}</p><p>${two}</p>`;
  const result = htmlArticle(siblings, source);
  assert.equal(result.article_html, `<article>${siblings}</article>`);
  assert.equal(savedArticleText(result.article_html), `Beginning\n\n${one}\n\n${two}`);
  const table = '<dl><dt>Term<dd>Meaning<dt>Next<dd>Second</dl><table><tr><th>Left<th>Right<tr><td>A<td>B</table>';
  assert.equal(savedArticleHtml(table, source), '<dl><dt>Term</dt><dd>Meaning</dd><dt>Next</dt><dd>Second</dd></dl><table><tr><th>Left</th><th>Right</th></tr><tr><td>A</td><td>B</td></tr></table>');
});

test("lazy and responsive images yield one checked src; encoded device paths and tiny CSS images stay out", () => {
  const html = savedArticleHtml(`<p>Photos</p><img src="/pixel.gif" data-src="/scene.jpg"><img srcset="file:///tmp/a.jpg 1x, /view.jpg 2x">
    <picture><source srcset="/wide.png 1200w"><img src="data:image/gif;base64,AAAA"></picture>
    <img src="bad.gif" style="width:1.0px;height:.75px"><img src="/storage%2Femulated%2F0%2Fprivate.jpg">
    <a href="https://cdn.example/sdcard%2Fprivate.jpg">No link</a><img src="/photo%20two.jpg">`, source);
  assert.match(html, /src="https:\/\/story.example\/scene.jpg"/);
  assert.match(html, /src="https:\/\/story.example\/view.jpg"/);
  assert.ok(html.includes('/photo%20two.jpg'));
  assert.ok(html.includes('src="https://story.example/wide.png"'));
  assert.doesNotMatch(html, /srcset|data-src|bad.gif|file:|private|pixel.gif/);
});

test("saved HTML requires useful markup, retains structure and escapes decoded values once", () => {
  for (const raw of ["RAW HTML SECRET", "&lt;p&gt;not a paragraph&lt;/p&gt;", "<!-- note --> plain line", "<p> </p>", "<p></p>Raw text", "<span>Unformatted text</span>"]) {
    assert.equal(savedArticleHtml(raw, source), null, raw);
  }
  const original = `<h2>One &amp;lt; two &lt; three</h2><p>Text<br>More</p><ol><li><strong>First</strong><li><code>a &amp;&amp; b</code></ol>
    <table><caption>Choices</caption><tbody><tr><td>One</td><td>Two</td></tr></tbody></table><pre>  code\n  line</pre>
    Before<nav>Do not keep</nav>after<figure><img src="photo.png" alt="A &amp;lt; sign &quot;x&quot;\u000b"></figure>`;
  const html = savedArticleHtml(original, source);
  assert.ok(html);
  assert.match(html, /<h2>One &amp;lt; two &lt; three<\/h2><p>Text<br \/>More<\/p>/);
  assert.match(html, /<ol><li><strong>First<\/strong><\/li><li><code>a &amp;&amp; b<\/code><\/li><\/ol>/);
  assert.match(html, /<caption>Choices<\/caption>.*<td>One<\/td><td>Two<\/td>/);
  assert.match(html, /<pre>  code\n  line<\/pre>/);
  assert.ok(html.includes('alt="A &amp;lt; sign &quot;x&quot; "'));
  assert.doesNotMatch(html, /Do not keep|\u000b/);
  assert.equal(savedArticleText(html), savedArticleText(original));
  assert.equal(savedArticleHtml('<img src="photo.png" alt="Picture">', source), '<img src="https://story.example/posts/photo.png" alt="Picture" />');
  assert.equal(savedArticleHtml('<p>Broken \uFFFF character</p>', source), null);
});

test("rich HTML strips untrusted elements and attributes and keeps only public-looking URLs", () => {
  const invalid = [
    "javascript:unwanted", "java&#x09;script:unwanted", "file:///sdcard/photo.jpg", "data:image/png,unwanted", "blob:https://story.example/id",
    "content://device.example/photo.jpg", "/storage/emulated/0/DCIM/photo.jpg", "/sdcard/photo.jpg", "C:\\Users\\device\\photo.jpg",
    "https://reader:secret@public.example/a", "https://@public.example/a", "http://localhost./a", "https://nested.localhost/a",
    "http://router/a", "http://router.home.arpa/a", "http://device.local/a", "http://name.internal/a", "http://127.1/a",
    "http://0x7f000001/a", "http://2130706433/a", "http://169.254.169.254/a", "http://192.168.1.10/a", "http://100.64.0.1/a",
    "http://192.0.2.1/a", "http://224.0.0.1/a", "http://[::1]/a", "http://[::ffff:127.0.0.1]/a", "http://[fe80::1]/a",
    "http://[2001:db8::1]/a", "//10.0.0.1/a", "https:///public.example/a",
  ];
  const unsafe = invalid.map(url => `<a href="${url}">link</a><img src="${url}" alt="BAD IMAGE">`).join("");
  const original = `<base href="https://ignored.example/"><p id="unwanted" style="color:red" onclick="unwanted">${unsafe}</p>
    <script>unsafebody</script><style>unsafebody</style><iframe>unsafebody</iframe><object>unsafebody</object>
    <svg><foreignObject><p>unsafebody</p></foreignObject></svg><form><p>unsafebody</p></form><video>unsafebody</video>
    <div hidden><img src="hidden.jpg"></div><img src="small.gif" width="01" height="1px"><img src="small.png" style="width:1px; height:1px">
    <img src="https://stats.example/pixel.gif"><img src="hidden.gif" width="0"><img src="tiny.gif" width="1.0" height=".5"><img xlink:src="other.jpg">
    <p><a href="//public.example/public?x=1&amp;y=2" ping="https://tracker.example/" target="_blank">public</a>
    <a href="http://8.8.8.8/here">public IPv4</a><a href="https://[2606:4700::1111]/image">public IPv6</a>
    <img src="/media/photo.png" alt="A photo" width="1" height="200" srcset="other.jpg" onerror="unwanted" style="color:red"></p>`;
  const html = savedArticleHtml(original, source);
  assert.ok(html);
  assert.equal((html.match(/href=/g) ?? []).length, 3);
  assert.equal((html.match(/src=/g) ?? []).length, 1);
  assert.doesNotMatch(html, /unsafebody|BAD IMAGE|onerror|onclick|srcset|xlink|secret|unwanted|target=|ping=|style=|width=|height=|<base/);
  assert.ok(html.includes('<a href="https://public.example/public?x=1&amp;y=2">public</a>'));
  assert.ok(html.includes('<a href="http://8.8.8.8/here">'));
  assert.ok(html.includes('<a href="https://[2606:4700::1111]/image">'));
  assert.ok(html.includes('<img src="https://story.example/media/photo.png" alt="A photo" />'));
  assert.equal(savedArticleText(html), savedArticleText(original));
  assert.equal(savedArticleHtml('<a href="rel">plain</a>', 'http://localhost/'), null);
});

test("rich output is bounded in UTF-8 bytes after escaping and resolving URLs", () => {
  const limit = 256 * 1024;
  const boundary = `<p>${"ࠀ".repeat((limit - 7) / 3)}</p>`;
  assert.equal(Buffer.byteLength(boundary), limit);
  assert.equal(savedArticleHtml(boundary, source), boundary);
  assert.equal(savedArticleHtml(boundary.replace("</p>", "x</p>"), source), null);
  assert.equal(savedArticleHtml(`<p>${"&amp;".repeat(60_000)}</p>`, source), null);

  const longBase = `https://story.example/${"d".repeat(3500)}/current.html`;
  const photos = '<img src="photo.png">'.repeat(80);
  const html = `<article><p>${one}</p>${photos}</article>`;
  assert.equal(savedArticleHtml(html, longBase), null);
  assert.deepEqual(htmlArticle(html, longBase), { article_text: one });
  // The same amplification in a losing container doesn't exhaust the winner's budget.
  const winner = `<div>${photos}<p>${two.repeat(6)}</p></div><article><p>${one}</p><img src="one.png"></article>`;
  const article = htmlArticle(winner, longBase);
  assert.equal(article.article_text, one);
  assert.ok(article.article_html?.includes("/one.png"));
  assert.doesNotMatch(article.article_html, /photo\.png/);

  // Work is bounded even if URL resolution repeatedly returns a URL that is rejected.
  const rejected = '<a href="/storage/emulated/0/DCIM/photo.jpg">x</a>'.repeat(400);
  assert.equal(savedArticleHtml(`<p>${rejected}</p>`, longBase), null);
});

test("article output budget is an inclusive JS-character limit, never a truncation", () => {
  const boundary = "A" + "🌱".repeat(49_999) + "B";
  assert.equal(boundary.length, 100_000);
  for (const [extract, wrap] of [[savedArticleText, text => `<p>${text}</p>`], [htmlArticleText, text => `<article><p>${text}</p></article>`], [plainArticleText, text => text]]) {
    assert.equal(extract(wrap(boundary)), boundary);
    assert.equal(extract(wrap(boundary + "C")), null);
  }
  assert.equal(savedArticleText(" ".repeat(MAX_ARTICLE_INPUT) + "x"), null);
});

test("parser stops on pathological attributes, nesting and token counts in a bounded child", () => {
  const child = spawnSync(process.execPath, ["--max-old-space-size=128", "--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { htmlArticle, savedArticleHtml, savedArticleText } from './src/article-text.ts';
    const pathological = [
      '<div ' + Array.from({length: 95000}, (_, i) => 'a' + i + '=x').join(' ') + '>bad</div>',
      '<div>'.repeat(15000) + 'bad',
      '<svg/>'.repeat(15000) + 'bad',
      '<!-- -->'.repeat(70000) + 'bad',
    ];
    const start = performance.now();
    for (const input of pathological) {
      assert.equal(savedArticleText(input), null);
      assert.equal(savedArticleHtml(input, 'https://story.example/'), null);
      assert.deepEqual(htmlArticle(input, 'https://story.example/'), { article_text: null });
    }
    assert.equal(savedArticleText('<p>OK</p><!--' + 'x'.repeat(1000000) + '-->'), 'OK');
    console.log(JSON.stringify({ cases: 5, elapsedMs: performance.now() - start, maxRssKiB: process.resourceUsage().maxRSS }));
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 10000 });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).cases, 5);
  console.log("SAX_BOUNDED_ARTICLE " + child.stdout.trim());
});
