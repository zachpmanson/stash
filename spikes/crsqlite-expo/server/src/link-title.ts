import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { publicAddress } from "./public-address.js";
import { SAXParser } from "parse5-sax-parser";
import { MAX_ARTICLE_INPUT, htmlArticle, isArticleNotice, plainArticleText } from "./article-text.js";
import type { LinkArticle } from "./contracts.js";

type Address = { address: string; family: 4 | 6 };
const MAX_BYTES = 256 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const DEADLINE_MS = 5000;
const WAYBACK_DEADLINE_MS = 10000;
const WAYBACK_HOST = "web.archive.org";
const ARCHIVE_IS_HOST = "archive.is";

export { publicAddress };

function target(value: string): URL {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || url.href.length > 4096)
    throw new Error("Unsupported URL");
  url.hash = "";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.includes("%"))
    throw new Error("Non-public host");
  return url;
}

async function resolvePublic(host: string, signal: AbortSignal): Promise<Address[]> {
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return [
      ...(v4.status === "fulfilled" ? v4.value.map(address => ({ address, family: 4 as const })) : []),
      ...(v6.status === "fulfilled" ? v6.value.map(address => ({ address, family: 6 as const })) : []),
    ];
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function readHtmlTitle(html: string, requireClosedTitle = false) {
  // Tokenize only a small head prefix, never construct an untrusted DOM. HTML
  // active-formatting reconstruction can amplify even a tiny input enormously.
  // Titles beyond this 32 Ki-character prefix deliberately use the URL fallback.
  const parser = new SAXParser();
  const clean = (value: string | undefined) => value?.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 500) || null;
  const meta: Record<string, string> = {};
  let title: string | undefined;
  let closedTitle = false;
  let rawText: string | null = null;
  let templateDepth = 0;
  let done = false;
  const stop = () => { done = true; parser.stop(); };
  parser.on("startTag", ({ tagName, attrs }) => {
    if (done) return;
    // SAX's partial namespace simulator can misclassify raw text after foreign
    // markup in templates. Stop conservatively, retaining only earlier metadata.
    if (tagName === "svg" || tagName === "math") { stop(); return; }
    if (tagName === "template") { templateDepth++; return; }
    if (templateDepth) return;
    if (["html", "head", "base", "basefont", "bgsound", "link"].includes(tagName)) return;
    if (tagName === "meta") {
      const values = Object.fromEntries(attrs.map(a => [a.name, a.value]));
      const name = (values.property ?? values.name ?? "").toLowerCase();
      if ((name === "og:title" || name === "twitter:title") && clean(values.content)) meta[name] ??= clean(values.content)!;
    } else if (["title", "script", "style", "noscript", "noframes"].includes(tagName)) {
      rawText = tagName;
      if (tagName === "title" && title === undefined) title = "";
      // Only the first real head title supplies text, even if it is empty.
      else if (tagName === "title") rawText = "ignored-title";
    } else stop(); // Any other start tag implicitly starts the body.
  });
  parser.on("endTag", ({ tagName }) => {
    if (done) return;
    if (tagName === "template") { if (templateDepth) templateDepth--; return; }
    if (templateDepth) return;
    if (rawText === "title" && tagName === "title") closedTitle = true;
    if (rawText === tagName || (rawText === "ignored-title" && tagName === "title")) rawText = null;
    else if (["head", "body", "html", "br"].includes(tagName)) stop();
  });
  parser.on("text", ({ text }) => {
    if (done || templateDepth) return;
    if (rawText === "title") title += text;
    else if (!rawText && /[^\t\n\f\r ]/.test(text)) stop(); // Non-space head text starts the body.
  });
  parser.end(html.slice(0, 32 * 1024));
  const documentTitle = clean(title);
  // Preferred metadata must not hide a challenge page's real head title.
  const titleValue = documentTitle && isChallengeTitle(documentTitle) ? null :
    clean(meta["og:title"]) ?? clean(meta["twitter:title"]) ?? (closedTitle || !requireClosedTitle ? documentTitle : null);
  return { title: titleValue, documentTitle };
}

export function htmlTitle(html: string): string | null {
  return readHtmlTitle(html).title;
}

type Dependencies = {
  resolve?: (host: string, signal: AbortSignal) => Promise<Address[]>;
  request?: typeof httpRequest;
  timeoutMs?: number;
  maxBytes?: number;
};

type Replay = {
  lookup: URL;
  timeoutMs: number;
  // Return the represented URL, null for an opaque capture ID, or undefined
  // for a route that isn't an existing snapshot.
  capture: (url: URL) => string | null | undefined;
};

function isArchiveHost(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, "");
  return host === WAYBACK_HOST || host === ARCHIVE_IS_HOST;
}

// The combined resolver never contacts a provider's save/submit routes, even
// when pasted directly. Only existing capture paths are allowed in direct mode.
function archiveReplayPath(url: URL): boolean | undefined {
  const host = url.hostname.replace(/\.$/, "");
  if (host === WAYBACK_HOST) return /^\/web\/\d{14}(?:id_)?\/https?:\/\//.test(url.pathname);
  if (/^archive\.(?:is|today|ph|fo|li|md|vn)$/.test(host)) {
    return /^\/[a-z\d]{5}$/i.test(url.pathname) ||
      /^\/(?:\d{14}|\d{4}\.\d{2}\.\d{2}-\d{6})\/https?:\/\//.test(url.pathname);
  }
  return undefined;
}

function existingReplays(original: URL): Replay[] {
  const wayback = `https://${WAYBACK_HOST}`;
  const archiveIs = `https://${ARCHIVE_IS_HOST}`;
  const at = (url: URL, origin: string) => url.origin === origin && !/[?#]/.test(url.href);
  return [
    {
      // Earliest capture, identity replay (no toolbar or HTML rewriting).
      lookup: new URL(`${wayback}/web/0id_/${original.href}`),
      timeoutMs: WAYBACK_DEADLINE_MS,
      capture: url => at(url, wayback) ? /^\/web\/\d{14}id_\/(.+)$/.exec(url.pathname)?.[1] : undefined,
    },
    {
      lookup: new URL(`${archiveIs}/newest/${original.href}`),
      timeoutMs: DEADLINE_MS,
      capture: url => {
        if (!at(url, archiveIs)) return undefined;
        if (/^\/[a-z\d]{5}$/i.test(url.pathname)) return null;
        return /^\/(?:\d{14}|\d{4}\.\d{2}\.\d{2}-\d{6})\/(.+)$/.exec(url.pathname)?.[1];
      },
    },
  ];
}

function isSnapshot(headers: IncomingHttpHeaders, captured: string | null | undefined, original: URL): boolean {
  if (captured === undefined || (captured !== null && captured !== original.href)) return false;
  const date = headers["memento-datetime"];
  if (typeof date !== "string" || !Number.isFinite(Date.parse(date))) return false;
  // Memento's original relation binds opaque snapshot IDs to this exact URL.
  // A contradictory original relation also invalidates a dated replay path.
  return validOriginalRelations(headers.link ?? "", original.href, captured === null);
}

function validOriginalRelations(link: string | string[], original: string, requireBinding: boolean): boolean {
  if (typeof link !== "string" || link.length > MAX_HEADER_BYTES) return false;
  // Walk each link and its parameters in order: commas and semicolons inside
  // targets or quoted values aren't separators. Skip empty list members, not
  // malformed entries.
  const entry = /<([^<>\s]*)>[ \t]*/y;
  const param = /;[ \t]*([!#$%&'*+.^_`|~\w-]+)[ \t]*(?:=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~\w-]+)))?[ \t]*/y;
  let cursor = 0;
  let bound = false;
  while (cursor < link.length) {
    while (link[cursor] === "," || link[cursor] === " " || link[cursor] === "\t") cursor++;
    if (cursor === link.length) break;
    entry.lastIndex = cursor;
    const value = entry.exec(link);
    if (!value) return false;
    cursor = entry.lastIndex;
    let relations: string | undefined;
    let hasAnchor = false;
    while (link[cursor] === ";") {
      param.lastIndex = cursor;
      const field = param.exec(link);
      if (!field) return false;
      cursor = param.lastIndex;
      const name = field[1].toLowerCase();
      if (name === "anchor") hasAnchor = true;
      if (name !== "rel") continue;
      if (relations !== undefined) return false;
      relations = field[2]?.replace(/\\(.)/g, "$1") ?? field[3];
      if (!relations) return false;
    }
    if (relations?.toLowerCase().split(/[ \t]+/).includes("original")) {
      // An explicit anchor can change which resource this relation describes.
      if (hasAnchor || value[1] !== original) return false;
      bound = true;
    }
    if (cursor < link.length && link[cursor] !== ",") return false;
  }
  return bound || !requireBinding;
}

function isChallengeHeader(value: string | string[] | undefined): boolean {
  return typeof value === "string" && /(?:^|,)\s*challenge\s*(?:,|$)/i.test(value);
}

function isChallengeTitle(title: string): boolean {
  return /^(?:just a moment|attention required|access denied|request blocked|verify (?:that )?you are human|please enable javascript|checking your browser|captcha challenge|robot or human)(?: *[.!?:…]+)?(?: *[|–—-] *cloudflare)?$/i.test(title);
}

function isArchiveInterstitial(title: string): boolean {
  return /^(?:(?:the )?wayback machine|internet archive|archive\.(?:is|today|ph))(?:\s*[.:|–-]|$)/i.test(title);
}

type Page = { body: string; html: boolean; complete: boolean };
// Internal only: the browser gets a short-lived handle, never the markup.
export type ResolvedArticle = LinkArticle & { article_html?: string };
const miss = (): ResolvedArticle => ({ title: null, article_text: null });

function pageFields(page: Page, combined: boolean, archive: boolean, base: string): ResolvedArticle {
  if (!page.html) return { title: null, article_text: page.complete ? plainArticleText(page.body) : null };
  const { title, documentTitle } = readHtmlTitle(page.body, combined);
  const invalid = (value: string | null) => value && (isChallengeTitle(value) ||
    (archive && isArchiveInterstitial(value)) || (combined && isArticleNotice(value)));
  if (combined && invalid(documentTitle)) return miss();
  return { title: invalid(title) ? null : title,
    ...(combined && page.complete ? htmlArticle(page.body, base) : { article_text: null }) };
}

/** Four concurrent lookups across both modes, with a deadline per source. */
export function createLinkResolvers(deps: Dependencies = {}) {
  let active = 0;
  async function lookup(start: URL, original: URL, combined: boolean, onPublic?: () => void, replay?: Replay): Promise<ResolvedArticle> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? replay?.timeoutMs ?? DEADLINE_MS);
    // The race also bounds an injected/unresponsive DNS implementation; production
    // DNS is cancelled on abort, and Node destroys an in-flight HTTP request.
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("Link lookup timed out")), { once: true }));
    let readPartial: (() => ResolvedArticle) | undefined;
    try {
      return await Promise.race([(async () => {
        let url = target(start.href);
        for (let redirects = 0; redirects <= 3; redirects++) {
          controller.signal.throwIfAborted();
          const pastedCapture = combined && !replay ? archiveReplayPath(url) : undefined;
          if (pastedCapture === false) return miss();
          const archive = replay !== undefined || pastedCapture === true;
          const host = url.hostname.replace(/^\[|\]$/g, "");
          const family = isIP(host);
          const addresses: Address[] = family ? [{ address: host, family: family as 4 | 6 }] : await (deps.resolve ?? resolvePublic)(host, controller.signal);
          controller.signal.throwIfAborted();
          if (!addresses.length || addresses.some(a => !publicAddress(a.address) || isIP(a.address) !== a.family)) throw new Error("Non-public DNS answer");
          if (redirects === 0) onPublic?.();
          const pinned = addresses[0];
          const result = await new Promise<{ redirect: string } | Page>((resolve, reject) => {
            const request = deps.request ?? (url.protocol === "https:" ? httpsRequest : httpRequest);
            const req = request(url, {
              method: "GET", agent: false, signal: controller.signal,
              // Use the original hostname for Host/TLS verification, but connect
              // only to this checked answer. No second DNS lookup or pooled socket.
              lookup: (_hostname, options, callback) => {
                if (options.all) callback(null, [pinned]);
                else callback(null, pinned.address, pinned.family);
              },
              headers: { "User-Agent": "Stash/1.0 (link title)", Accept: combined ? "text/html, text/plain;q=0.9" : "text/html", "Accept-Encoding": "identity" },
              maxHeaderSize: MAX_HEADER_BYTES,
            }, res => {
              const stop = () => { res.destroy(); req.destroy(); };
              res.on("error", reject);
              if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && res.headers.location) {
                resolve({ redirect: res.headers.location }); stop(); return;
              }
              const contentType = res.headers["content-type"] ?? "";
              const html = /^text\/html(?:\s*;|$)/i.test(contentType);
              if (res.statusCode !== 200 || (!html && !(combined && /^text\/plain(?:\s*;|$)/i.test(contentType))) ||
                  (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") ||
                  isChallengeHeader(res.headers["cf-mitigated"]) ||
                  (archive && isChallengeHeader(res.headers["x-archive-orig-cf-mitigated"])) ||
                  (replay && !isSnapshot(res.headers, replay.capture(url), original))) {
                reject(new Error("Unsupported page")); stop(); return;
              }
              const limit = deps.maxBytes ?? (combined ? MAX_ARTICLE_INPUT : replay ? 32 * 1024 : MAX_BYTES);
              const buffer = Buffer.allocUnsafe(limit);
              const length = res.headers["content-length"];
              let bytes = 0;
              let finished = false;
              const read = (complete: boolean): Page => {
                // Don't decode the full body when only parsing an HTML title.
                const end = !complete && combined ? Math.min(bytes, MAX_BYTES) : bytes;
                const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] ?? "utf-8";
                return { body: new TextDecoder(charset).decode(buffer.subarray(0, end)), html, complete };
              };
              if (combined && html) readPartial = () => pageFields(read(false), combined, archive, url.href);
              const finish = (complete: boolean) => {
                if (finished) return;
                finished = true;
                try { resolve(read(complete)); } catch (error) { reject(error); }
              };
              res.on("data", (chunk: Buffer) => {
                if (finished) return;
                const copied = chunk.copy(buffer, bytes, 0, limit - bytes);
                bytes += copied;
                // A title needs only the prefix. An article needs a clean EOF,
                // even when the body happens to fit the budget exactly.
                if (copied < chunk.length || (bytes === limit && (!combined || (length !== undefined && Number(length) > limit)))) {
                  finish(false); stop();
                }
              });
              res.on("end", () => finish(combined && res.complete !== false && res.headers["content-range"] === undefined &&
                (length === undefined || (typeof length === "string" && /^\d+$/.test(length) && Number(length) === bytes))));
            });
            req.on("error", reject);
            req.end();
          });
          if ("redirect" in result) {
            const next = new URL(result.redirect, url);
            if (replay) {
              const captured = replay.capture(next);
              if (captured === undefined || (captured !== null && captured !== original.href)) return miss();
            } else if (combined ? archiveReplayPath(next) !== undefined && archiveReplayPath(original) === undefined :
              isArchiveHost(next) && !isArchiveHost(original)) {
              // Only the explicit archive lookup may share a non-archive URL with a provider.
              return miss();
            }
            url = target(next.href);
            continue;
          }
          // Identity replays contain the original site's relative URLs, not
          // resources relative to the archive's snapshot lookup endpoint.
          let base = replay ? original.href : url.href;
          if (pastedCapture && url.hostname === WAYBACK_HOST) {
            const embedded = /^\/web\/\d{14}id_\/(https?:\/\/.+)$/.exec(url.pathname);
            if (embedded) {
              try { base = target(embedded[1]).href; } catch { base = ""; }
            }
          }
          return pageFields(result, combined, archive, base);
        }
        return miss();
      })(), aborted]);
    } catch {
      // A dropped or stalled body can't supply article text, but its already
      // received title is still useful independently in the combined lookup.
      try { if (readPartial) return readPartial(); } catch { /* invalid charset */ }
      return miss();
    } finally {
      controller.abort();
      clearTimeout(timer);
    }
  }

  async function resolve(value: string, combined: boolean, archiveFallback: boolean): Promise<ResolvedArticle> {
    const fields = miss();
    if (active >= 4) return fields;
    active++;
    try {
      const original = target(value);
      let isPublic = false;
      const merge = ({ title, article_text, article_html }: ResolvedArticle) => {
        // An empty capture can give just the source hostname as its title.
        const placeholder = combined && (title === original.href.slice(0, 500) ||
          (!article_text && title?.toLowerCase() === original.hostname));
        if (title !== value.slice(0, 500) && !placeholder) fields.title ??= title;
        if (!fields.article_text && article_text) {
          fields.article_text = article_text;
          if (article_html) fields.article_html = article_html;
        }
      };
      const done = () => combined ? fields.article_text !== null : fields.title !== null;
      merge(await lookup(original, original, combined, () => { isPublic = true; }));
      // target() removed the fragment. Skip *all* queries, even an empty `?`,
      // rather than disclosing secrets or looking up a different URL.
      if (!done() && archiveFallback && isPublic && !original.href.includes("?")) {
        for (const replay of existingReplays(original)) {
          merge(await lookup(replay.lookup, original, combined, undefined, replay));
          if (done()) break;
        }
      }
      return fields;
    } catch {
      return fields;
    } finally {
      active--;
    }
  }

  return {
    resolveLinkTitle: async (value: string, archiveFallback = false): Promise<string> =>
      (await resolve(value, false, archiveFallback)).title ?? value.slice(0, 500),
    resolveLinkArticle: (value: string): Promise<ResolvedArticle> => resolve(value, true, true),
  };
}

export function createLinkTitleResolver(deps: Dependencies = {}) {
  return createLinkResolvers(deps).resolveLinkTitle;
}

export const { resolveLinkTitle, resolveLinkArticle } = createLinkResolvers();
