import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDirectory } from "./config";
import { AppError } from "./errors";
import { extractDocumentFile } from "./file-jobs";
import { htmlToText } from "./html-text.mjs";
import { PageReadError, fetchResource, resourceText, type FetchedResource, type ReaderOptions } from "./page-reader";
import { renderAvailable, renderPage } from "./browser/render";

/**
 * Reads a source for a reply: a web page, a PDF, or a research paper by its link, DOI, arXiv ID or PMC ID. Everything is fetched
 * through the network guard (lib/page-reader.ts). Pages that build their content with JavaScript are rendered in a throwaway
 * headless Brave (lib/browser/render.ts). For papers it looks for a legal open-access copy (arXiv, Europe PMC, OpenAlex, Semantic
 * Scholar) and never gets around a paywall or sign-in: when only a paywalled copy exists, the result says so.
 */
export const SOURCE_LIMITS = { pdfBytes: 50 * 1024 * 1024, apiBytes: 2 * 1024 * 1024, pdfTimeoutMs: 60_000, excerptCharacters: 40_000, sectionCharacters: 4_000, thinText: 1_500, fullText: 8_000 };
export interface SourceText {
  url: string; title: string; text: string;
  /** How it was read: an ordinary page, a page rendered with JavaScript, a PDF, or a full text from Europe PMC. */
  kind: "page" | "rendered" | "pdf" | "fulltext";
  /** What the model should know about where the text came from (an open-access copy, a paywall, a rendered page). */
  notes: string[];
  paywalled?: boolean;
  doi?: string;
}
export interface SourceOptions extends ReaderOptions {
  /** Render pages that need JavaScript (default: when Brave is installed). */
  render?: boolean;
  /** Replaces the network for tests: called for every address with the fetch's options. */
  fetch?: (url: string, options: { maxBytes: number; accept: string; timeoutMs?: number }) => Promise<FetchedResource>;
  renderer?: (url: string, signal?: AbortSignal) => Promise<{ url: string; html: string; title?: string }>;
  pdfText?: (bytes: Buffer, signal?: AbortSignal) => Promise<string>;
}

const DOI = /\b(10\.\d{4,9}\/[^\s"'<>?#]+)/;
const cleanDoi = (value: string) => decodeURIComponent(value).replace(/[.,;)\]]+$/, "").replace(/\/(full|abstract|pdf|epdf|html)$/i, "");
const ARXIV_NEW = /^(\d{4}\.\d{4,5})(v\d+)?$/i;
const ARXIV_OLD = /^([a-z-]+(\.[A-Z]{2})?\/\d{7})(v\d+)?$/i;
/** A bare DOI, arXiv ID or PMC ID becomes its address; anything else must already be an http(s) address. */
export function sourceAddress(input: string) {
  const value = input.trim().replace(/^<|>$/g, "");
  const doi = /^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/i.exec(value);
  if (doi) return `https://doi.org/${doi[1]}`;
  const arxiv = /^(?:arxiv:\s*)?(.+)$/i.exec(value)![1];
  if (ARXIV_NEW.test(arxiv) || ARXIV_OLD.test(arxiv)) return `https://arxiv.org/abs/${arxiv}`;
  if (/^PMC\d+$/i.test(value)) return `https://pmc.ncbi.nlm.nih.gov/articles/${value.toUpperCase()}/`;
  return value;
}
export function arxivId(address: string) {
  try {
    const url = new URL(address);
    if (!/(^|\.)arxiv\.org$/i.test(url.hostname)) return null;
    const match = /^\/(?:abs|pdf|html)\/(.+?)(?:\.pdf)?\/?$/.exec(url.pathname);
    const id = match?.[1];
    return id && (ARXIV_NEW.test(id) || ARXIV_OLD.test(id)) ? id : null;
  } catch { return null; }
}
export function pmcId(address: string) {
  try {
    const url = new URL(address);
    if (!/(^|\.)(ncbi\.nlm\.nih\.gov|europepmc\.org)$/i.test(url.hostname)) return null;
    return /\b(PMC\d+)\b/i.exec(url.pathname)?.[1].toUpperCase() ?? null;
  } catch { return null; }
}
/** The DOI an address names: doi.org links, and publisher links that carry one (/doi/10.…). */
export function doiOf(address: string) {
  try {
    const url = new URL(address);
    if (/(^|\.)doi\.org$/i.test(url.hostname)) return /^\/(10\.\d{4,9}\/.+)$/.exec(url.pathname) ? cleanDoi(url.pathname.slice(1)) : null;
    const found = DOI.exec(decodeURIComponent(url.pathname));
    return found ? cleanDoi(found[1]) : null;
  } catch { return null; }
}
const metaDoi = (html: string) => {
  const found = /<meta[^<>]+name=["'](?:citation_doi|dc\.identifier|prism\.doi|DC\.Identifier)["'][^<>]*content=["'](?:doi:)?\s*(10\.\d{4,9}\/[^"']+)["']/i.exec(html)
    ?? /<meta[^<>]+content=["'](?:doi:)?\s*(10\.\d{4,9}\/[^"']+)["'][^<>]*name=["'](?:citation_doi|dc\.identifier|prism\.doi)["']/i.exec(html);
  return found ? cleanDoi(found[1]) : null;
};
const metaPdf = (html: string, base: string) => {
  const found = /<meta[^<>]+name=["']citation_pdf_url["'][^<>]*content=["']([^"']+)["']/i.exec(html) ?? /<meta[^<>]+content=["']([^"']+)["'][^<>]*name=["']citation_pdf_url["']/i.exec(html);
  try { return found ? new URL(found[1], base).toString() : null; } catch { return null; }
};
const PAYWALL = /\b(buy (this )?(article|chapter|pdf|access)|purchase (this )?(article|access|pdf)|rent (this )?article|subscribe (now )?to (read|continue|access)|access through your institution|check access|get access|institutional (log ?in|sign ?in)|log ?in to (read|access|view)|sign ?in to (read|access|view)|this (content|article) is (only )?available (to|for) subscribers)\b/i;
/** A paper's body sections: a page with these is the full text even when it also offers institutional access. */
const BODY = /(^|\n)#{2,6} (\d+(\.\d+)*\.?\s*)?(introduction|main|background|methods?|materials and methods|methodology|results|discussion|conclusions?)\b/i;
/**
 * A check that a visitor is a person ("Just a moment…", "Making sure you're not a bot!", a CAPTCHA). Model Chat never gets around
 * these, and doesn't render them hoping one passes.
 */
export function botCheck(title: string, text: string, html = "") {
  const words = /^(just a moment|attention required|making sure you'?re not a bot|verifying (that )?you are (a )?human|verifying your browser|checking (if the site connection is secure|your browser)|are you a robot|please verify you are a human|security check|access denied|one more step)/i;
  if (words.test(title.trim()) || words.test(text.trim().replace(/^#+\s*/, ""))) return true;
  return text.length < SOURCE_LIMITS.thinText && /cf-chl|challenge-platform|anubis|hcaptcha|g-recaptcha|cf-turnstile|captcha-delivery|px-captcha/i.test(html);
}
const looksScripted = (html: string, text: string) => text.length < SOURCE_LIMITS.thinText
  && (/enable javascript|requires javascript|javascript is (disabled|required)|loading\.\.\./i.test(text) || /<script\b[^>]*\bsrc=|__NEXT_DATA__|ng-version|data-reactroot|id=["'](root|app|__next|__nuxt)["']/i.test(html));

async function defaultPdfText(bytes: Buffer, signal?: AbortSignal) {
  const root = path.join(dataDirectory, "processing");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(root, "read-"));
  try {
    const input = path.join(directory, "source.pdf"), output = path.join(directory, "text.txt");
    await writeFile(input, bytes, { flag: "wx", mode: 0o600 });
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    try { await extractDocumentFile(input, output, "pdf", controller.signal, () => signal?.throwIfAborted(), () => undefined); }
    finally { signal?.removeEventListener("abort", stop); }
    return await readFile(output, "utf8");
  } catch (error) {
    if (error instanceof AppError) throw new PageReadError(`The PDF couldn't be read: ${error.message}`);
    throw error;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** One source read: the address's text, with notes for the model. */
export async function readSource(input: string, options: SourceOptions = {}): Promise<SourceText> {
  const address = sourceAddress(input);
  let parsed: URL;
  try { parsed = new URL(address); } catch { throw new PageReadError("Give a full http(s) address, a DOI (10.…), an arXiv ID or a PMC ID."); }
  if (!/^https?:$/.test(parsed.protocol)) throw new PageReadError("Only http and https pages can be read.");
  const get = (url: string, maxBytes: number, accept: string, timeoutMs?: number) => options.fetch
    ? options.fetch(url, { maxBytes, accept, timeoutMs })
    : fetchResource(url, { ...options, maxBytes, accept, timeoutMs: timeoutMs ?? options.timeoutMs });
  const json = async (url: string) => {
    const resource = await get(url, SOURCE_LIMITS.apiBytes, "application/json");
    if (resource.status >= 400) return null;
    try { return JSON.parse(resource.body.toString("utf8")) as Record<string, unknown>; } catch { return null; }
  };
  const pdfText = options.pdfText ?? defaultPdfText;
  const readPdf = async (url: string): Promise<SourceText | null> => {
    const resource = await get(url, SOURCE_LIMITS.pdfBytes, "application/pdf,*/*;q=0.5", SOURCE_LIMITS.pdfTimeoutMs);
    if (resource.status >= 400 || !resource.body.subarray(0, 1024).includes("%PDF-")) return null;
    const text = await pdfText(resource.body, options.signal);
    return { url: resource.url, title: "", text, kind: "pdf", notes: [] };
  };
  const arxiv = async (id: string, from = "arXiv"): Promise<SourceText> => {
    const pdf = await readPdf(`https://arxiv.org/pdf/${id}`);
    if (!pdf) throw new PageReadError(`arXiv didn't return the PDF of ${id}.`);
    let title = "";
    try {
      const abs = await get(`https://arxiv.org/abs/${id}`, 1024 * 1024, "text/html");
      title = (resourceText(abs)?.title ?? "").replace(/^\[[^\]]+\]\s*/, "");
    } catch { /* The PDF is what matters. */ }
    return { ...pdf, title: title || `arXiv ${id}`, notes: [`Full text from the arXiv PDF of ${id}${from === "arXiv" ? "" : ` (the open-access copy found through ${from})`}.`] };
  };
  /** A PMC article's full text (JATS XML) from Europe PMC's or NCBI's own API; null when neither offers it (not open access). */
  const europePmc = async (pmcid: string, from?: string): Promise<SourceText | null> => {
    const sources = [
      { api: `https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, name: "Europe PMC", url: `https://europepmc.org/article/PMC/${pmcid}` },
      { api: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=${pmcid.replace(/^PMC/i, "")}`, name: "PubMed Central (NCBI)", url: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/` },
    ];
    for (const source of sources) {
      const resource = await get(source.api, 20 * 1024 * 1024, "application/xml").catch(() => null);
      if (!resource || resource.status >= 400) continue;
      const xml = resource.body.toString("utf8");
      // Only the article's body counts: NCBI returns the front matter alone when the publisher doesn't allow the full text.
      if (!/<body\b/i.test(xml)) continue;
      const title = htmlToText(`<title>${/<article-title[^<>]*>([\s\S]*?)<\/article-title>/i.exec(xml)?.[1]?.replace(/<[^<>]*>/g, "") ?? ""}</title>`).title;
      // Journal and archive identifiers aren't reading matter.
      const body = xml.replace(/<(journal-meta|article-id|custom-meta-group|processing-meta|permissions|funding-group)\b[\s\S]*?<\/\1>/gi, " ");
      const text = htmlToText(body.replace(/<(title|label)\b/gi, "<h3").replace(/<\/(title|label)>/gi, "</h3>"), { maxCharacters: 32 * 1024 * 1024 }).text;
      if (text.length < SOURCE_LIMITS.thinText) continue;
      return { url: source.url, title: title || pmcid, text, kind: "fulltext", notes: [`Full text of ${pmcid} from ${source.name}${from ? ` (the open-access copy found through ${from})` : ""}.`] };
    }
    return null;
  };
  /** Open-access copies that are listed but couldn't be read here (a bot check, an error), for the note. */
  const unreadable: { url: string; reason: string }[] = [];
  /** Legal open-access copies of a DOI, best first: OpenAlex (which includes Unpaywall's data), then Semantic Scholar. */
  const openAccess = async (doi: string): Promise<SourceText | null> => {
    const work = await json(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`).catch(() => null);
    const candidates: { kind: "best" | "arxiv" | "pmc" | "pdf" | "page"; value: string; from: string }[] = [];
    if (work) {
      const ids = (work.ids ?? {}) as Record<string, string>;
      const pmc = /PMC\d+/i.exec(ids.pmcid ?? "")?.[0];
      if (pmc) candidates.push({ kind: "pmc", value: pmc.toUpperCase(), from: "OpenAlex" });
      // OpenAlex's best open-access location prefers the published version: its PDF comes first.
      const best = work.best_oa_location as { is_oa?: boolean; pdf_url?: string | null } | null;
      if (best?.is_oa && best.pdf_url && !arxivId(best.pdf_url)) candidates.push({ kind: "best", value: best.pdf_url, from: "OpenAlex" });
      const locations = [work.best_oa_location, ...((work.locations as unknown[]) ?? [])].filter(Boolean) as { is_oa?: boolean; pdf_url?: string | null; landing_page_url?: string | null }[];
      for (const location of locations) {
        if (!location.is_oa) continue;
        const id = arxivId(location.landing_page_url ?? "") ?? arxivId(location.pdf_url ?? "");
        if (id) candidates.push({ kind: "arxiv", value: id, from: "OpenAlex" });
        if (location.pdf_url) candidates.push({ kind: "pdf", value: location.pdf_url, from: "OpenAlex" });
        if (location.landing_page_url) candidates.push({ kind: "page", value: location.landing_page_url, from: "OpenAlex" });
      }
    }
    const scholar = await json(`https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=title,openAccessPdf,externalIds`).catch(() => null);
    if (scholar) {
      const ids = (scholar.externalIds ?? {}) as Record<string, string>;
      if (ids.ArXiv) candidates.push({ kind: "arxiv", value: ids.ArXiv, from: "Semantic Scholar" });
      if (ids.PubMedCentral) candidates.push({ kind: "pmc", value: `PMC${String(ids.PubMedCentral).replace(/^PMC/i, "")}`, from: "Semantic Scholar" });
      const pdf = (scholar.openAccessPdf as { url?: string } | null)?.url;
      if (pdf) candidates.push({ kind: "pdf", value: pdf, from: "Semantic Scholar" });
    }
    const seen = new Set<string>();
    let partial: SourceText | null = null;
    const rank = { best: 0, pmc: 1, arxiv: 2, pdf: 3, page: 4 };
    candidates.sort((a, b) => rank[a.kind] - rank[b.kind]);
    for (const candidate of candidates.slice(0, 8)) {
      const key = `${candidate.kind}:${candidate.value}`;
      if (seen.has(key) || (candidate.kind === "page" && doiOf(candidate.value) === doi)) continue;
      seen.add(key);
      options.signal?.throwIfAborted();
      try {
        const found = candidate.kind === "arxiv" ? await arxiv(candidate.value, candidate.from)
          : candidate.kind === "pmc" ? await europePmc(candidate.value, candidate.from)
          : candidate.kind === "pdf" || candidate.kind === "best" ? await readPdf(candidate.value)
          : await readHtml(candidate.value, false, true);
        if (found && found.text.length > SOURCE_LIMITS.thinText && !found.paywalled) {
          // A repository's record page (title, authors, abstract) isn't the paper: keep looking for a full text.
          if (found.kind !== "pdf" && found.kind !== "fulltext" && found.text.length < SOURCE_LIMITS.fullText) { partial ??= found; continue; }
          if (candidate.kind === "best" || candidate.kind === "pdf" || candidate.kind === "page") found.notes = [`Open-access copy found through ${candidate.from}: ${found.url}`, ...found.notes];
          return { ...found, title: found.title || String(work?.title ?? scholar?.title ?? ""), doi };
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (candidate.kind !== "arxiv" && candidate.kind !== "pmc") unreadable.push({ url: candidate.value, reason: error instanceof PageReadError ? error.message.split(". ")[0] : "it couldn't be read" });
      }
    }
    if (partial) return { ...partial, title: partial.title || String(work?.title ?? scholar?.title ?? ""), doi, notes: [`An open-access copy is listed at ${partial.url}, but only its record page (details and usually the abstract) could be read here, not the full text. Say so, and suggest opening that page or uploading the PDF.`, ...partial.notes] };
    return null;
  };
  /** `certain`: the page says it needs a subscription or sign-in; otherwise only its abstract is visible and no full text was found. */
  const paywalled = (url: string, doi: string | null, partial?: SourceText, certain = true): SourceText => ({
    url, title: partial?.title ?? "", text: partial?.text ?? "", kind: partial?.kind ?? "page", doi: doi ?? undefined, paywalled: true,
    notes: [`${certain ? "This source is behind a paywall or sign-in" : "Only this page (usually the abstract) is public here; the full text appears to need a subscription or sign-in"}${doi
      ? unreadable.length ? `. An open-access copy of DOI ${doi} is listed at ${unreadable[0].url}, but it couldn't be read here (${unreadable[0].reason})` : `, and no legal open-access copy of DOI ${doi} was found (OpenAlex, Semantic Scholar, Europe PMC, arXiv)`
      : ""}. ${partial?.text ? "Only the publicly visible part is included. " : ""}Don't try to get around it: say so, and suggest the user ${unreadable.length ? "opens the open-access copy in their browser or " : ""}uploads the PDF if they have access.`, ...(partial?.notes ?? [])],
  });
  /** A web page: rendered when it needs JavaScript; a paper's landing page leads to its PDF or an open-access copy. */
  const readHtml = async (url: string, follow = true, openAccessTried = false): Promise<SourceText> => {
    const resource = await get(url, SOURCE_LIMITS.pdfBytes, "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5");
    const host = new URL(resource.url).hostname;
    if (resource.body.subarray(0, 1024).includes("%PDF-") || /application\/pdf/.test(resource.contentType)) {
      if (resource.status >= 400) throw new PageReadError(`${host} answered HTTP ${resource.status}.`);
      return { url: resource.url, title: "", text: await pdfText(resource.body, options.signal), kind: "pdf", notes: [] };
    }
    const raw = resource.body.subarray(0, 1024 * 1024).toString("latin1");
    const doi = doiOf(resource.url) ?? doiOf(url) ?? metaDoi(raw);
    if (resource.status >= 400) {
      if (follow && doi && [401, 402, 403, 451].includes(resource.status)) return (openAccessTried ? null : await openAccess(doi)) ?? paywalled(resource.url, doi);
      throw new PageReadError(`${host} answered HTTP ${resource.status}.`);
    }
    const page = resourceText(resource);
    if (!page) throw new PageReadError(`This link is a ${resource.contentType.split(";")[0] || "file"} that can't be read as text.`);
    const checked = async (): Promise<never> => {
      if (follow && doi && !openAccessTried) {
        const open = await openAccess(doi);
        if (open) throw Object.assign(new Error("found"), { found: open });
      }
      throw new PageReadError(`${host} shows a check that the visitor is a person ("${(page.title || page.text).replace(/\s+/g, " ").slice(0, 60)}") before its content. Model Chat doesn't get around these. Look for another copy (for example with find_paper), or suggest the user opens it in their browser or uploads the document.`);
    };
    try {
      if (botCheck(page.title, page.text, raw)) await checked();
      let result: SourceText = { url: resource.url, title: page.title || host, text: page.text, kind: "page", notes: [], doi: doi ?? undefined };
      let html = raw;
      if ((options.render ?? renderAvailable()) && looksScripted(raw, page.text)) {
        const render = options.renderer ?? renderPage;
        const rendered = await render(resource.url, options.signal);
        const text = htmlToText(rendered.html, { base: rendered.url });
        if (botCheck(rendered.title || text.title, text.text, rendered.html)) await checked();
        if (text.text.length > page.text.length) {
          html = rendered.html;
          result = { ...result, url: rendered.url, title: rendered.title || text.title || result.title, text: text.text, kind: "rendered", notes: ["This page builds its content with JavaScript; it was rendered read-only in a throwaway browser."] };
        }
      }
      const fullHere = BODY.test(result.text);
      // A paper's landing page: its full text is usually the PDF the page names.
      const pdf = metaPdf(html, result.url);
      if (pdf && !fullHere) {
        const full = await readPdf(pdf).catch(() => null);
        if (full && full.text.length > result.text.length) return { ...full, title: result.title, doi: doi ?? undefined, notes: [`Full text from the PDF this page links to (${full.url}).`] };
      }
      // Behind a paywall (its wording and no body sections), or a paper's page showing only its abstract: look for an open-access copy.
      const blocked = PAYWALL.test(result.text) && !fullHere;
      const abstractOnly = Boolean(doi || pdf || /<meta[^<>]+name=["']citation_title["']/i.test(html)) && !fullHere && result.text.length < SOURCE_LIMITS.fullText;
      if (blocked || abstractOnly) {
        const open = follow && doi && !openAccessTried ? await openAccess(doi) : null;
        return open ?? paywalled(result.url, doi, result, blocked);
      }
      if (!result.text) throw new PageReadError("The page has no readable text.");
      return result;
    } catch (error) {
      const found = (error as { found?: SourceText }).found;
      if (found) return found;
      throw error;
    }
  };

  const arxivAddress = arxivId(address);
  if (arxivAddress) return arxiv(arxivAddress);
  const pmc = pmcId(address);
  if (pmc) {
    const full = await europePmc(pmc);
    if (full) return full;
  }
  const doi = /(^|\.)doi\.org$/i.test(parsed.hostname) ? doiOf(address) : null;
  if (doi) {
    // A DOI: an open-access copy if there is one, otherwise whatever the publisher shows.
    const open = await openAccess(doi);
    if (open) return open;
    const landing = await readHtml(address, true, true);
    return landing.paywalled || landing.text.length > SOURCE_LIMITS.fullText || BODY.test(landing.text) ? { ...landing, doi } : paywalled(landing.url, doi, landing, false);
  }
  return readHtml(address);
}

/**
 * The part of a long text the model gets: the whole text when it fits, otherwise labelled sections chosen for `focus` (plus the
 * opening section, where a paper's title and abstract are) up to `budget` characters, or exactly the `sections` asked for.
 */
export function sourceExcerpt(text: string, focus = "", sections: number[] = [], budget = SOURCE_LIMITS.excerptCharacters) {
  const size = SOURCE_LIMITS.sectionCharacters;
  const total = Math.max(1, Math.ceil(text.length / size));
  if (text.length <= budget && !sections.length) return { text, complete: true, total, shown: Array.from({ length: total }, (_, index) => index + 1) };
  const section = (n: number) => text.slice((n - 1) * size, n * size);
  let chosen: number[];
  if (sections.length) chosen = [...new Set(sections.filter(n => Number.isInteger(n) && n >= 1 && n <= total))].slice(0, Math.floor(budget / size));
  else {
    const words = [...new Set((focus.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter(word => !["the", "and", "what", "this", "that", "with", "paper", "about"].includes(word)))].slice(0, 16);
    const scores = Array.from({ length: total }, (_, index) => {
      const lower = section(index + 1).toLowerCase();
      return { n: index + 1, score: words.reduce((sum, word) => sum + (lower.split(word).length - 1), 0) };
    });
    const room = Math.floor(budget / size);
    const ranked = words.length ? scores.filter(item => item.score > 0).sort((a, b) => b.score - a.score).map(item => item.n) : [];
    // Without a focus (or nothing matching), sections spread evenly through the text.
    const spread = Array.from({ length: room }, (_, index) => Math.round(1 + index * (total - 1) / Math.max(1, room - 1)));
    chosen = [...new Set([1, ...ranked, ...spread])].slice(0, room).sort((a, b) => a - b);
  }
  const body = chosen.map(n => `[Section ${n} of ${total}]\n${section(n)}`).join("\n\n");
  return {
    text: `[Selected excerpts: sections ${chosen.join(", ")} of ${total}, from ${text.length.toLocaleString("en-US")} characters. This is not the entire document; do not claim complete coverage. Ask for other sections by number to read them.]\n\n${body}`,
    complete: false, total, shown: chosen,
  };
}
