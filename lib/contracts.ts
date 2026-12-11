export const LIMITS = {
  fileBytes: 5 * 1024 * 1024,
  videoFrames: 4,
  videoFrameBytes: 512 * 1024,
  transfersPerUser: 6,
  transfersPerApp: 12,
  fileCharacters: 30_000,
  chatFileCharacters: 60_000,
  /** A message can be a long paste (about 33k tokens); the request is still checked against the chosen model's window. */
  inputCharacters: 100_000,
  /** Reasoning is shown, not resent to the model; replies themselves have no app limit (only the model's own output maximum). */
  reasoningCharacters: 32_000,
  codeEventText: 64_000,
  webSources: 8,
  messagesPerChat: 200,
  chatsPerUser: 100,
};
/** Request-body ceiling for anything carrying a message or draft: the longest message, even if every character is escaped, plus room. */
export const MESSAGE_BODY_BYTES = LIMITS.inputCharacters * 6 + 64 * 1024;
export const MEDIA_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "mp4", "mov", "webm", "mkv", "avi"];
export function isMediaExtension(extension: string) { return MEDIA_EXTENSIONS.includes(extension.toLowerCase()); }
/** Uploads other than recordings: documents, text, web pages, ZIP archives and images. */
export const DOCUMENT_EXTENSIONS = ["txt", "md", "csv", "json", "log", "yaml", "yml", "xml", "html", "htm", "pdf", "docx", "xlsx", "zip", "png", "jpg", "jpeg", "webp", "gif"];
export const FILE_ACCEPT = [...DOCUMENT_EXTENSIONS, ...MEDIA_EXTENSIONS].map(extension => `.${extension}`).join(",");
export interface NativeImage { type: "blob"; data: string; mimeType: string; displayName: string }
export interface ImageSource { id: string; fileId: string; name: string; mimeType: string; size: number }
export interface ImageAnalysis { fileId: string; imageId: string; model: string; content: string; createdAt: number }
export type MessageStatus = "complete" | "streaming" | "cancelled" | "error";
export interface Chat {
  id: string;
  title: string;
  model: string;
  /** Reasoning level chosen for this chat (null: the default, medium). */
  thinking?: string | null;
  createdAt: number;
  updatedAt: number;
  draft?: string;
  mode?: "chat" | "code";
  projectPath?: string | null;
}
/** One card in a coding reply: a command, a file change, a read/search, or a note. Approvals live on the card they gate. */
export interface CodeEvent {
  id: string;
  chatId: string;
  messageId: string;
  seq: number;
  kind: "command" | "file" | "tool" | "note";
  data: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}
export interface Message {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  content: string;
  model: string;
  status: MessageStatus;
  error: string | null;
  createdAt: number;
  /** The model's own reasoning summary, shown behind "Show thinking"; never sent back as context. */
  reasoning: string;
  /** Web pages found by web search for this reply (cited ones first); absent when the reply didn't search. */
  sources?: WebSource[];
  /** Reasoning level the reply was requested with (absent for replies from before levels were chosen). */
  thinking?: string | null;
  /** Deep research run that produces this reply. */
  research?: ResearchView;
  /** The message before this one on its branch (null for the first). */
  parentId?: string | null;
  /** For an edited user message: every version of it, oldest first (present only when there are several). */
  siblings?: string[];
  /** On a reply whose request summarised older turns to fit the model's context. */
  contextNote?: string;
  /** A spoken turn from voice mode: the user message is the transcript (no audio is kept), and its reply was spoken. */
  voice?: boolean;
  /** On a reply that went ahead without some of its message's files (they never arrived, failed or were left out): which ones. */
  filesNote?: string;
}
export interface WebSource { url: string; title: string; cited?: boolean }
export type ResearchState = "planning" | "awaiting_start" | "running" | "writing" | "complete" | "cancelled" | "error";
export interface ResearchEntry { kind: "plan" | "search" | "read" | "skip" | "write" | "note"; text: string; url?: string; at: number }
export interface ResearchView {
  id: string;
  state: ResearchState;
  title: string;
  plan: string[];
  log: ResearchEntry[];
  counts: { searches: number; pages: number; failedPages: number; requests: number; userRequests: number };
  limits: { searches: number; pages: number; minutes: number };
  sources: { n: number; url: string; title: string }[];
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}
export interface Attachment {
  id: string;
  chatId: string;
  messageId: string | null;
  name: string;
  size: number;
  characters: number;
  notes: string;
  createdAt: number;
  mimeType?: string;
  frameCount?: number;
  processingStatus?: "uploading" | "queued" | "processing" | "ready" | "failed" | "cancelled";
  processingStage?: string | null;
  processingProgress?: number | null;
  processingError?: string | null;
  uploadComplete?: number;
  messageRole?: "user" | "assistant" | null;
  /** Later versions of the message that carried this attachment over when it was edited. */
  linkedMessageIds?: string[];
  preview?: "image" | "video" | "pdf" | null;
  /** The original is no longer at its place in the media folder (moved, renamed or deleted there). */
  missing?: boolean;
}
/** The processing stage recorded on pictures made by Copilot's image tool; it marks them for later edits. */
export const IMAGE_STAGE = "Created with Copilot image generation";
/** Generated files shown in the chat. Images other than PNG/JPEG/GIF/WebP are drawn as a PNG for display (lib/image-render.ts). */
export const PREVIEW_TYPES: Record<string, "image" | "video" | "pdf"> = {
  "image/png": "image", "image/jpeg": "image", "image/gif": "image", "image/webp": "image",
  "image/svg+xml": "image", "image/bmp": "image", "image/tiff": "image", "image/avif": "image",
  "video/mp4": "video", "video/webm": "video", "application/pdf": "pdf",
};
export interface ChatDetail {
  chat: Chat;
  messages: Message[];
  attachments: Attachment[];
  codeEvents?: CodeEvent[];
  codeLive?: boolean;
}
export interface Model {
  id: string;
  name: string;
  multiplier?: number;
  vision?: boolean;
  maxImages?: number;
  /** Reasoning levels the model supports, in order (none…max); absent when it has no adjustable reasoning. */
  levels?: string[];
}
export type StreamEvent =
  | { type: "start"; user: Message; assistant: Message }
  /** Rejoining a reply that is still running (POST /api/chats/:chatId/live): the turn as it is now; later events follow. */
  | { type: "resume"; user: Message; assistant: Message; stage: string; waiting?: boolean }
  | { type: "delta"; text: string }
  | { type: "replace"; text: string }
  | { type: "reasoning"; text: string; replace?: boolean }
  | { type: "code"; event: CodeEvent }
  | { type: "web"; searching: boolean; searches: number; sources: WebSource[] }
  /** `waiting`: the reply is waiting for its message's files to arrive (they can be left out; see POST .../messages/:id/leave-out). */
  | { type: "progress"; stage: string; waiting?: boolean }
  | { type: "context"; note: string }
  /** The reply goes ahead without some of its message's files (Message.filesNote). */
  | { type: "files"; note: string }
  | { type: "attachments" }
  | { type: "done"; message: Message }
  | { type: "error"; error: string };

/** Voice mode's catalogue and availability (GET /api/voice). */
export interface VoiceStatus {
  available: boolean;
  /** Why voice mode isn't available (not set up on the host, or acting as another user). */
  reason: string | null;
  voices: { id: string; name: string; languages: string[]; gender: string }[];
  defaultVoice: string | null;
  /** This account may use web search, so voice mode can offer its "Search the web" switch. */
  webSearch: boolean;
}
/** Server timings for one voice turn, in milliseconds from when the server received the finish request. */
export interface VoiceTiming {
  audioWait?: number; transcribe?: number; firstToken?: number; firstSpeech?: number; reusedTranscript?: boolean; prewarmed?: boolean;
  /** The reply was the one started speculatively at the pause; `speculations` counts those the turn started (each a Copilot request). */
  speculative?: boolean; speculations?: number;
}
/**
 * POST /api/chats/:chatId/voice streams these, mixed with the ordinary reply events (start, delta, done...): first the transcript
 * (or "empty" when nothing was said, and then no message is created), then the reply, with its speech chunks in order.
 */
export type VoiceStreamEvent = StreamEvent
  | { type: "transcript"; text: string; language: "en" | "hi" }
  | { type: "empty" }
  | { type: "speech"; index: number; text: string; pcm: string; sampleRate: number }
  | { type: "speech-done" }
  | { type: "notice"; text: string }
  | { type: "timing"; timing: VoiceTiming };
/** POST /api/chats/:chatId/messages/:messageId/speak: Read aloud with the local voices, one piece of speech at a time. */
export type ReadAloudEvent =
  | { type: "speech"; index: number; text: string; pcm: string; sampleRate: number }
  | { type: "empty" }
  | { type: "done" }
  | { type: "error"; error: string };
