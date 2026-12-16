import { SAXParser } from "parse5-sax-parser";
import { articleHtmlTag, renderArticleHtml, MAX_HTML_BYTES, type ArticleHtmlToken } from "./article-html.js";

export const MAX_ARTICLE_INPUT = 1024 * 1024;
export const MAX_ARTICLE_TEXT = 100_000;
const MAX_TOKENS = 65_536;
const MAX_DEPTH = 128;
const MAX_ATTRIBUTES = 128;

const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const BLOCK = new Set("address article blockquote dd details div dl dt figcaption figure h1 h2 h3 h4 h5 h6 header hr li main ol p pre section summary table td th tr ul".split(" "));
const SKIP = new Set("aside audio button canvas dialog footer form head iframe math menu nav noembed noframes noscript object plaintext script select style svg template textarea title video xmp".split(" "));
const NOISE = /(?:^|\s)(?:(?:wpd|disqus|respond|comments?|commentlist|commentform|discussion|replies|sharedaddy|share|sharing|social|related|jp-relatedposts|recommended|newsletter|subscribe|subscription|paywall|cookie|consent|popup|modal|sidebar|navigation|breadcrumb|toolbar|pagination|advertisement|ads?|masthead|site-footer|site-header|postmetadata|post-meta|wm-ipp|wmtb|archive-toolbar|cf-challenge|captcha)(?:[-_][\w-]*)?|sr-only|screen-reader-text)(?:\s|$)/i;
const STORY = /(?:^|\s)(?:entry|entry[-_]content|post[-_](?:body|content)|article[-_](?:body|content)|story[-_](?:body|content))(?:\s|$)/i;
const SKIP_ROLE = /^(?:navigation|complementary|banner|contentinfo|search|dialog)$/i;
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;

class ArticleParser extends SAXParser {
  get namespaceDepth(): number {
    // The feedback simulator maintains its own stack, independent of ours.
    return (this.parserFeedbackSimulator as unknown as { namespaceStack: unknown[] }).namespaceStack.length;
  }

  scan(html: string): boolean {
    // parse5 v8 checks duplicate attributes with a linear search. Limit the
    // in-flight attribute count *before* that work, not just on emitted tags.
    const tokenizer = this.tokenizer as unknown as {
      currentToken: { attrs?: unknown[] } | null;
      _leaveAttrName(): void;
    };
    const leaveAttrName = tokenizer._leaveAttrName;
    let excess = false;
    tokenizer._leaveAttrName = () => {
      if ((tokenizer.currentToken?.attrs?.length ?? 0) >= MAX_ATTRIBUTES) { excess = true; this.stop(); }
      else leaveAttrName.call(tokenizer);
    };
    this.tokenizer.write(html, true);
    return !excess;
  }
}

/** Recognize common HTTP-200 block pages, not articles merely discussing them. */
export function isArticleNotice(value: string): boolean {
  const lead = value.slice(0, 240).trim();
  return /^(?:error\s+(?:40[134]|429|50[0234])\b|(?:40[134]|429|50[0234])(?:$|[: -]+(?:unauthorized|forbidden|(?:page )?not found|too many requests|(?:internal )?server error|bad gateway|service unavailable|gateway timeout)\b))/i.test(lead) ||
    /^(?:page (?:not found|unavailable)|(?:the requested|this) (?:page|url) (?:was not found|could not be found|is unavailable)|internal server error|service (?:temporarily )?unavailable|bad gateway|gateway timeout|too many requests|access to this page has been denied|(?:the )?wayback machine (?:has not archived|doesn't have))\b/i.test(lead) ||
    /^(?:(?:please )?(?:verify|confirm|prove) (?:that )?you(?: are|['’]re) (?:a )?human|(?:please |you (?:must|need to) )?enable javascript|(?:please )?(?:sign in|log in|register|subscribe) to (?:continue|read|view|access)|(?:this )?(?:article|content) is (?:only )?available (?:only )?to (?:paid )?subscribers|(?:we need to check|checking) (?:that you are human|your browser)|(?:accept (?:all )?cookies|complete the security check) to continue)\b/i.test(lead) ||
    /^(?:just a moment|attention required|access denied|forbidden|request blocked|not found|robot or human|captcha challenge|one more step|something went wrong)[\s.!?…]*(?:[|–—-]\s*cloudflare)?$/i.test(lead);
}

// Some captures include a real lead paragraph and a page of recommendations,
// but explicitly mark the response as walled. Check the active page state, not
// article length, generic subscription copy or isAccessibleForFree metadata.
// Only parse JSON; never evaluate the publisher's script.
function walledPreview(text: string, nextData: boolean): boolean {
  try {
    if (nextData) {
      const page = JSON.parse(text)?.props?.pageProps;
      return page?.walled === true && page.paywallCheck?.shouldDropPaywall !== true;
    }
    const assignment = /^\s*window\.wallInfo\s*=\s*/.exec(text);
    if (!assignment) return false;
    const value = text.slice(assignment[0].length).trimEnd().replace(/;$/, "");
    return JSON.parse(value)?.status === "walled";
  } catch { return false; }
}

function normalizeInline(text: string): string {
  return text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ");
}

export function plainArticleText(body: string): string | null {
  if (body.length > MAX_ARTICLE_INPUT || /^\s*<(?:!doctype|html|head|body|script)\b/i.test(body)) return null;
  const text = body.replace(/\r\n?/g, "\n").replace(/(?:[^\S\n]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f])+/g, " ")
    .replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return text && text.length <= MAX_ARTICLE_TEXT && /\p{L}/u.test(text) && !isArticleNotice(text.slice(0, 240).split("\n", 1)[0]) ? text : null;
}

type Frame = { tag: string; rank: number; first: number; htmlFirst: number; prose: number; chars: number; linked: number; blocked: boolean; pictureSrcset?: string };
type Block = { text: string; before: string };
type Article = { article_text: string | null; article_html?: string };

function extract(html: string, saved: boolean, baseUrl?: string, feedBudget?: number): Article {
  if (!html || html.length > MAX_ARTICLE_INPUT) return { article_text: null };
  const parser = new ArticleParser();
  const frames: Frame[] = [];
  const blocks: Block[] = [];
  // Capture balanced token ranges alongside the existing text ranges, without
  // serializing markup or expanding URLs for containers that may not win.
  const rich: ArticleHtmlToken[] | undefined = baseUrl === undefined ? undefined : [];
  let parts: string[] = [];
  let gap = "";
  let partLinked = 0;
  let blockedAt = -1;
  let links = 0;
  let tokens = 0;
  let valid = true;
  let blockedPage = false;
  let script: "next" | "inline" | undefined;
  let chars = 0;
  let prose = 0;
  let linked = 0;
  let best: { first: number; end: number; htmlFirst: number; htmlEnd: number; rooted: boolean; rank: number; score: number } | undefined;

  const tick = (n = 0) => {
    if (++tokens > MAX_TOKENS || n > MAX_ATTRIBUTES) { valid = false; parser.stop(); }
    return valid;
  };
  const flush = (separator = "\n\n") => {
    if (parts.length) {
      const text = parts.join("").replace(/ {2,}/g, " ").trim();
      if (text) {
        blocks.push({ text, before: gap });
        chars += text.length;
        const linkChars = Math.min(partLinked, text.length);
        linked += linkChars;
        if (text.length >= 24 && /\p{L}/u.test(text)) prose += text.length - linkChars;
        gap = "";
      }
      parts = [];
      partLinked = 0;
    }
    if (separator.length > gap.length) gap = separator;
  };
  const consider = (frame: Frame) => {
    const length = chars - frame.chars;
    const readable = prose - frame.prose;
    const linkChars = linked - frame.linked;
    const end = blocks.length;
    for (let i = frame.first; i < Math.min(end, frame.first + 4); i++) {
      if (isArticleNotice(blocks[i].text)) {
        // A challenge's inner explanatory div may already have scored as prose.
        // A gate at the start of the document or main story vetoes that result.
        if (frame.rank !== 1) blockedPage = true;
        return;
      }
    }
    // Prefer semantic containers to generic layout, but still require prose.
    if (readable < (frame.rank >= 2 ? 40 : 90) || linkChars * 2 > length) return;
    const score = readable - linkChars;
    if (!best || frame.rank > best.rank || (frame.rank === best.rank && score > best.score)) {
      const rooted = ["article", "main", "section", "div"].includes(frame.tag);
      best = { first: frame.first, end, htmlFirst: frame.htmlFirst, htmlEnd: rich?.length ?? 0, rooted, rank: frame.rank, score };
    }
  };
  const open = (tag: string, rank: number, blocked: boolean) => {
    if (frames.length === MAX_DEPTH) { valid = false; parser.stop(); return; }
    if (blocked) blockedAt = frames.length;
    if (tag === "a" && blockedAt < 0) links++;
    frames.push({ tag, rank, first: blocks.length, htmlFirst: rich?.length ?? 0, prose, chars, linked, blocked });
  };
  const close = (index: number) => {
    while (frames.length > index) {
      if (frames.length - 1 === blockedAt) blockedAt = -1;
      const frame = frames.pop()!;
      if (frame.blocked || blockedAt >= 0) continue;
      if (frame.tag === "a") links--;
      if (BLOCK.has(frame.tag)) flush();
      if (rich) {
        const end = articleHtmlTag(frame.tag);
        if (end) rich.push({ end });
      }
      if (!saved && frame.rank >= 0) consider(frame);
    }
  };

  parser.on("startTag", ({ tagName: tag, attrs, selfClosing }) => {
    if (!tick(attrs.length)) return;
    if (parser.namespaceDepth > MAX_DEPTH) { valid = false; parser.stop(); return; }
    if (!saved && tag === "script" && !attrs.some(a => a.name === "src") &&
        !frames.some(f => f.tag === "template" || f.tag === "noscript")) {
      const type = attrs.find(a => a.name === "type")?.value.trim().toLowerCase();
      if (attrs.some(a => a.name === "id" && a.value === "__NEXT_DATA__")) script = "next";
      else if (!type || type === "text/javascript" || type === "application/javascript" || type === "module") script = "inline";
    }
    if (blockedAt >= 0) {
      const root = frames[blockedAt].tag;
      if ((root === "head" && tag === "body") || (root === "p" && BLOCK.has(tag))) close(blockedAt);
    }
    if (blockedAt >= 0) {
      if (!VOID.has(tag) && !(selfClosing && (tag === "svg" || tag === "math"))) open(tag, -1, false);
      return;
    }
    let hint = "";
    let excluded = SKIP.has(tag);
    let articleBody = false;
    for (const { name, value } of attrs) {
      if (name === "id" || name === "class") hint += " " + value;
      else if (name === "itemprop" && value === "articleBody") articleBody = true;
      else if (name === "hidden" || (name === "aria-hidden" && value.toLowerCase() === "true") ||
        (name === "role" && SKIP_ROLE.test(value)) || (name === "style" && HIDDEN_STYLE.test(value))) excluded = true;
    }
    if (NOISE.test(hint)) excluded = true;

    // Common omitted HTML end tags. Don't close a cell/list item in an outer
    // table/list when a second one is nested inside it.
    if (tag === "dt" || tag === "dd" || tag === "td" || tag === "th" || tag === "tr") {
      const definition = tag === "dt" || tag === "dd";
      const boundary = definition ? "dl" : tag === "tr" ? "table" : "tr";
      const peers = definition ? ["dt", "dd"] : tag === "tr" ? ["tr"] : ["th", "td"];
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].tag === boundary) break;
        if (peers.includes(frames[i].tag)) { close(i); break; }
      }
    }
    if (BLOCK.has(tag)) {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].tag === "p" || (tag === "li" && frames[i].tag === "li")) { close(i); break; }
        if (BLOCK.has(frames[i].tag)) break;
      }
    }
    if (excluded) {
      if (BLOCK.has(tag) || ["aside", "footer", "nav"].includes(tag)) {
        const before = blocks.length;
        const hadBreak = gap === "\n";
        flush();
        if (blocks.length !== before || hadBreak) rich?.push({ boundary: true });
      }
      if (!VOID.has(tag) && !(selfClosing && (tag === "svg" || tag === "math"))) open(tag, -1, true);
      return;
    }
    if (tag === "br") flush("\n");
    else if (BLOCK.has(tag)) flush();
    if (!VOID.has(tag)) {
      const rank = articleBody || STORY.test(hint) ? 4 : tag === "article" ? 3 : tag === "main" ? 2 :
        tag === "div" || tag === "section" ? 1 : -1;
      open(tag, rank, false);
    }
    if (rich && valid) {
      const parent = frames.at(-1);
      if (parent?.tag === "picture") {
        if (tag === "source") {
          const set = attrs.find(a => a.name === "srcset" && !a.namespace && !a.prefix)?.value;
          if (set && set.length <= 8192) parent.pictureSrcset ??= set;
        } else if (tag === "img" && parent.pictureSrcset) {
          attrs = [...attrs, { name: "srcset", value: parent.pictureSrcset }];
          parent.pictureSrcset = undefined;
        }
      }
      const allowed = articleHtmlTag(tag);
      if (allowed) rich.push({ tag: allowed, attrs: allowed === "a" || allowed === "img" ? attrs : undefined });
    }
  });
  parser.on("endTag", ({ tagName: tag }) => {
    if (!tick()) return;
    if (tag === "script") script = undefined;
    for (let i = frames.length - 1; i >= Math.max(0, blockedAt); i--) {
      if (frames[i].tag === tag) { close(i); break; }
    }
  });
  parser.on("text", ({ text }) => {
    if (!tick()) return;
    if (script && walledPreview(text, script === "next")) {
      blockedPage = true;
      parser.stop();
      return;
    }
    if (blockedAt >= 0) return;
    const part = normalizeInline(text);
    if (links) partLinked += part.trim().length;
    parts.push(part);
    rich?.push({ text });
  });
  parser.on("comment", () => tick());
  parser.on("doctype", () => tick());
  if (!parser.scan(html) || !valid) return { article_text: null };
  close(0);
  flush();
  if (!saved) consider({ tag: "", rank: 0, first: 0, htmlFirst: 0, prose: 0, chars: 0, linked: 0, blocked: false });
  if (!saved && (blockedPage || !best)) return { article_text: null };
  const first = best?.first ?? 0;
  const end = best?.end ?? blocks.length;
  const output: string[] = [];
  let size = 0;
  for (let i = first; i < end; i++) {
    const { text, before } = blocks[i];
    size += text.length + (i === first ? 0 : before.length);
    if (size > (feedBudget ?? MAX_ARTICLE_TEXT)) return { article_text: null };
    if (i !== first) output.push(before);
    output.push(text);
  }
  const article_text = output.join("") || null;
  if (rich && baseUrl !== undefined && (saved || article_text)) {
    // Android reads documentElement when parsing a fragment. Without a single
    // root its text and listening paths can stop after the first sibling.
    const wrap = !saved && !best?.rooted;
    const budget = feedBudget ?? MAX_HTML_BYTES;
    const fragment = renderArticleHtml(rich, best?.htmlFirst ?? 0, best?.htmlEnd ?? rich.length, baseUrl, !!article_text,
      budget - (wrap ? "<article></article>".length : 0));
    if (fragment) {
      const article_html = wrap ? `<article>${fragment}</article>` : fragment;
      // Feed markup is rebuilt from already selected content. New native
      // copies additionally must match the exact text used for confirmation.
      if (feedBudget || savedArticleText(article_html) === article_text) return { article_text, article_html };
    }
  }
  return { article_text };
}

export function htmlArticleText(html: string): string | null {
  return extract(html, false).article_text;
}

/** Saved Android content is already selected; keep short fragments and siblings. */
export function savedArticleText(html: string): string | null {
  return extract(html, true).article_text;
}

/** Sanitize an already-selected saved article fragment, not a plain-text field. */
export function savedArticleHtml(html: string, baseUrl: string): string | null {
  return extract(html, true, baseUrl).article_html ?? null;
}

/** Stored Android bodies aren't limited by the Web lookup/token text ceiling. */
export function feedArticle(html: string, baseUrl: string, budget: number): Article {
  return extract(html, true, baseUrl, budget);
}

/** Extract text and, when possible, safe HTML from the same winning container. */
export function htmlArticle(html: string, baseUrl: string): Article {
  return extract(html, false, baseUrl);
}
