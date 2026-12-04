/**
 * Turns a reply that is still being written into pieces to speak: the first piece as soon as a clause is complete (so speech
 * starts while the model writes), then whole sentences. Markdown is stripped, code blocks and tables are skipped (they stay in
 * the chat), and links are read by their text.
 */
const SENTENCE_END = /[.!?।॥](?=["'”’)\]]*(\s|$))/g;
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|Prof|St|No|approx|incl|Inc|Ltd|Jr|Sr)\.$/i;
/** The first piece ends at its first clause of at least this many words, or is cut after FIRST_PIECE_WORDS words: a short first piece is synthesised sooner, so the voice starts sooner. */
const FIRST_CLAUSE_WORDS = 3;
const FIRST_PIECE_WORDS = 6;
const MAX_PIECE = 220;

/** Whisper's non-speech markers ("[Music]", "(applause)", "♪") aren't words the user said. */
export function cleanTranscript(text: string) {
  const words = text.replace(/[[(（][^\])）]{0,40}[\])）]/g, " ").replace(/[♪♫]/g, " ").replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(words) ? words : "";
}

/** Plain words for speaking: no markdown, code, tables, link targets, citations or HTML. */
export function speakable(markdown: string) {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/^\s*\|.*\|\s*$/gm, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
    .replace(/\[\d+(?:[,–-]\s*\d+)*\]/g, "")
    .replace(/https?:\/\/\S+/g, "the link")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+•]\s+/gm, "")
    .replace(/^\s*(\d+)[.)]\s+/gm, "$1, ")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, " ")
    .replace(/[*#]+/g, " ")
    // The voice would read an emoji's name aloud.
    .replace(/(\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D)+/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?;:।॥])/g, "$1")
    .trim();
}

export class SpeechSegmenter {
  private spoken = 0;
  private pieces = 0;
  /** A fragment of one or two words ("Yes." / "हाँ।") waits to be spoken with the next piece; the voice sounds poor on very short inputs. */
  private carry = "";
  /** Pieces of `text` (the reply so far) that are complete and not yet returned. With `final`, everything that is left. */
  next(text: string, final = false): string[] {
    const out: string[] = [];
    for (;;) {
      const rest = text.slice(this.spoken);
      const lead = /^\s*/.exec(rest)![0].length;
      if (lead) { this.spoken += lead; continue; }
      // A code block is never spoken: skip it once it closes, and wait while it is still open.
      const fence = rest.indexOf("```");
      const before = fence >= 0 ? rest.slice(0, fence) : rest;
      const end = this.boundary(before, final || fence >= 0);
      if (end > 0) { this.emit(out, before.slice(0, end), end, final); continue; }
      if (fence < 0) break;
      const close = rest.indexOf("```", fence + 3);
      if (close < 0) { if (final) this.spoken = text.length; break; }
      this.spoken += close + 3;
    }
    if (final && this.carry) { out.push(this.carry); this.carry = ""; this.pieces++; }
    return out;
  }
  private emit(out: string[], raw: string, consumed: number, final: boolean) {
    this.spoken += consumed;
    const words = speakable(raw);
    if (!/[\p{L}\p{N}]/u.test(words)) return;
    const piece = this.carry ? `${this.carry}${/[.,!?;:।॥]$/.test(this.carry) ? "" : ","} ${words}` : words;
    if (!final && piece.split(/\s+/).length < 3) { this.carry = piece; return; }
    this.carry = "";
    out.push(piece); this.pieces++;
  }
  /** Where the next piece ends in `text`, or 0 if it isn't complete yet. */
  private boundary(text: string, final: boolean) {
    // Paragraphs and list items end a piece.
    const newline = text.search(/\n\s*\n|\n\s*([-*+•]|\d+[.)])\s/);
    let end = 0;
    for (const match of text.matchAll(SENTENCE_END)) {
      const at = match.index! + 1;
      // At the end of what has arrived so far it may still be "3." of "3.5": wait for the next character.
      if (at === text.length && !final) break;
      if (ABBREVIATION.test(text.slice(Math.max(0, at - 8), at))) continue;
      // "2." at the start of a line is a list number, not the end of a sentence.
      if (/(^|\n)\s*\d+$/.test(text.slice(0, match.index))) continue;
      end = at; break;
    }
    if (newline > 0 && (!end || newline < end)) end = newline + 1;
    if (!end && this.pieces === 0) {
      // The first piece may end at a clause, so the voice starts sooner.
      for (const match of text.matchAll(/[,;:—–](?=\s)/g)) {
        if (text.slice(0, match.index).trim().split(/\s+/).length >= FIRST_CLAUSE_WORDS) { end = match.index! + 1; break; }
      }
    }
    if (!end && this.pieces === 0 && !final) {
      // A long first sentence (nine words and still no break): cut after the sixth word; the rest follows without a gap.
      const words = [...text.matchAll(/\S+(\s+|$)/g)];
      if (words.length >= FIRST_PIECE_WORDS + 3 && /\s$/.test(words[FIRST_PIECE_WORDS - 1][0])) end = words[FIRST_PIECE_WORDS - 1].index! + words[FIRST_PIECE_WORDS - 1][0].length;
    }
    if (!end && text.length > MAX_PIECE) {
      const cut = Math.max(text.lastIndexOf(", ", MAX_PIECE), text.lastIndexOf(" ", MAX_PIECE));
      end = cut > 40 ? cut + 1 : MAX_PIECE;
    }
    if (!end && final && text.trim()) end = text.length;
    return end;
  }
}

/** The spoken style for voice turns: short spoken sentences, the user's language and script, nothing that only works on screen. */
export const VOICE_STYLE = [
  "This is a spoken conversation in Model Chat's voice mode: the user talks, their words reach you as a transcript, and your reply is read aloud by a voice on their device.",
  "Answer the way you would speak: short, natural sentences; get to the point; usually two to five sentences unless the user asks for more.",
  "Don't use markdown, headings, bullet lists, tables, emoji or code unless the user explicitly asks for them; if they ask for code or a table, say briefly that you've put it in the chat and keep the spoken part short.",
  "Reply in the language the user spoke. For Hindi or Hinglish, write Hindi words in Devanagari and keep English words in Latin letters, the way the user mixes them.",
  "The transcript can contain recognition mistakes; if something looks misheard, go with the most likely meaning or ask briefly.",
  "If an image comes with the message, it is what the user's camera or screen shows right now; refer to it naturally.",
].join("\n");
