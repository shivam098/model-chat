// Readable text and links of an HTML document, shared by the page reader (lib/page-reader.ts) and uploaded .html/.htm files
// (scripts/extract-file.mjs). Nothing is executed or rendered: tags are stripped as text. Every scan moves forward only, so a
// document full of unclosed tags or comments takes linear time.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", middot: "·", bull: "•", times: "×" };
/** @param {string} text */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const value = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : " ";
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

const DROPPED = new Set(["script", "style", "noscript", "template", "svg", "math", "iframe", "object", "embed", "canvas", "head", "nav", "footer", "aside", "form", "button", "select", "dialog"]);
/** Elements whose content is never shown even without a closing tag (a browser treats the rest of the page as their text). */
const RAW = new Set(["script", "style"]);

/** Removes comments and the elements in DROPPED (to their first closing tag), in one forward pass. */
function strip(source) {
  const lower = source.toLowerCase();
  const out = [];
  const open = /<!--|<([a-z][a-z0-9]*)\b/gi;
  let at = 0;
  for (let match; (match = open.exec(source));) {
    if (match.index < at) { open.lastIndex = at; continue; }
    if (match[0] === "<!--") {
      const end = lower.indexOf("-->", match.index + 4);
      out.push(source.slice(at, match.index), " ");
      at = end < 0 ? source.length : end + 3;
      open.lastIndex = at;
      continue;
    }
    const tag = match[1].toLowerCase();
    if (!DROPPED.has(tag)) continue;
    const close = lower.indexOf(`</${tag}`, match.index + tag.length + 1);
    if (close < 0 && !RAW.has(tag)) continue;
    const end = close < 0 ? source.length : lower.indexOf(">", close);
    out.push(source.slice(at, match.index), " ");
    at = end < 0 ? source.length : end + 1;
    open.lastIndex = at;
  }
  out.push(source.slice(at));
  return out.join("");
}
/** The longest <main> or <article> block, found with forward scans. */
function mainBlock(body) {
  const lower = body.toLowerCase();
  let best = "";
  const open = /<(main|article)\b[^<>]*>/gi;
  for (let match; (match = open.exec(body));) {
    const close = lower.indexOf(`</${match[1].toLowerCase()}`, open.lastIndex);
    if (close < 0) continue;
    const content = body.slice(open.lastIndex, close);
    if (content.length > best.length) best = content;
    open.lastIndex = close;
  }
  return best;
}
const ATTRIBUTE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
/** Links in document order: `<a href>` with their text, made absolute against `base` when given, without script or data links. */
function collectLinks(body, base, limit) {
  const lower = body.toLowerCase();
  const links = [];
  const seen = new Set();
  const open = /<a\b([^<>]*)>/gi;
  for (let match; (match = open.exec(body)) && links.length < limit;) {
    const value = ATTRIBUTE.exec(match[1]);
    const raw = decodeEntities((value?.[1] ?? value?.[2] ?? value?.[3] ?? "").trim());
    if (!raw || raw.startsWith("#") || /^(javascript|data|vbscript|blob|file):/i.test(raw)) continue;
    let url = raw;
    if (base) { try { url = new URL(raw, base).toString(); } catch { continue; } }
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(https?|mailto|ftp):/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const close = lower.indexOf("</a", open.lastIndex);
    const inner = close < 0 ? "" : body.slice(open.lastIndex, Math.min(close, open.lastIndex + 2000));
    const text = decodeEntities(inner.replace(/<[^<>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 200);
    links.push({ text, url: url.slice(0, 2000) });
  }
  return links;
}

/**
 * Readable text of an HTML page: scripts, styles, navigation and forms are dropped; nothing is executed. `links` lists the page's
 * links (absolute when `base` is given or the page declares a <base href>; otherwise as written). Reads at most `maxCharacters`
 * characters of the source (about 3 million unless set); `truncated` says when there was more.
 * @param {string} html
 * @param {{ base?: string, maxCharacters?: number, maxLinks?: number }} [options]
 * @returns {{ title: string, text: string, links: { text: string, url: string }[], truncated: boolean }}
 */
export function htmlToText(html, options = {}) {
  const maxCharacters = options.maxCharacters ?? 3 * 1024 * 1024;
  const source = html.slice(0, maxCharacters);
  const title = decodeEntities((/<title[^<>]*>([^<]*)/i.exec(source)?.[1] || "")).replace(/\s+/g, " ").trim().slice(0, 300);
  const declared = /<base\b[^<>]*?\bhref\s*=\s*["']?([^"'\s<>]+)/i.exec(source)?.[1];
  let base = options.base;
  if (declared) { try { base = new URL(declared, options.base).toString(); } catch { /* A relative <base> without a page address: links stay as written. */ } }
  let body = strip(source).replace(/<(script|style|link|meta|input|img|source|track|area|base)\b[^<>]*>/gi, " ");
  const links = collectLinks(body, base, options.maxLinks ?? 500);
  // Prefer the page's main content when it marks one and it has real text.
  const main = mainBlock(body);
  if (main && main.replace(/<[^<>]*>/g, "").trim().length > 600) body = main;
  const text = decodeEntities(body
    .replace(/<h([1-4])\b[^<>]*>/gi, (_, level) => `\n\n${"#".repeat(Number(level) + 1)} `)
    .replace(/<li\b[^<>]*>/gi, "\n- ")
    .replace(/<(td|th)\b[^<>]*>/gi, " | ")
    .replace(/<\/?(p|div|section|header|ul|ol|h[1-6]|tr|table|thead|tbody|blockquote|pre|br|hr|dd|dt|dl|figcaption|figure|summary|details)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]*>/g, " "))
    .split("\n").map(line => line.replace(/[ \t\u00a0]+/g, " ").trim()).filter((line, index, lines) => line || lines[index - 1])
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title, text, links, truncated: html.length > maxCharacters };
}
