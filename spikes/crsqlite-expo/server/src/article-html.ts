import { isIP } from "node:net";
import { publicAddress } from "./public-address.js";
import type { StartTag } from "parse5-sax-parser";

export const MAX_HTML_BYTES = 256 * 1024;
const MAX_URL_LENGTH = 4096;
const MAX_URL_WORK = 1024 * 1024;
const TAGS = new Set("a abbr address article b blockquote br caption cite code dd del dfn div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ol p pre q s samp section small strong sub sup table tbody td tfoot th thead tr u ul var".split(" "));
const LOCAL_HOST = /(?:^|\.)(?:localhost|local|localdomain|lan|home|home\.arpa|internal|intranet|corp|onion|alt)$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEVICE_PATH = /^\/(?:sdcard|storage\/(?:emulated|self|[a-f0-9]{4}-[a-f0-9]{4})|mnt\/(?:sdcard|media_rw)|data\/(?:data|local|user(?:_de)?)|android_(?:asset|res)|(?:private\/)?var\/mobile)(?:\/|$)/i;
const TRACKER_PATH = /\/(?:1x1|spacer|pixel|tracking[-_]?pixel|beacon)(?:\.[a-z0-9]+)?$/i;
const URL_CONTROLS = /[\\\u0000-\u001f\u007f-\u009f]/;
const HAS_AUTHORITY_OR_SCHEME = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

type Attributes = StartTag["attrs"];
export type ArticleHtmlToken = { text: string } | { tag: string; attrs?: Attributes } | { end: string } | { boundary: true };

export function articleHtmlTag(tag: string): string | undefined {
  // Keep the text extractor's block boundaries without hiding the body of a disclosure.
  if (tag === "details" || tag === "summary") return "div";
  return TAGS.has(tag) ? tag : undefined;
}

function publicHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$|\.$/g, "");
  // WHATWG URL canonicalizes literals first, including non-decimal IPv4 spellings.
  if (isIP(host)) return publicAddress(host);
  return host.length <= 253 && host.includes(".") && !LOCAL_HOST.test(host) && host.split(".").every(label => DNS_LABEL.test(label));
}

function publicUrl(value: string, base?: URL): URL | undefined {
  if (value.length > MAX_URL_LENGTH || URL_CONTROLS.test(value)) return;
  value = value.trim();
  if (!value) return;
  const absolute = HAS_AUTHORITY_OR_SCHEME.test(value);
  if (absolute && !/^(?:https?:)?\/\/[^/@?#]+(?:[/?#]|$)/i.test(value)) return;
  try {
    const url = value.startsWith("//") && base ? new URL(base.protocol + value) : new URL(value, absolute ? undefined : base);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password &&
        url.href.length <= MAX_URL_LENGTH && publicHost(url.hostname)) return url;
  } catch { /* Not a URL. */ }
}

function attr(attrs: Attributes, name: string): string | undefined {
  return attrs.find(a => a.name === name && !a.namespace && !a.prefix)?.value;
}

function trackerDimensions(attrs: Attributes): boolean {
  const width = attr(attrs, "width") ?? "";
  const height = attr(attrs, "height") ?? "";
  const zero = /^\s*\+?(?:0+(?:\.0+)?|\.0+)(?![\d.])/;
  const tiny = /^\s*\+?(?:0+(?:\.\d+)?|0*1(?:\.0+)?|\.\d+)(?![\d.])/;
  if (zero.test(width) || zero.test(height) || (tiny.test(width) && tiny.test(height))) return true;
  const style = attr(attrs, "style") ?? "";
  let w = Infinity, h = Infinity;
  for (const match of style.matchAll(/(?:^|;)\s*(width|height)\s*:\s*\+?(\d+(?:\.\d+)?|\.\d+)(?:px)?\s*(?:!important\s*)?(?=;|$)/gi)) {
    if (match[1].toLowerCase() === "width") w = Number(match[2]);
    else h = Number(match[2]);
  }
  return w === 0 || h === 0 || (w <= 1 && h <= 1);
}

function escapeXml(value: string, attribute: boolean): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    // In Unicode mode valid surrogate pairs are one code point and are not matched.
    .replace(/[\uD800-\uDFFF\uFFFE\uFFFF]/gu, "\uFFFD")
    .replace(/[&<>"\r]/g, c => c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" :
      c === "\r" ? "&#13;" : attribute ? "&quot;" : c);
}

/** Render only the winning token range, so discarded containers never expand URLs. */
export function renderArticleHtml(tokens: ArticleHtmlToken[], first: number, end: number, baseUrl: string, hasText: boolean, maxBytes: number): string | null {
  const base = publicUrl(baseUrl);
  const chunks: string[] = [];
  const anchors: boolean[] = [];
  let remaining = maxBytes;
  let urlWork = MAX_URL_WORK;
  let depth = 0;
  let markup = false;
  let image = false;
  const append = (value: string) => {
    remaining -= Buffer.byteLength(value, "utf8");
    if (remaining < 0) return false;
    chunks.push(value);
    return true;
  };
  const appendEscaped = (value: string, attribute = false) => value.length <= remaining && append(escapeXml(value, attribute));
  const resolve = (value: string | undefined, isImage = false) => {
    if (!value || value.length > MAX_URL_LENGTH) return;
    const absolute = HAS_AUTHORITY_OR_SCHEME.test(value.trimStart());
    if (!absolute && !base) return;
    // URL resolution can examine the base for every relative reference, even
    // for references we ultimately reject. Bound this separately from output.
    urlWork -= value.length + (absolute ? 0 : (base?.href.length ?? 0));
    if (urlWork < 0) return;
    const url = publicUrl(value, base);
    if (!url) return;
    let path: string;
    try { path = decodeURIComponent(url.pathname).replaceAll("\\", "/").replace(/^\/+/, "/"); }
    catch { return; }
    if (DEVICE_PATH.test(path) || (isImage && (value.trimStart().startsWith("#") || TRACKER_PATH.test(path)))) return;
    return url.href;
  };
  const appendAttr = (name: "href" | "src" | "alt", value: string) =>
    append(` ${name}="`) && appendEscaped(value, true) && append('"');

  for (let i = first; i < end; i++) {
    const token = tokens[i];
    if ("text" in token) {
      if (!appendEscaped(token.text)) return null;
      if (depth > 0 && /[^\s\u0000-\u001f\u007f-\u009f]/.test(token.text)) markup = true;
    } else if ("boundary" in token) {
      if (!append("<div></div>")) return null;
    } else if ("end" in token) {
      if (token.end !== "a" || anchors.pop()) {
        if (!append(`</${token.end}>`)) return null;
        depth--;
      }
    } else {
      const { tag, attrs = [] } = token;
      if (tag === "img") {
        if (trackerDimensions(attrs)) continue;
        let src = resolve(attr(attrs, "src"), true) ?? resolve(attr(attrs, "data-src"), true) ?? resolve(attr(attrs, "data-original"), true);
        // Pick one ordinary responsive candidate. Never forward a raw srcset,
        // split data URI payloads, or ask the reader to choose an unchecked URL.
        const candidates = attr(attrs, "srcset") ?? attr(attrs, "data-srcset");
        if (!src && candidates && candidates.length <= 8192 && !/data:/i.test(candidates)) {
          for (const candidate of candidates.split(",", 16)) {
            const match = /^(\S+)(?:\s+\d+(?:\.\d+)?[wx])?$/.exec(candidate.trim());
            if (match && (src = resolve(match[1], true))) break;
          }
        }
        if (urlWork < 0) return null;
        if (!src) continue;
        const alt = attr(attrs, "alt");
        if (!append("<img") || !appendAttr("src", src) || (alt !== undefined && !appendAttr("alt", alt)) || !append(" />")) return null;
        image = true;
      } else if (tag === "a") {
        const href = resolve(attr(attrs, "href"));
        if (urlWork < 0) return null;
        anchors.push(href !== undefined);
        if (href === undefined) continue;
        if (!append("<a") || !appendAttr("href", href) || !append(">")) return null;
        depth++;
      } else if (tag === "br" || tag === "hr") {
        if (!append(`<${tag} />`)) return null;
        markup = true;
      } else {
        if (!append(`<${tag}>`)) return null;
        depth++;
      }
    }
  }
  return image || (hasText && markup) ? chunks.join("") : null;
}
