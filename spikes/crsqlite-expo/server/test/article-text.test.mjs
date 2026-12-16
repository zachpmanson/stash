import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { MAX_ARTICLE_INPUT, htmlArticleText, plainArticleText, savedArticleText } from "../src/article-text.ts";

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
    import { savedArticleText } from './src/article-text.ts';
    const pathological = [
      '<div ' + Array.from({length: 95000}, (_, i) => 'a' + i + '=x').join(' ') + '>bad</div>',
      '<div>'.repeat(15000) + 'bad',
      '<svg/>'.repeat(15000) + 'bad',
      '<!-- -->'.repeat(70000) + 'bad',
    ];
    const start = performance.now();
    for (const input of pathological) assert.equal(savedArticleText(input), null);
    assert.equal(savedArticleText('<p>OK</p><!--' + 'x'.repeat(1000000) + '-->'), 'OK');
    console.log(JSON.stringify({ cases: 5, elapsedMs: performance.now() - start, maxRssKiB: process.resourceUsage().maxRSS }));
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 10000 });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).cases, 5);
  console.log("SAX_BOUNDED_ARTICLE " + child.stdout.trim());
});
