"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { AppWindow, ArrowDown, ArrowRight, ArrowUp, AudioLines, BookOpen, Brain, ChevronDown, ChevronLeft, ChevronRight, Code2, Eye, FileText, FileX, FolderOpen, Globe, Image as ImageIcon, Layers, Leaf, LoaderCircle, LogOut, Menu, MessageSquare, Mic, Moon, PanelLeft, PanelRight, Pencil, Plus, RefreshCw, Settings2, ShieldCheck, Smartphone, Square, SquarePen, Sun, Telescope, Trash2, Volume2, X } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkLineBreaks } from "@/lib/markdown-breaks";
import { modelLabel } from "@/lib/model-label";
import { FILE_ACCEPT, LIMITS, type Attachment, type Chat, type ChatDetail, type Message, type Model, type ReadAloudEvent, type StreamEvent, type VoiceStatus, type WebSource } from "@/lib/contracts";
import { dictationConstructor, voiceError, type Dictation, type VoiceWindow } from "@/lib/voice";
import { DEMOS, type DemoId } from "@/lib/demos";
import type { AccountView, AppUser } from "@/lib/access";
import { AdminPanel } from "./admin-panel";
import { BrowserPanel } from "./browser-panel";
import { CodeCard, CodePanel, ProjectPicker, TwoFactorSettings, folderName, mergeCodeEvent, type CodingStatus, type Decision, type PanelTab } from "./code-mode";
import { LampLight } from "./lamp-light";
import { ModelPicker } from "./model-picker";
import { ImagePlaceholder, ImageTile, isImageFile } from "./image-view";
import { ACTIVE_RESEARCH, ResearchCard } from "./research-card";
import { ThreadNav } from "./thread-nav";
import { BackgroundMonitor, VoiceMode, audioSessionInfo, dictationDiagnostic, failureName, readSavedPreferences, savePreferences, setAudioSessionType, thisDevice, unlockVoiceAudio, voiceDiagnostic, voiceLabel, voiceUnlockError } from "./voice-mode";
import { DictationProblem, LocalDictation, type DictationPhase } from "./local-dictation";
import { DICTATION_MAX_MS, LineSplitter, VOICE_CHAT_HINT, VOICE_SPEED, chooseVoice, insertDictation, pcm16Base64ToFloat32, voiceBlocked, voiceFailure } from "@/lib/voice-client";
import { isThinkingLevel, nearestLevel, THINKING_LABELS, type ThinkingLevel } from "@/lib/thinking";
import { THEME_STORAGE_KEY, type Theme } from "@/lib/theme";
import { softwareRendering } from "@/lib/render-tier";

// The theme is chosen per browser (dark unless this browser picked light); app/layout.tsx applies it before the first paint.
function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#fafaf9" : "#131412");
  try { localStorage.setItem(THEME_STORAGE_KEY, theme); } catch { /* Storage can be blocked; the choice then lasts for this page only. */ }
}

type User = AppUser;
/** A file on its way from this page. `sent`: the message it went with (it keeps uploading; that message's reply waits for it). */
type Transfer = { id: string; name: string; size: number; image: boolean; chatId?: string; progress: number; fileId?: string; error?: string; active: boolean; sent?: string };
/** Longest a single upload request may take before it's tried again (a stalled connection, or an iPhone that paused the page). */
const TRANSFER_TIMEOUT_MS = 180_000;
/** Above this many files, the composer and sent messages show a one-line summary that opens into the full list. */
const FILE_LIST_COLLAPSE = 10;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
});
/** In the background (an iPhone pauses the page) or offline: waits until the page is back and online. Says whether it waited. */
async function whenReachable(signal: AbortSignal) {
  const away = () => document.visibilityState === "hidden" || !navigator.onLine;
  if (!away()) return false;
  await new Promise<void>((resolve, reject) => {
    const check = () => { if (!away()) { done(); resolve(); } };
    const abort = () => { done(); reject(signal.reason); };
    const done = () => { document.removeEventListener("visibilitychange", check); window.removeEventListener("online", check); signal.removeEventListener("abort", abort); };
    document.addEventListener("visibilitychange", check); window.addEventListener("online", check); signal.addEventListener("abort", abort, { once: true });
  });
  return true;
}
/**
 * One upload request, tried again with backoff (1 s doubling, up to 30 s; 8 retries) when the network, the link or the server had a
 * passing problem. Time spent in the background or offline doesn't use up a retry: it waits to come back first.
 */
async function retrying<T>(request: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, retries = 8): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await request(AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)])); }
    catch (error) {
      if (signal.aborted) throw error;
      const passing = error instanceof TypeError || error instanceof SyntaxError || (error instanceof DOMException && error.name === "TimeoutError")
        || (error instanceof RequestError && (error.status >= 500 || error.status === 429 || error.status === 408));
      if (!passing) throw error;
      if (await whenReachable(signal)) { attempt--; continue; }
      if (attempt >= retries) throw error;
      await sleep(Math.min(30_000, 1000 * 2 ** attempt), signal);
    }
  }
}
/** The reply's connection ended before its last event (the reply itself goes on on the host). */
class Disconnected extends Error { constructor() { super("The connection ended before the reply finished. Your saved chat will show its current state."); } }
class RequestError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { ...(init?.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}), ...init?.headers } });
  const data = await response.json();
  if (!response.ok) throw new RequestError(data.error?.message || data.error || data.message || "The request failed.", response.status, data.code);
  return data as T;
}
function message(error: unknown) { return error instanceof Error ? error.message : "Something went wrong. Please try again."; }
/** The open chat's latest answer, for voice chat's "answered while Model Chat was in the background". */
function lastAnswer(detail: ChatDetail | null) {
  const messages = detail?.messages ?? [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (item.role === "assistant") return { id: item.id, chatId: item.chatId, text: item.content, status: item.status };
  }
  return null;
}
/** Read aloud's voice and speed on the host: the same choice as voice chat's settings, saved in this browser. */
function ReadAloudVoice({ status }: { status: VoiceStatus }) {
  const [prefs, setPrefs] = useState(() => readSavedPreferences());
  const update = (change: { voice?: string; speed?: number }) => { savePreferences(change); setPrefs(readSavedPreferences()); };
  return <div className="read-aloud-voice">
    <label className="voice-field"><span>Voice for Read aloud and voice chat</span>
      <select value={chooseVoice(prefs.voice, status.voices, status.defaultVoice) ?? ""} onChange={event => update({ voice: event.target.value })}>
        {status.voices.map(item => <option key={item.id} value={item.id}>{voiceLabel(item)}</option>)}
      </select></label>
    <label className="voice-field"><span>Speed <output>{prefs.speed.toFixed(2)}×</output></span>
      <input type="range" min={VOICE_SPEED.min} max={VOICE_SPEED.max} step={VOICE_SPEED.step} value={prefs.speed} onChange={event => update({ speed: Number(event.target.value) })} /></label>
  </div>;
}
/** The host keeps a session started while typing for 4 minutes; typing after 3 starts it again. */
const PREWARM_REPEAT_MS = 3 * 60_000;
function IconButton({ label, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className="icon-button" aria-label={label} title={label} {...props}>{children}</button>;
}
function Md({ text }: { text: string }) {
  return <Markdown remarkPlugins={[remarkGfm, remarkLineBreaks]} skipHtml disallowedElements={["img"]} components={{
    a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
  }}>{text}</Markdown>;
}
// The model's own reasoning, collapsed by default like Gemini's "Show thinking"; only rendered when the model sent some.
function Thinking({ text, live, open, onToggle }: { text: string; live: boolean; open: boolean; onToggle: () => void }) {
  return <div className={`thinking-block ${open ? "open" : ""} ${live ? "live" : ""}`}>
    <button type="button" className="thinking-toggle" aria-expanded={open} onClick={onToggle}>
      <Brain size={16} /><span>{open ? "Hide thinking" : "Show thinking"}</span>{live && <span className="thinking-live">Thinking</span>}<ChevronDown size={16} />
    </button>
    {open && <div className="reasoning markdown"><Md text={text} /></div>}
  </div>;
}
// Pages web search found for a reply, cited ones first. Only http(s) links are shown; they open in a new tab without a referrer.
function Sources({ sources }: { sources: WebSource[] }) {
  const items = sources.flatMap(source => {
    try {
      const url = new URL(source.url);
      return url.protocol === "https:" || url.protocol === "http:" ? [{ ...source, host: url.hostname.replace(/^www\./, "") }] : [];
    } catch { return []; }
  });
  if (!items.length) return null;
  return <div className="web-sources" role="group" aria-label="Sources">
    <span className="web-sources-label"><Globe size={14} aria-hidden="true" />Sources</span>
    {items.map((source, index) => <a key={source.url} className={`source-chip ${source.cited ? "cited" : ""}`} href={source.url} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer" title={source.url}>
      <span className="source-index">{index + 1}</span><span className="source-title">{source.title || source.host}</span><span className="source-host">{source.host}</span>
    </a>)}
  </div>;
}
function Brand() { return <div className="brand"><span className="brand-icon" aria-hidden="true"><Leaf size={16} /></span><span>model<span className="brand-light">chat</span></span></div>; }
function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
const fileKind = (name: string) => (name.includes(".") ? name.split(".").pop()!.toUpperCase() : "File");
// The sample budget from the built-in demo, drawn as the sign-in preview.
const PREVIEW_BUDGET = [
  { category: "Groceries", planned: 320, actual: 355 },
  { category: "Transport", planned: 120, actual: 95 },
  { category: "Books", planned: 80, actual: 50 },
  { category: "Entertainment", planned: 100, actual: 145 },
];
function BudgetPreview() {
  const left = 120;
  const width = 260;
  const scale = (value: number) => Math.round(value / 360 * width);
  return <figure className="auth-preview" aria-label="Example conversation from the sample budget demo">
    <figcaption className="preview-label">Example · sample budget demo</figcaption>
    <div className="preview-user"><span className="preview-chip"><FileText size={16} /> sample-budget.csv</span><p>Which category went furthest over budget?</p></div>
    <div className="preview-reply">
      <span className="model-tag">Claude Sonnet 5.5</span>
      <p>Entertainment, by 45 USD. You planned 620 USD and spent 645 USD in total.</p>
      <div className="exhibit preview-exhibit">
        <svg viewBox="0 0 430 128" role="img" aria-label="Planned and actual spending for four categories; entertainment is furthest over">
          {[0, 120, 240, 360].map(value => <line key={value} x1={left + scale(value)} x2={left + scale(value)} y1="4" y2="124" className="preview-grid" />)}
          {PREVIEW_BUDGET.map((row, index) => {
            const y = 8 + index * 30;
            const over = row.category === "Entertainment";
            return <g key={row.category}>
              <text x="4" y={y + 14} className="preview-axis">{row.category}</text>
              <rect x={left} y={y} width={scale(row.planned)} height="8" rx="2" className="bar-planned" />
              <rect x={left} y={y + 10} width={scale(row.actual)} height="8" rx="2" className={over ? "bar-over" : "bar-actual"} />
              <text x={left + scale(row.actual) + 8} y={y + 18} className={over ? "preview-value over" : "preview-value"}>{row.actual}</text>
            </g>;
          })}
        </svg>
        <figcaption><span>budget-chart.png</span><span className="legend"><i className="swatch planned" />Planned<i className="swatch actual" />Actual<i className="swatch over" />Furthest over</span></figcaption>
      </div>
    </div>
  </figure>;
}

export function ChatApp() {
  const [user, setUser] = useState<User | null>(null);
  const [actor, setActor] = useState<User | null>(null);
  const [admin, setAdmin] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [draftState, setDraftState] = useState<"saved" | "saving" | "error">("saved");
  const [booting, setBooting] = useState(true);
  const [access, setAccess] = useState<{ registrationAllowed: boolean; tunnelMode: boolean; installAddress?: string | null }>({ registrationAllowed: false, tunnelMode: false });
  const [notice, setNotice] = useState("");
  // A notice shown as a success (green) instead of an error: only when it is still exactly this text.
  const [okNotice, setOkNotice] = useState("");
  const [rescanning, setRescanning] = useState(false);
  const [chats, setChats] = useState<Chat[]>([]);
  const [detail, setDetail] = useState<ChatDetail | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  // The thinking level the user asked for (null: the default, medium); each model gets it or its nearest supported level.
  const [thinking, setThinking] = useState<string | null>(null);
  const [research, setResearch] = useState(false);
  const [researchDeciding, setResearchDeciding] = useState<string | null>(null);
  const [modelLoading, setModelLoading] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [loadingChat, setLoadingChat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  // The reply on screen is waiting for its message's files (it can start without them).
  const [waitingFiles, setWaitingFiles] = useState(false);
  // Long file lists opened in full: "composer", or a message's id.
  const [openFileLists, setOpenFileLists] = useState<Set<string>>(new Set());
  const [streamStage, setStreamStage] = useState("Waiting for the model");
  /** Following a reply that is still running on the host (see the live effect), so its stage shows. */
  const [rejoined, setRejoined] = useState(false);
  const [followAgain, setFollowAgain] = useState(0);
  /** The page came back while sending: its own connection was given up and the chat follows the reply instead. */
  const handoff = useRef(false);
  const [mediaInfo, setMediaInfo] = useState<{ ready: boolean; model: string | null; message: string } | null>(null);
  const [sandboxInfo, setSandboxInfo] = useState<{ ready: boolean; message: string; libraries: string[]; limits: { wallSeconds: number; memoryBytes: number; workBytes: number; outputFiles: number; cpus: number } | null } | null>(null);
  const [filePreview, setFilePreview] = useState<{ name: string; text: string; notes: string; nextCursor: number | null; cursor: number; file: Attachment } | null>(null);
  const [draft, setDraft] = useState("");
  const [sidebar, setSidebar] = useState(false);
  const [settings, setSettings] = useState(false);
  const [theme, setTheme] = useState<Theme>("dark");
  useEffect(() => {
    const current: Theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    setTheme(current);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", current === "light" ? "#fafaf9" : "#131412");
    softwareRendering();
  }, []);
  const chooseTheme = (next: Theme) => { applyTheme(next); setTheme(next); };
  const [menu, setMenu] = useState(false);
  const [how, setHow] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  const [rename, setRename] = useState<Chat | null>(null);
  const [deleteChat, setDeleteChat] = useState<Chat | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [dictationAvailable, setDictationAvailable] = useState(false);
  /** Dictate with this PC's speech engine: what it's doing, since when, and the seconds recorded so far. */
  const [dictating, setDictating] = useState<{ phase: DictationPhase; since: number } | null>(null);
  const [dictationSeconds, setDictationSeconds] = useState(0);
  const [speechAvailable, setSpeechAvailable] = useState(false);
  const [speaking, setSpeaking] = useState<string | null>(null);
  const [voiceConsent, setVoiceConsent] = useState(false);
  const [voiceDialog, setVoiceDialog] = useState(false);
  const [rail, setRail] = useState(false);
  const [openThinking, setOpenThinking] = useState<Set<string>>(() => new Set());
  const [codeStatus, setCodeStatus] = useState<CodingStatus | null>(null);
  const [webInfo, setWebInfo] = useState<{ enabled: boolean; scope: string; reason: string | null } | null>(null);
  // The account's own Brave browser: whether this host can run it, whether replies may use it, and whether its live view is open.
  const [browserInfo, setBrowserInfo] = useState<{ available: boolean; reason: string | null } | null>(null);
  const [browserMode, setBrowserMode] = useState(false);
  const [browserPanel, setBrowserPanel] = useState(false);
  const [clearingBrowser, setClearingBrowser] = useState(false);
  // Voice mode: whether this host can run it (its local speech engine), and the AudioContext of the open voice view.
  const [voiceInfo, setVoiceInfo] = useState<VoiceStatus | null>(null);
  const [voiceAudio, setVoiceAudio] = useState<AudioContext | null>(null);
  /** iPhone: the tap that opened voice chat set Safari's audio session, so answers keep speaking in the background. */
  const [voiceSpeakHidden, setVoiceSpeakHidden] = useState(false);
  const [projectPicker, setProjectPicker] = useState(false);
  const [codePanel, setCodePanel] = useState<PanelTab | null>(null);
  const [deciding, setDeciding] = useState<Set<string>>(() => new Set());
  // Editing a sent message in place: its new text and which of its attachments the new version keeps.
  const [editing, setEditing] = useState<{ id: string; text: string; keep: string[] } | null>(null);
  const [branching, setBranching] = useState(false);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bottom = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const recognition = useRef<Dictation | null>(null);
  const localDictation = useRef<LocalDictation | null>(null);
  const dictationLevel = useRef<HTMLSpanElement>(null);
  /** Dictation was stopped with its button, so ending without words isn't a problem worth a notice. */
  const dictationStopped = useRef(false);
  const generation = useRef<AbortController | null>(null);
  const uploadController = useRef<AbortController | null>(null);
  const transferControllers = useRef(new Map<string, AbortController>());
  // The transfers as they are now (state lags a render), the shared upload slots, and selections still getting their file IDs.
  const transfersNow = useRef<Transfer[]>([]);
  const uploadSlots = useRef<{ active: number; waiting: (() => void)[] }>({ active: 0, waiting: [] });
  const uploadStarts = useRef(new Set<Promise<unknown>>());
  // Files removed from the message box whose removal the host hasn't confirmed yet: never sent with a message meanwhile.
  const removedFiles = useRef(new Set<string>());
  const speechEpoch = useRef(0);
  const draftRef = useRef(draft);
  const selection = useRef(0);
  const userRef = useRef<User | null>(null);
  const detailRef = useRef<ChatDetail | null>(null);
  const demoLaunch = useRef(false);
  const workspaceEpoch = useRef(0);
  const modelRef = useRef(selectedModel);
  const thinkingRef = useRef<string | null>(null);
  const busyRef = useRef(busy);
  const draftWrite = useRef<Promise<void> | null>(null);
  const chatCreation = useRef<{ owner?: string; epoch: number; promise: Promise<Chat> } | null>(null);
  const draftSaved = useRef<{ userId: string; chatId?: string; draft: string; model: string; thinking?: string | null } | null>(null);
  /** The chat, model and thinking level the host last started a session for while typing (see prewarmReply). */
  const prewarmed = useRef<{ key: string; at: number } | null>(null);
  /** Read aloud with the host's voices: its request, sound output and the sentences scheduled to play. */
  const localSpeech = useRef<{ controller: AbortController; context: AudioContext; sources: Set<AudioBufferSourceNode>; background?: BackgroundMonitor; cleanup?: () => void } | null>(null);
  userRef.current = user;
  detailRef.current = detail;
  draftRef.current = draft;
  modelRef.current = selectedModel;
  thinkingRef.current = thinking;
  busyRef.current = busy;
  const pending = detail?.attachments.filter(f => !f.messageId) || [];
  const readyPending = pending.filter(file => !file.processingStatus || file.processingStatus === "ready");
  // Files this page is still sending for the next message (ones already sent with a message aren't the composer's).
  const composerTransfers = transfers.filter(item => !item.sent && (item.chatId ?? "") === (detail?.chat.id ?? ""));
  const uploading = composerTransfers.some(item => !item.error);
  const processing = detail?.attachments.some(file => ["uploading", "queued", "processing"].includes(file.processingStatus || "")) || false;
  // A deep research run works in the background: it blocks sending in its own chat but never switching chats or accounts.
  const researchActive = Boolean(detail?.messages.some(m => m.research && ACTIVE_RESEARCH.includes(m.research.state)));
  const remoteBusy = Boolean(detail?.messages.some(m => m.status === "streaming" && !m.research));
  const locked = busy || uploading || loadingChat || remoteBusy || demoLoading || switching;
  // Sending doesn't wait for uploads: the reply waits for them on the host.
  const sendLocked = busy || loadingChat || remoteBusy || demoLoading || switching;
  // The composer stays usable while a reply streams; only sending (and workspace switches) wait for it.
  const composeLocked = loadingChat || demoLoading || switching;
  const uploadLocked = composeLocked;
  const replyRunning = busy || remoteBusy || researchActive;
  const acting = Boolean(actor && user && actor.id !== user.id);
  const modelAvailable = models.some(m => m.id === selectedModel);
  // Why a tap on Voice chat can't start it now (it says so rather than doing nothing).
  const voiceBlock = voiceBlocked({ loading: composeLocked, replyRunning, modelsLoading: modelLoading, models: models.length, modelAvailable });
  // Dictate uses this PC's speech engine where it's set up (never while acting as another user); otherwise the browser's service.
  const dictationEngine = voiceInfo?.available && !acting ? "local" : dictationAvailable ? "browser" : null;
  const newImageCount = pending.reduce((count, file) => count + (file.mimeType?.startsWith("image/") || (!file.uploadComplete && isImageFile(file)) ? 1 : file.frameCount || 0), 0)
    + composerTransfers.filter(item => item.image && !item.error).length;
  const imageLimit = models.find(model => model.id === selectedModel)?.maxImages || 0;
  const extraImageRequests = imageLimit ? Math.ceil(Math.max(0, newImageCount - imageLimit) / imageLimit) : 0;
  const codeChat = detail?.chat.mode === "code";
  const codeReady = Boolean(codeStatus?.available) && !acting;
  const codeBlocked = codeChat && !codeReady;
  const currentModel = models.find(model => model.id === selectedModel);
  const thinkingLevel = nearestLevel(currentModel?.levels, thinking);
  // Deep research needs web search for this account (never while acting) and works in ordinary chats.
  const researchAvailable = Boolean(webInfo?.enabled) && !codeChat && !acting;
  const researchMode = research && researchAvailable;
  // The browser is for every account (never while acting) in ordinary chats.
  const browserAvailable = Boolean(browserInfo) && !codeChat && !acting;
  const browserOn = browserMode && browserAvailable && Boolean(browserInfo?.available);
  // Voice chat is for ordinary chats, never while acting as another user.
  const voiceAvailable = Boolean(voiceInfo?.available) && !codeChat && !acting;
  useEffect(() => { if (!voiceAvailable) setVoiceAudio(null); }, [voiceAvailable]);
  // Voice chat closed (its microphone and speech have stopped): the audio session goes back to the default, if voice chat set it.
  useEffect(() => () => { if (voiceAudio && audioSessionInfo().type === "play-and-record") setAudioSessionType("auto"); }, [voiceAudio]);
  useEffect(() => {
    if (dictating?.phase !== "recording") return;
    const since = Date.now();
    const timer = setInterval(() => setDictationSeconds(Math.floor((Date.now() - since) / 1000)), 500);
    return () => clearInterval(timer);
  }, [dictating?.phase]);
  useEffect(() => () => { void voiceAudio?.close().catch(() => undefined); }, [voiceAudio]);
  function api<T>(url: string, init?: RequestInit) {
    const subject = userRef.current?.id;
    return requestJson<T>(url, { ...init, headers: { ...(subject ? { "x-model-chat-subject": subject } : {}), ...init?.headers } });
  }
  function applyAccount(account: AccountView, chatId?: string | null) {
    workspaceEpoch.current++;
    selection.current++;
    generation.current?.abort(); uploadController.current?.abort(); uploadController.current = null; stopDictation(); stopSpeaking();
    userRef.current = account.user; detailRef.current = null; draftRef.current = ""; modelRef.current = ""; thinkingRef.current = null;
    draftSaved.current = null;
    setUser(account.user); setActor(account.actor); setDetail(null); setChats([]); setDraft(""); setSelectedModel(""); setThinking(null);
    setAdmin(false); setMenu(false); setSidebar(false); setSettings(false); setDraftState("saved");
    setFilePreview(null);
    setCodeStatus(null); setProjectPicker(false); setCodePanel(null); setWebInfo(null); setBrowserInfo(null); setBrowserMode(false); setBrowserPanel(false);
    setVoiceInfo(null); setVoiceAudio(null);
    changeTransfers(() => []); setStreamStage("Waiting for the model"); setWaitingFiles(false);
    if (chatId !== undefined) window.history.replaceState(null, "", chatId ? `?chat=${chatId}` : "/");
  }

  useEffect(() => {
    let alive = true;
    api<{ registrationAllowed: boolean; tunnelMode: boolean; installAddress?: string | null }>("/api/access")
      .then(result => { if (alive) setAccess(result); })
      .catch(error => { if (alive) setNotice(message(error)); });
    requestJson<AccountView>("/api/account").then(result => { if (alive) applyAccount(result); })
      .catch(error => { if (alive && !(error instanceof RequestError && error.status === 401)) setNotice(message(error)); })
      .finally(() => { if (alive) setBooting(false); });
    setDictationAvailable(Boolean(dictationConstructor(window as VoiceWindow)));
    setSpeechAvailable("speechSynthesis" in window);
    setRail(window.localStorage.getItem("modelchat:sidebar") === "rail");
    return () => { alive = false; recognition.current?.abort(); generation.current?.abort(); uploadController.current?.abort(); speechEpoch.current++; window.speechSynthesis?.cancel(); finishLocalSpeech(); };
  }, []);

  useEffect(() => {
    if (!user || (actor?.appRole !== "superuser" && !acting)) return;
    let alive = true;
    const timer = setInterval(() => {
      requestJson<AccountView>("/api/account").then(account => {
        if (!alive) return;
        if (account.user.id !== userRef.current?.id) {
          applyAccount(account, null);
          setNotice("Your access or acting workspace changed. Returned to the authorized workspace.");
        } else if (account.actor.appRole !== actor?.appRole) {
          setActor(account.actor); setUser(account.user); setAdmin(false);
          setNotice("Your account permissions changed.");
        }
      }).catch(error => { if (alive) report(error); });
    }, 3000);
    return () => { alive = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, actor?.appRole, acting]);

  useEffect(() => {
    if (!user || composeLocked) return;
    const timer = setTimeout(() => { void flushDraft().catch(report); }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, selectedModel, thinking, user?.id, detail?.chat.id, composeLocked]);

  useEffect(() => {
    const saveOnLeave = () => {
      const owner = userRef.current;
      const current = detailRef.current;
      if (!owner || !current) return;
      void fetch("/api/drafts", {
        method: "POST", keepalive: true,
        headers: { "Content-Type": "application/json", "x-model-chat-subject": owner.id },
        body: JSON.stringify({ chatId: current.chat.id, draft: draftRef.current, model: modelRef.current, ...(isThinkingLevel(thinkingRef.current) ? { thinking: thinkingRef.current } : {}) }),
      }).catch(error => console.error("Draft save on page exit failed:", error.name));
    };
    window.addEventListener("pagehide", saveOnLeave);
    return () => window.removeEventListener("pagehide", saveOnLeave);
  }, []);

  useEffect(() => {
    if (!user) return;
    let alive = true;
    setModelLoading(true);
    api<{ chats: Chat[] }>("/api/chats").then(result => {
      if (!alive) return;
      setChats(result.chats);
      const requested = new URLSearchParams(window.location.search).get("chat");
      const selected = result.chats.find(c => c.id === requested);
      if (selected) void openChat(selected);
    }).catch(error => { if (alive) setNotice(message(error)); });
    api<{ models: Model[] }>("/api/models").then(result => {
      if (!alive) return;
      setModels(result.models);
      setSelectedModel(value => value || result.models[0]?.id || "");
      setConnectionError("");
    }).catch(error => { if (alive) setConnectionError(message(error)); })
      .finally(() => { if (alive) setModelLoading(false); });
    api<{ ready: boolean; model: string | null; message: string }>("/api/media-status")
      .then(result => { if (alive) setMediaInfo(result); })
      .catch(error => { if (alive) setMediaInfo({ ready: false, model: null, message: message(error) }); });
    api<NonNullable<typeof sandboxInfo>>("/api/sandbox-status")
      .then(result => { if (alive) setSandboxInfo(result); })
      .catch(error => { if (alive) setSandboxInfo({ ready: false, message: message(error), libraries: [], limits: null }); });
    api<NonNullable<typeof webInfo>>("/api/web-status")
      .then(result => { if (alive) setWebInfo(result); })
      .catch(() => { if (alive) setWebInfo(null); });
    api<{ available: boolean; reason: string | null }>("/api/browser")
      .then(result => { if (alive) setBrowserInfo({ available: result.available, reason: result.reason }); })
      .catch(() => { if (alive) setBrowserInfo(null); });
    api<VoiceStatus>("/api/voice")
      .then(result => { if (alive) setVoiceInfo(result); })
      .catch(() => { if (alive) setVoiceInfo(null); });
    api<CodingStatus>("/api/code/status")
      .then(result => { if (alive) setCodeStatus(result); })
      .catch(() => { if (alive) setCodeStatus(null); });
    return () => { alive = false; };
    // Account changes reset and reload this account's data only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    if (!detail?.messages.length) { if (scroller.current) scroller.current.scrollTop = 0; return; }
    if (follow.current) bottom.current?.scrollIntoView({ behavior: busy ? "instant" : "smooth" });
  }, [detail?.messages, detail?.codeEvents, busy, interim]);
  // An open edit, expanded long messages and the scroll state belong to the chat they were made in.
  useEffect(() => { setEditing(null); setExpanded(new Set()); setAtBottom(true); }, [detail?.chat.id, user?.id]);

  useEffect(() => {
    if (!researchActive || busy || !detail) return;
    const id = detail.chat.id;
    const timer = setInterval(() => {
      api<ChatDetail>(`/api/chats/${id}`).then(result => {
        if (detailRef.current?.chat.id === id && userRef.current) setDetail(result);
      }).catch(error => setNotice(message(error)));
    }, 1500);
    return () => clearInterval(timer);
  }, [researchActive, busy, detail?.chat.id]);

  // A file this page is still uploading that the chat shows as sent with a message (its start event was missed, or another device sent
  // it) belongs to that message from now on, not to the next one.
  useEffect(() => {
    const bound = new Map((detail?.attachments ?? []).filter(file => file.messageId).map(file => [file.id, file.messageId!]));
    if (transfersNow.current.some(item => !item.sent && item.fileId && bound.has(item.fileId))) {
      changeTransfers(previous => previous.map(item => !item.sent && item.fileId && bound.has(item.fileId) ? { ...item, sent: bound.get(item.fileId) } : item));
    }
  }, [detail?.attachments]);

  // A reply still running on the host (sent before the page went to the background, lost its connection, or from another device):
  // follow it live; when the connection drops again, reload the saved text and follow it again until it ends.
  useEffect(() => {
    if (!remoteBusy || busy || !detail) return;
    const id = detail.chat.id;
    const owner = userRef.current?.id;
    const epoch = workspaceEpoch.current;
    if (!owner) return;
    const controller = new AbortController();
    let alive = true;
    void (async () => {
      while (alive) {
        try {
          const response = await fetch(`/api/chats/${id}/live`, { method: "POST", signal: controller.signal, headers: { "x-model-chat-subject": owner } });
          if (response.ok && response.status !== 204 && response.body) {
            setRejoined(true);
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const lines = new LineSplitter();
            try {
              for (;;) {
                const chunk = await reader.read();
                for (const line of lines.push(decoder.decode(chunk.value, { stream: !chunk.done }))) applyLive(JSON.parse(line) as StreamEvent, id, owner, epoch);
                if (chunk.done) break;
              }
              for (const line of lines.flush()) applyLive(JSON.parse(line) as StreamEvent, id, owner, epoch);
            } finally { reader.releaseLock(); }
          }
        } catch { /* Dropped again: the saved text is reloaded below. */ }
        finally { setRejoined(false); setWaitingFiles(false); }
        if (!alive) return;
        try { await refreshChat(id); } catch { /* Shown on the next attempt. */ }
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [remoteBusy, busy, detail?.chat.id, followAgain]);
  // Coming back (the page was in the background, restored from the back-forward cache, or back online): show where the reply is now.
  useEffect(() => {
    let hiddenAt = 0;
    const back = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      // A reply being sent while the page was away: its connection may be dead without saying so, so the chat follows it instead.
      if (generation.current && hiddenAt && Date.now() - hiddenAt > 1500) { handoff.current = true; generation.current.abort(); }
      hiddenAt = 0;
      // A request that failed while the page was away or offline ("Load failed") is out of date now.
      setNotice(current => /^(Load failed|Failed to fetch|NetworkError|The network connection was lost)/i.test(current) ? "" : current);
      setFollowAgain(value => value + 1);
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    window.addEventListener("online", back);
    return () => { document.removeEventListener("visibilitychange", back); window.removeEventListener("pageshow", back); window.removeEventListener("online", back); };
  }, []);

  useEffect(() => {
    if (!processing || !detail) return;
    const id = detail.chat.id;
    const epoch = workspaceEpoch.current;
    let alive = true;
    const timer = setInterval(() => {
      api<{ attachments: Attachment[] }>(`/api/chats/${id}/files`).then(result => {
        if (!alive || epoch !== workspaceEpoch.current) return;
        setDetail(previous => previous?.chat.id === id ? { ...previous, attachments: result.attachments.map(file => {
          const prior = previous.attachments.find(item => item.id === file.id);
          return busyRef.current && prior?.messageId ? { ...file, messageId: prior.messageId } : file;
        }) } : previous);
      }).catch(error => { if (alive && epoch === workspaceEpoch.current) report(error); });
    }, 1500);
    return () => { alive = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processing, detail?.chat.id, user?.id]);

  function report(error: unknown) {
    setNotice(message(error));
    if (error instanceof RequestError && error.status === 401) clearAccount();
    else if (error instanceof RequestError && error.code === "workspace-changed") {
      generation.current?.abort();
      uploadController.current?.abort();
      void requestJson<AccountView>("/api/account").then(account => applyAccount(account, null)).catch(cause => {
        setNotice(message(cause)); if (cause instanceof RequestError && cause.status === 401) clearAccount();
      });
    }
  }
  function stopSpeaking() {
    speechEpoch.current++;
    window.speechSynthesis?.cancel();
    finishLocalSpeech();
    setSpeaking(null);
  }
  function stopDictation() {
    const current = recognition.current;
    recognition.current = null;
    current?.abort();
    setListening(false); setInterim("");
    const local = localDictation.current;
    localDictation.current = null;
    local?.cancel();
    setDictating(null);
  }
  function clearAccount() {
    generation.current?.abort();
    uploadController.current?.abort(); uploadController.current = null;
    stopDictation();
    stopSpeaking();
    userRef.current = null;
    workspaceEpoch.current++; detailRef.current = null; draftRef.current = ""; draftSaved.current = null;
    selection.current++;
    setUser(null); setChats([]); setDetail(null); setModels([]); setSelectedModel(""); setThinking(null);
    setDraft(""); setBusy(false); changeTransfers(() => []); setWaitingFiles(false); setSettings(false); setSidebar(false);
    setMenu(false); setHow(false); setDemoLoading(false);
    setActor(null); setAdmin(false); setSwitching(false);
    setCodeStatus(null); setProjectPicker(false); setCodePanel(null); setWebInfo(null); setBrowserInfo(null); setBrowserMode(false); setBrowserPanel(false);
    setVoiceInfo(null); setVoiceAudio(null);
    setFilePreview(null); setStreamStage("Waiting for the model");
    setSpeaking(null); setInterim(""); setVoiceConsent(false); setConnectionError("");
    window.history.replaceState(null, "", "/");
  }
  async function openChat(chat: Chat) {
    const request = ++selection.current;
    setLoadingChat(true); setNotice(""); setSidebar(false); follow.current = true;
    if (detailRef.current?.chat.id !== chat.id) setCodePanel(null);
    stopSpeaking();
    stopDictation();
    try {
      await flushDraft(true);
      const result = await api<ChatDetail>(`/api/chats/${chat.id}`);
      if (request !== selection.current) return;
      detailRef.current = result; draftRef.current = result.chat.draft || "";
      draftSaved.current = { userId: userRef.current!.id, chatId: result.chat.id, draft: result.chat.draft || "", model: result.chat.model || modelRef.current, thinking: result.chat.thinking ?? thinkingRef.current };
      setDetail(result);
      setDraft(result.chat.draft || "");
      setDraftState("saved");
      if (result.chat.model) setSelectedModel(result.chat.model);
      if (result.chat.thinking) { thinkingRef.current = result.chat.thinking; setThinking(result.chat.thinking); }
      window.history.replaceState(null, "", `?chat=${chat.id}`);
    } catch (error) { if (request === selection.current) report(error); }
    finally { if (request === selection.current) setLoadingChat(false); }
  }
  function pendingChatCreation() {
    const creating = chatCreation.current;
    return creating && creating.owner === userRef.current?.id && creating.epoch === workspaceEpoch.current ? creating.promise : null;
  }
  // Single-flight: Send, uploads and draft autosave during the first round trip of a new chat share one chat.
  async function ensureChat(): Promise<Chat> {
    if (!detailRef.current && draftWrite.current) { try { await draftWrite.current; } catch { /* Reported by the draft save. */ } }
    if (detailRef.current) return detailRef.current.chat;
    const existing = pendingChatCreation();
    if (existing) return existing;
    const owner = userRef.current?.id;
    const epoch = workspaceEpoch.current;
    const promise = (async () => {
      const { chat } = await api<{ chat: Chat }>("/api/chats", { method: "POST" });
      if (owner !== userRef.current?.id || epoch !== workspaceEpoch.current) throw new RequestError("The active workspace changed.", 409, "workspace-changed");
      if (detailRef.current) return detailRef.current.chat;
      const next = { chat, messages: [], attachments: [] };
      detailRef.current = next;
      setDetail(next); setChats(previous => [chat, ...previous]);
      window.history.replaceState(null, "", `?chat=${chat.id}`);
      return chat;
    })();
    chatCreation.current = { owner, epoch, promise };
    try { return await promise; } finally { if (chatCreation.current?.promise === promise) chatCreation.current = null; }
  }
  async function flushDraft(_force = false): Promise<void> {
    if (!userRef.current) return;
    if (draftWrite.current) { await draftWrite.current; return flushDraft(_force); }
    const creating = detailRef.current ? null : pendingChatCreation();
    if (creating) { try { await creating; } catch { /* Reported by the chat creator. */ } return flushDraft(_force); }
    const owner = userRef.current.id;
    const epoch = workspaceEpoch.current;
    const chatId = detailRef.current?.chat.id;
    const text = draftRef.current;
    const model = modelRef.current;
    const level = thinkingRef.current;
    const saved = draftSaved.current;
    if ((!chatId && !text) || (saved?.userId === owner && saved.chatId === chatId && saved.draft === text && saved.model === model && (saved.thinking ?? null) === level)) { setDraftState("saved"); return; }
    setDraftState("saving");
    const operation = (async () => {
      try {
        const result = await requestJson<{ chat: Chat | null }>("/api/drafts", {
          method: "POST", headers: { "x-model-chat-subject": owner },
          body: JSON.stringify({ chatId, draft: text, model, ...(isThinkingLevel(level) ? { thinking: level } : {}) }),
        });
        if (epoch !== workspaceEpoch.current || owner !== userRef.current?.id) return;
        if (result.chat) {
          const chat = result.chat;
          if (!detailRef.current) {
            detailRef.current = { chat, messages: [], attachments: [] };
            setDetail(detailRef.current);
            window.history.replaceState(null, "", `?chat=${chat.id}`);
          } else if (detailRef.current.chat.id === chat.id) {
            detailRef.current = { ...detailRef.current, chat };
            // Functional update so a draft save never overwrites streamed reply text queued in the same render.
            setDetail(previous => previous && previous.chat.id === chat.id ? { ...previous, chat } : previous);
          }
          setChats(previous => previous.some(item => item.id === chat.id) ? previous.map(item => item.id === chat.id ? chat : item) : [chat, ...previous]);
          draftSaved.current = { userId: owner, chatId: chat.id, draft: text, model, thinking: level };
        }
        setDraftState("saved");
      } catch (error) { setDraftState("error"); throw error; }
    })();
    draftWrite.current = operation;
    try { await operation; } finally { if (draftWrite.current === operation) draftWrite.current = null; }
  }
  async function newChat(skipSave = false) {
    stopDictation();
    if (!skipSave) {
      setSwitching(true);
      try { await flushDraft(true); } catch (error) { report(error); setSwitching(false); return; }
    }
    selection.current++; setDetail(null); detailRef.current = null; setDraft(""); setNotice(""); setSidebar(false); setCodePanel(null);
    draftRef.current = ""; draftSaved.current = null;
    stopSpeaking(); stopDictation();
    window.history.replaceState(null, "", "/");
    composer.current?.focus();
    setSwitching(false);
  }
  async function actAs(userId: string, chatId?: string) {
    if (locked || actor?.appRole !== "superuser" || acting) return;
    setSwitching(true);
    stopDictation();
    try {
      await flushDraft(true);
      const result = await api<AccountView & { chatId: string | null }>("/api/admin/acting", {
        method: "POST", body: JSON.stringify({ userId, chatId, previous: { chatId: detailRef.current?.chat.id, draft: draftRef.current, model: modelRef.current } }),
      });
      applyAccount(result, result.chatId);
      setNotice("Acting as this user. Access and changes are recorded in the audit log.");
    } catch (error) { report(error); }
    finally { setSwitching(false); }
  }
  async function returnToSelf() {
    if (locked) return;
    setSwitching(true);
    stopDictation();
    try {
      await flushDraft(true);
      const result = await api<AccountView & { chatId: string | null }>("/api/admin/stop", {
        method: "POST", body: JSON.stringify({ previous: { chatId: detailRef.current?.chat.id, draft: draftRef.current, model: modelRef.current } }),
      });
      applyAccount(result, result.chatId);
    } catch (error) { report(error); }
    finally { setSwitching(false); }
  }
  async function launchDemo(demoId: DemoId) {
    if (!userRef.current || locked || demoLaunch.current) return;
    demoLaunch.current = true;
    setDemoLoading(true); setNotice("");
    stopSpeaking(); stopDictation();
    const accountId = userRef.current.id;
    const request = ++selection.current;
    const prior = detailRef.current;
    try {
      await flushDraft(true);
      const result = await api<{ detail: ChatDetail; chats: Chat[] }>("/api/demos", {
        method: "POST",
        body: JSON.stringify({
          demoId,
          ...(prior || draftRef.current ? { previous: { chatId: prior?.chat.id, draft: draftRef.current } } : {}),
        }),
      });
      if (accountId !== userRef.current?.id || request !== selection.current) return;
      detailRef.current = result.detail;
      draftRef.current = result.detail.chat.draft || "";
      draftSaved.current = { userId: accountId, chatId: result.detail.chat.id, draft: draftRef.current, model: modelRef.current };
      setDetail(result.detail); setChats(result.chats); setDraft(result.detail.chat.draft || "");
      setHow(false); setSidebar(false); follow.current = true;
      window.history.replaceState(null, "", `?chat=${result.detail.chat.id}`);
      setNotice("Example loaded in a new chat. Review the draft and press Send for a real model response.");
    } catch (error) { setHow(false); report(error); }
    finally {
      demoLaunch.current = false; setDemoLoading(false);
      composer.current?.focus();
    }
  }
  async function refreshModels() {
    setModelLoading(true); setConnectionError("");
    try {
      const result = await api<{ models: Model[] }>("/api/models?refresh=1");
      setModels(result.models); setSelectedModel(value => value || result.models[0]?.id || "");
    } catch (error) { setConnectionError(message(error)); }
    finally { setModelLoading(false); }
  }
  async function refreshChat(id: string) {
    const [updated, listed] = await Promise.all([api<ChatDetail>(`/api/chats/${id}`), api<{ chats: Chat[] }>("/api/chats")]);
    if (userRef.current && detailRef.current?.chat.id === id) { setDetail(updated); setChats(listed.chats); }
  }
  /** A reply's live event (one being sent, or one rejoined after the page came back) applied to the chat on screen. */
  function applyLive(item: StreamEvent, chatId: string, ownerId: string, epoch: number) {
    if (userRef.current?.id !== ownerId || workspaceEpoch.current !== epoch) return;
    if (item.type === "resume") {
      setStreamStage(item.stage); setWaitingFiles(Boolean(item.waiting));
      setDetail(previous => {
        if (!previous || previous.chat.id !== chatId) return previous;
        const has = previous.messages.some(m => m.id === item.assistant.id);
        const messages = has ? previous.messages.map(m => m.id === item.assistant.id ? { ...m, ...item.assistant } : m)
          : [...previous.messages.filter(m => m.id !== item.user.id), item.user, item.assistant];
        return { ...previous, messages };
      });
    } else if (item.type === "progress") {
      setStreamStage(item.stage); setWaitingFiles(Boolean(item.waiting));
    } else if (item.type === "files") {
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map((m, index) => index === previous.messages.length - 1 ? { ...m, filesNote: item.note } : m) }) : previous);
    } else if (item.type === "context") {
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map((m, index) => index === previous.messages.length - 1 ? { ...m, contextNote: item.note } : m) }) : previous);
    } else if (item.type === "attachments") {
      void api<{ attachments: Attachment[] }>(`/api/chats/${chatId}/files`).then(result => {
        if (userRef.current?.id !== ownerId || workspaceEpoch.current !== epoch) return;
        setDetail(previous => previous && previous.chat.id === chatId ? { ...previous, attachments: result.attachments } : previous);
      }).catch(report);
    } else if (item.type === "delta" || item.type === "replace") {
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map((m, index) => index === previous.messages.length - 1 ?
        { ...m, content: item.type === "delta" ? m.content + item.text : item.text } : m) }) : previous);
    } else if (item.type === "reasoning") {
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map((m, index) => index === previous.messages.length - 1 ?
        { ...m, reasoning: item.replace ? item.text : (m.reasoning || "") + item.text } : m) }) : previous);
    } else if (item.type === "code") {
      setDetail(previous => previous && previous.chat.id === chatId ? { ...previous, codeLive: true, codeEvents: mergeCodeEvent(previous.codeEvents || [], item.event) } : previous);
    } else if (item.type === "web") {
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map((m, index) => index === previous.messages.length - 1 ?
        { ...m, sources: item.sources.length ? item.sources : m.sources } : m) }) : previous);
    } else if (item.type === "done") {
      setWaitingFiles(false);
      setDetail(previous => previous && previous.chat.id === chatId ? ({ ...previous, messages: previous.messages.map(m => m.id === item.message.id ? item.message : m) }) : previous);
    }
  }
  /** Sends the composer's message, or with `edit` a new version of one of your earlier messages. */
  async function send(event?: FormEvent, textOnly = false, edit?: { id: string; content: string; keep: string[]; research: boolean }) {
    event?.preventDefault();
    if (sendLocked || researchActive || !modelAvailable || !(edit ? edit.content.trim() : draft.trim())) return;
    prewarmed.current = null;
    if (codeBlocked) { setNotice(codeStatus?.reason || "Coding mode isn't available here."); return; }
    // Deep research reads its files when its plan is drafted, so they must be in first; an ordinary reply waits for them on the host.
    if (!edit && !textOnly && researchMode && (pending.length !== readyPending.length || composerTransfers.length)) {
      setNotice("Deep research needs its files uploaded and processed first. Nothing was sent. Wait for them, or choose Send text only.");
      return;
    }
    if (edit ? edit.research : researchMode) return planResearch(textOnly, edit);
    stopDictation();
    const content = edit ? edit.content.trim() : draft.trim();
    const ownerId = userRef.current?.id;
    const epoch = workspaceEpoch.current;
    // Clear the composer now so anything typed while this reply streams becomes the next draft, not this turn. An edit leaves the draft alone.
    if (edit) setEditing(null);
    else { draftRef.current = ""; setDraft(""); setDraftState("saving"); }
    setBusy(true); setNotice(""); setStreamStage(detailRef.current?.chat.mode === "code" ? "Working in the project" : "Preparing attachments"); follow.current = true;
    const controller = new AbortController();
    generation.current = controller;
    let chatId: string | undefined;
    let accepted = false;
    let done = false;
    let selectedFiles = edit || textOnly ? [] : pending;
    // Files still on their way from this page go too; the reply waits for them (and for ones still processing) on the host.
    let inFlight: Transfer[] = [];
    // The messages before this one: if the connection drops before the reply's start arrives, a new message means it was received.
    const known = new Set(detailRef.current?.messages.map(m => m.id) ?? []);
    handoff.current = false;
    let handedOver = false;
    try {
      if (!edit) await flushDraft(true);
      if (!edit && !textOnly) {
        // Every attached file gets its place in the chat (one request per selection) before the message refers to it.
        await Promise.allSettled([...uploadStarts.current]);
        // Files this page is still uploading may have gone with a message sent from another device: the chat's list says which are free.
        const open = detailRef.current?.chat.id;
        if (open && transfersNow.current.some(item => !item.sent && item.fileId && item.chatId === open)) {
          const latest = await api<{ attachments: Attachment[] }>(`/api/chats/${open}/files`);
          const refresh = (previous: ChatDetail | null) => previous?.chat.id === open ? { ...previous, attachments: latest.attachments } : previous;
          detailRef.current = refresh(detailRef.current);
          setDetail(refresh);
        }
        selectedFiles = (detailRef.current?.attachments.filter(f => !f.messageId) ?? selectedFiles).filter(f => !removedFiles.current.has(f.id));
      }
      const chat = await ensureChat();
      chatId = chat.id;
      // Not ones another message already took (sent from another device, or a send whose start this page missed).
      const bound = new Set(detailRef.current?.attachments.filter(file => file.messageId).map(file => file.id));
      if (!edit && !textOnly) inFlight = transfersNow.current.filter(item => !item.sent && item.fileId && item.chatId === chat.id && !bound.has(item.fileId) && !removedFiles.current.has(item.fileId)
        && !transferControllers.current.get(item.id)?.signal.aborted && !selectedFiles.some(file => file.id === item.fileId));
      const response = await fetch(`/api/chats/${chat.id}/messages`, {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", "x-model-chat-subject": ownerId! },
        body: JSON.stringify({ content, model: selectedModel, ...(thinkingLevel ? { thinking: thinkingLevel } : {}), ...(browserOn ? { browser: true } : {}), fileIds: [...selectedFiles.map(f => f.id), ...inFlight.map(item => item.fileId!)], ...(edit ? { editOf: edit.id, keepFileIds: edit.keep } : {}) }),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new RequestError(data.error || "The message could not be sent.", response.status, data.code);
      }
      if (!response.body) throw new Error("This browser could not open the reply stream.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const apply = (line: string) => {
        const item = JSON.parse(line) as StreamEvent;
        if (userRef.current?.id !== ownerId || workspaceEpoch.current !== epoch) return;
        if (item.type === "error") throw new Error(item.error);
        if (item.type === "done") done = true;
        if (item.type === "start") {
          accepted = true;
          setWaitingFiles(false);
          if (inFlight.length) changeTransfers(previous => previous.map(transfer => inFlight.some(sent => sent.id === transfer.id) ? { ...transfer, sent: item.user.id } : transfer));
          setDetail(previous => {
            if (!previous || previous.chat.id !== chatId) return previous;
            // An edit replaces the edited message and everything after it on screen; the old branch stays saved.
            const cut = edit ? previous.messages.findIndex(m => m.id === edit.id) : -1;
            const kept = cut >= 0 ? previous.messages.slice(0, cut) : previous.messages;
            const versions = edit && cut >= 0 ? [...(previous.messages[cut].siblings ?? [edit.id]), item.user.id] : undefined;
            return { ...previous,
              messages: [...kept, versions ? { ...item.user, siblings: versions } : item.user, item.assistant],
              attachments: previous.attachments.map(f => selectedFiles.some(p => p.id === f.id) || inFlight.some(p => p.fileId === f.id) ? { ...f, messageId: item.user.id }
                : edit?.keep.includes(f.id) ? { ...f, linkedMessageIds: [...(f.linkedMessageIds ?? []), item.user.id] } : f),
            };
          });
        } else applyLive(item, chatId!, ownerId!, epoch);
      };
      try {
        for (;;) {
          const result = await reader.read();
          buffer += decoder.decode(result.value, { stream: !result.done });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";
          for (const line of lines) if (line.trim()) apply(line);
          if (result.done) break;
        }
        if (buffer.trim()) apply(buffer);
        if (!done) throw new Disconnected();
      } finally { reader.releaseLock(); }
    } catch (error) {
      if (userRef.current?.id === ownerId && workspaceEpoch.current === epoch) {
        // The connection dropped (the page went to the background, or the network): the reply goes on in the chat on the host.
        const dropped = error instanceof Disconnected || error instanceof TypeError || (error instanceof DOMException && error.name === "AbortError" && handoff.current);
        if (dropped && chatId && !accepted) {
          const saved = await api<ChatDetail>(`/api/chats/${chatId}`).catch(() => null);
          if (saved?.messages.some(m => m.role === "user" && !known.has(m.id) && m.content === content)) accepted = true;
        }
        handedOver = dropped && accepted;
        if (!handedOver) report(error);
        if (!accepted && edit) setEditing({ id: edit.id, text: edit.content, keep: edit.keep });
        else if (!accepted) {
          // Restore the unsent message without discarding anything typed since Send.
          const restored = draftRef.current.trim() ? `${content}\n\n${draftRef.current}` : content;
          draftRef.current = restored; setDraft(restored); setDraftState("saving");
        }
      }
    } finally {
      if (chatId && userRef.current?.id === ownerId && workspaceEpoch.current === epoch) {
        // Still offline after a handover: the chat keeps trying to follow the reply, so this failure isn't news.
        try { await refreshChat(chatId); } catch (error) { if (!handedOver) report(error); }
      }
      if (generation.current === controller) { setBusy(false); generation.current = null; setWaitingFiles(false); }
      if (!edit) composer.current?.focus();
    }
  }
  async function stop() {
    if (!detail) return;
    try { await api(`/api/chats/${detail.chat.id}/stop`, { method: "POST" }); if (researchActive) await refreshChat(detail.chat.id); }
    catch (error) { report(error); }
  }
  /** "Start without them": the waiting reply goes ahead with the files that have arrived; the rest stop uploading and are named. */
  async function leaveOutWaiting(messageId: string) {
    if (!detail) return;
    try {
      await api(`/api/chats/${detail.chat.id}/messages/${messageId}/leave-out`, { method: "POST" });
      for (const item of transfersNow.current) if (item.sent === messageId) transferControllers.current.get(item.id)?.abort();
    } catch (error) { report(error); }
  }
  /** Sends a failed or stopped reply's message again (as a new version), with the files that went with it. */
  function retryReply(reply: Message) {
    const original = detailRef.current?.messages.find(m => m.id === reply.parentId && m.role === "user");
    if (!original) return;
    const keep = new Set(messageFiles(original.id).map(file => file.id));
    for (const item of transfersNow.current) if (item.sent === original.id && item.fileId) keep.add(item.fileId);
    void send(undefined, false, { id: original.id, content: original.content, keep: [...keep], research: false });
  }
  // Deep research: the server drafts a plan in the background; the chat's polling shows it, and Start runs the research there.
  async function planResearch(textOnly: boolean, edit?: { id: string; content: string; keep: string[] }) {
    stopDictation();
    const content = edit ? edit.content.trim() : draft.trim();
    const ownerId = userRef.current?.id;
    const epoch = workspaceEpoch.current;
    const selectedFiles = edit || textOnly ? [] : pending;
    if (edit) setEditing(null);
    else { draftRef.current = ""; setDraft(""); setDraftState("saving"); }
    setBusy(true); setNotice(""); follow.current = true;
    let chatId: string | undefined;
    let accepted = false;
    try {
      if (!edit) await flushDraft(true);
      const chat = await ensureChat();
      chatId = chat.id;
      await api(`/api/chats/${chat.id}/research`, { method: "POST", body: JSON.stringify({ content, model: selectedModel, ...(thinkingLevel ? { thinking: thinkingLevel } : {}), fileIds: selectedFiles.map(file => file.id), ...(edit ? { editOf: edit.id, keepFileIds: edit.keep } : {}) }) });
      accepted = true;
      setResearch(false);
    } catch (error) {
      if (userRef.current?.id === ownerId && workspaceEpoch.current === epoch) {
        report(error);
        if (!accepted && edit) setEditing({ id: edit.id, text: edit.content, keep: edit.keep });
        else if (!accepted) {
          const restored = draftRef.current.trim() ? `${content}\n\n${draftRef.current}` : content;
          draftRef.current = restored; setDraft(restored); setDraftState("saving");
        }
      }
    } finally {
      if (chatId && userRef.current?.id === ownerId && workspaceEpoch.current === epoch) {
        try { await refreshChat(chatId); } catch (error) { report(error); }
      }
      setBusy(false);
      composer.current?.focus();
    }
  }
  async function startResearchRun(researchId: string, plan?: string[]) {
    if (!detail) return;
    const chatId = detail.chat.id;
    setResearchDeciding(researchId);
    try {
      await api(`/api/chats/${chatId}/research/${researchId}/start`, { method: "POST", body: JSON.stringify(plan ? { plan } : {}) });
      await refreshChat(chatId);
    } catch (error) { report(error); }
    finally { setResearchDeciding(null); }
  }
  /** Shows another version of an edited message; the conversation below it (and the model's context) follows that version. */
  async function showVersion(messageId: string) {
    if (!detail || locked || researchActive || branching) return;
    const chatId = detail.chat.id;
    const epoch = workspaceEpoch.current;
    setBranching(true); setEditing(null);
    try {
      const result = await api<ChatDetail>(`/api/chats/${chatId}/branch`, { method: "POST", body: JSON.stringify({ messageId }) });
      if (detailRef.current?.chat.id === chatId && workspaceEpoch.current === epoch) {
        follow.current = false;
        setDetail(result);
        requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)?.scrollIntoView({ block: "nearest" }));
      }
    } catch (error) { report(error); }
    finally { setBranching(false); }
  }
  function startEdit(item: Message) {
    if (!detail) return;
    setEditing({ id: item.id, text: item.content, keep: messageFiles(item.id).map(file => file.id) });
  }
  function toggleFileList(key: string) {
    setOpenFileLists(previous => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  }
  function messageFiles(id: string) {
    return (detailRef.current?.attachments || []).filter(file => file.messageId === id || file.linkedMessageIds?.includes(id));
  }
  function jumpTo(id: string) {
    const node = scroller.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!node) return;
    follow.current = false;
    node.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    setFlashId(id);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashId(null), 1600);
  }
  function jumpToLatest() {
    follow.current = true;
    bottom.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
  async function chooseCode() {
    if (composeLocked || !codeReady) return;
    try { await flushDraft(true); } catch (error) { report(error); return; }
    setProjectPicker(true);
  }
  function openCodeChat(chat: Chat) {
    stopDictation(); stopSpeaking();
    // A request typed into an unsaved new chat moves with the switch; drafts of saved chats stay with them.
    const carried = detailRef.current ? "" : draftRef.current;
    selection.current++;
    const next: ChatDetail = { chat, messages: [], attachments: [], codeEvents: [], codeLive: false };
    detailRef.current = next; draftRef.current = carried;
    draftSaved.current = { userId: userRef.current!.id, chatId: chat.id, draft: "", model: modelRef.current };
    setDetail(next); setDraft(carried); setDraftState(carried ? "saving" : "saved");
    setChats(previous => [chat, ...previous.filter(item => item.id !== chat.id)]);
    setProjectPicker(false); setCodePanel(null); setSidebar(false); setNotice("");
    window.history.replaceState(null, "", `?chat=${chat.id}`);
    composer.current?.focus();
  }
  async function decide(id: string, decision: Decision) {
    setDeciding(previous => new Set(previous).add(id));
    try { await api(`/api/code/approvals/${id}`, { method: "POST", body: JSON.stringify({ decision }) }); }
    catch (error) {
      report(error);
      const chatId = detailRef.current?.chat.id;
      if (chatId) void refreshChat(chatId).catch(report);
    } finally { setDeciding(previous => { const next = new Set(previous); next.delete(id); return next; }); }
  }
  /** Updates the transfers now (for code reading them in the same turn) and on screen. */
  function changeTransfers(change: (previous: Transfer[]) => Transfer[]) {
    transfersNow.current = change(transfersNow.current);
    setTransfers(transfersNow.current);
  }
  /** Takes a file off the message box at once: its upload stops and the host forgets it now, not when its turn to upload comes. */
  function removeTransfer(item: Transfer) {
    transferControllers.current.get(item.id)?.abort();
    changeTransfers(previous => previous.filter(transfer => transfer.id !== item.id));
    if (item.fileId && !item.sent && item.chatId) forgetFile(item.chatId, item.fileId);
  }
  /** Deletes a removed file's place on the host now; until that's done, no message takes it. */
  function forgetFile(chatId: string, fileId: string) {
    removedFiles.current.add(fileId);
    void api(`/api/chats/${chatId}/files/${fileId}`, { method: "DELETE" })
      .catch(error => { if (!(error instanceof RequestError && [404, 409].includes(error.status))) report(error); })
      .finally(() => removedFiles.current.delete(fileId));
  }
  /** Uploads share this account's slots across selections and chats; each waits its turn. */
  async function withUploadSlot<T>(run: () => Promise<T>) {
    const slots = uploadSlots.current;
    while (slots.active >= LIMITS.transfersPerUser) await new Promise<void>(resolve => slots.waiting.push(resolve));
    slots.active++;
    try { return await run(); }
    finally { slots.active--; slots.waiting.shift()?.(); }
  }
  /**
   * Uploads a selection. Every file first gets its place in the chat (one request for the whole selection), so the message can be sent
   * at once; bytes then go a few files at a time. A file sent with a message keeps uploading, and that message's reply waits for it on
   * the host. Passing problems are retried with backoff (after coming back, on an iPhone that paused the page); a file sent with a
   * message that still can't be uploaded is marked failed, so its reply goes ahead and names it.
   */
  async function upload(files: FileList | File[] | null) {
    if (!files?.length) return;
    if (detailRef.current?.chat.mode === "code") { setNotice("Coding chats work on the project folder. Put files in the project instead of attaching them."); return; }
    if (uploadLocked) return;
    const selected = Array.from(files).map(file => ({ file, id: crypto.randomUUID() }));
    for (const item of selected) transferControllers.current.set(item.id, new AbortController());
    setNotice("");
    if (!uploadController.current || uploadController.current.signal.aborted) uploadController.current = new AbortController();
    const all = uploadController.current;
    const uploadEpoch = workspaceEpoch.current;
    const owner = userRef.current?.id;
    const startChat = detailRef.current?.chat.id;
    changeTransfers(previous => [...previous, ...selected.map(item => ({ id: item.id, name: item.file.name, size: item.file.size, image: isImageFile({ name: item.file.name, mimeType: item.file.type }), chatId: startChat, progress: 0, active: false }))]);
    const update = (id: string, values: Partial<Transfer>) => {
      if (workspaceEpoch.current === uploadEpoch) changeTransfers(previous => previous.map(item => item.id === id ? { ...item, ...values } : item));
    };
    const drop = (id: string) => { if (workspaceEpoch.current === uploadEpoch) changeTransfers(previous => previous.filter(item => item.id !== id)); };
    const current = (id: string) => transfersNow.current.find(item => item.id === id);
    const fileIds = new Map<string, string>();
    let partBytes = 4 * 1024 * 1024;
    let chatId: string | undefined;
    const starting = (async () => {
      await flushDraft(true);
      const chat = await ensureChat();
      chatId = chat.id;
      if (workspaceEpoch.current === uploadEpoch) changeTransfers(previous => previous.map(item => selected.some(file => file.id === item.id) ? { ...item, chatId: chat.id } : item));
      const refused: string[] = [];
      for (let offset = 0; offset < selected.length; offset += 200) {
        const batch = selected.slice(offset, offset + 200);
        // Tried again after a lost answer, the same batch id gets the same files back rather than a second set.
        const batchId = crypto.randomUUID();
        const started = await retrying(signal => api<{ fileIds: (string | null)[]; errors: (string | null)[]; partBytes: number }>(`/api/chats/${chat.id}/files/start`, {
          method: "POST", signal, headers: { "x-model-chat-subject": owner! },
          body: JSON.stringify({ batchId, files: batch.map(item => ({ name: item.file.name, size: item.file.size })) }),
        }), all.signal);
        partBytes = started.partBytes;
        batch.forEach((item, index) => {
          const fileId = started.fileIds[index];
          // Removed while its place was being made: that place goes at once too.
          if (fileId && workspaceEpoch.current === uploadEpoch && (transferControllers.current.get(item.id)?.signal.aborted || !current(item.id))) { forgetFile(chat.id, fileId); return; }
          if (fileId) { fileIds.set(item.id, fileId); update(item.id, { fileId }); return; }
          // This file can't be uploaded (its type, its name, or it's empty); the rest of the selection goes ahead.
          const reason = started.errors[index] || "This file can't be uploaded.";
          refused.push(`${item.file.name}: ${reason}`);
          update(item.id, { error: reason });
        });
      }
      if (refused.length && workspaceEpoch.current === uploadEpoch) setNotice(refused.length === 1 ? `Not added. ${refused[0]}` : `${refused.length} files not added. ${refused.slice(0, 3).join(" ")}${refused.length > 3 ? " \u2026" : ""}`);
      return chat;
    })();
    uploadStarts.current.add(starting);
    const transfer = async ({ file, id }: typeof selected[number]) => {
      const local = transferControllers.current.get(id)!;
      const signal = AbortSignal.any([all.signal, local.signal]);
      let accepted = false;
      const chat = await starting;
      const fileId = fileIds.get(id);
      // Refused when it was started: it stays in the list with its reason until removed.
      if (!fileId) { transferControllers.current.delete(id); return; }
      try {
        signal.throwIfAborted();
        update(id, { active: true });
        // Parts are the server's size (4 MiB), so a phone photo is usually one request.
        for (let offset = 0, position = 0; offset < file.size; offset += partBytes, position++) {
          await retrying(attempt => api(`/api/chats/${chat.id}/files/${fileId}/parts/${position}`, {
            method: "POST", signal: attempt, headers: { "Content-Type": "application/octet-stream", "x-model-chat-subject": owner! },
            body: file.slice(offset, offset + partBytes),
          }), signal);
          update(id, { progress: Math.min(1, (offset + partBytes) / file.size) });
        }
        const { attachment } = await retrying(attempt => api<{ attachment: Attachment }>(`/api/chats/${chat.id}/files/${fileId}/complete`, {
          method: "POST", signal: attempt, headers: { "x-model-chat-subject": owner! },
        }), signal);
        accepted = true;
        if (workspaceEpoch.current !== uploadEpoch) return;
        // Into the chat at once (not only on the next render), so a Send in the same moment still takes this file.
        const arrive = (previous: ChatDetail | null) => previous?.chat.id === chat.id ? ({ ...previous, attachments: [...previous.attachments.filter(item => item.id !== attachment.id), attachment] }) : previous;
        detailRef.current = arrive(detailRef.current);
        setDetail(arrive);
        drop(id);
      } catch (error) {
        if (workspaceEpoch.current !== uploadEpoch) return;
        const sent = current(id)?.sent;
        if (signal.aborted) drop(id);
        else if (sent) setNotice(`${file.name} couldn't be uploaded (${message(error)}). The reply goes ahead without it and says so.`);
        else { update(id, { active: false, error: message(error) }); report(error); }
      } finally {
        if (!accepted && workspaceEpoch.current === uploadEpoch) {
          const sent = current(id)?.sent;
          try {
            if (sent) {
              // Left out from the reply ("Start without them") is already settled on the host; a file that failed is marked so.
              if (!signal.aborted) await api(`/api/chats/${chat.id}/files/${fileId}/abandon`, { method: "POST", headers: { "x-model-chat-subject": owner! } });
            } else if (local.signal.aborted) {
              await api(`/api/chats/${chat.id}/files/${fileId}`, { method: "DELETE", headers: { "x-model-chat-subject": owner! } });
            } else {
              const saved = (await api<{ attachments: Attachment[] }>(`/api/chats/${chat.id}/files`)).attachments.find(item => item.id === fileId);
              if (saved && !saved.uploadComplete) await api(`/api/chats/${chat.id}/files/${fileId}/cancel`, { method: "POST", headers: { "x-model-chat-subject": owner! } });
            }
            drop(id);
          } catch (error) { if (!(error instanceof RequestError && [404, 409].includes(error.status))) report(error); else drop(id); }
        }
        transferControllers.current.delete(id);
      }
    };
    try {
      await starting;
      await Promise.all(selected.map(item => withUploadSlot(() => transfer(item))));
    } catch (error) {
      // The selection couldn't get its places in the chat: nothing was uploaded.
      if (workspaceEpoch.current === uploadEpoch) {
        changeTransfers(previous => previous.filter(item => !selected.some(file => file.id === item.id)));
        if (!all.signal.aborted) report(error);
        // Places already made for part of a large selection are removed again.
        if (chatId) for (const fileId of fileIds.values()) void api(`/api/chats/${chatId}/files/${fileId}`, { method: "DELETE", headers: { "x-model-chat-subject": owner! } }).catch(() => undefined);
      }
    } finally {
      uploadStarts.current.delete(starting);
      for (const item of selected) transferControllers.current.delete(item.id);
      if (chatId && workspaceEpoch.current === uploadEpoch && detailRef.current?.chat.id === chatId && userRef.current) {
        // Refresh attachments only, so a streaming reply in this chat is never overwritten by a server snapshot.
        try {
          const latest = await api<{ attachments: Attachment[] }>(`/api/chats/${chatId}/files`);
          if (workspaceEpoch.current === uploadEpoch) setDetail(previous => previous && previous.chat.id === chatId ? { ...previous, attachments: latest.attachments } : previous);
        } catch (error) { report(error); }
      }
      if (fileInput.current && !transfersNow.current.some(item => !item.sent && !item.error)) fileInput.current.value = "";
    }
  }
  async function previewFile(file: Attachment, cursor = 0) {
    const epoch = workspaceEpoch.current;
    const selected = selection.current;
    try {
      const preview = await api<{ name: string; text: string; notes: string; nextCursor: number | null }>(`/api/chats/${file.chatId}/files/${file.id}/extracted?cursor=${cursor}`);
      if (epoch === workspaceEpoch.current && selected === selection.current) setFilePreview({ ...preview, cursor, file });
    } catch (error) { report(error); }
  }
  async function controlFile(file: Attachment, action: "cancel" | "retry") {
    const epoch = workspaceEpoch.current;
    try {
      const result = await api<{ attachment: Attachment }>(`/api/chats/${file.chatId}/files/${file.id}/${action}`, { method: "POST" });
      if (epoch === workspaceEpoch.current) setDetail(previous => previous?.chat.id === file.chatId ? { ...previous, attachments: previous.attachments.map(item => item.id === file.id ? result.attachment : item) } : previous);
    } catch (error) { if (epoch === workspaceEpoch.current) report(error); }
  }
  async function removeFile(file: Attachment) {
    const epoch = workspaceEpoch.current;
    try {
      await api(`/api/chats/${file.chatId}/files/${file.id}`, { method: "DELETE" });
      if (workspaceEpoch.current === epoch) setDetail(previous => previous?.chat.id === file.chatId ? { ...previous, attachments: previous.attachments.filter(f => f.id !== file.id) } : previous);
    } catch (error) { if (workspaceEpoch.current === epoch) report(error); }
  }
  /** Looks for this account's files that were moved within the media folder, then refreshes this chat's attachments. */
  async function rescanMedia(chatId: string) {
    const epoch = workspaceEpoch.current;
    setRescanning(true);
    try {
      const result = await api<{ missing: number; relinked: number }>("/api/media/rescan", { method: "POST" });
      const latest = await api<{ attachments: Attachment[] }>(`/api/chats/${chatId}/files`);
      if (epoch !== workspaceEpoch.current) return;
      setDetail(previous => previous?.chat.id === chatId ? { ...previous, attachments: latest.attachments } : previous);
      const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
      const text = result.relinked
        ? `Found ${files(result.relinked)} moved within the media folder.${result.missing ? ` ${files(result.missing)} still missing: put ${result.missing === 1 ? "it" : "them"} back in the media folder, then rescan.` : ""}`
        : result.missing ? `${files(result.missing)} still missing. ${result.missing === 1 ? "It isn't" : "They aren't"} anywhere in the media folder; put ${result.missing === 1 ? "it" : "them"} back, then rescan.` : "Nothing is missing from the media folder.";
      // Everything found (or nothing missing) is good news; files still missing keep the warning style.
      setOkNotice(result.missing ? "" : text);
      setNotice(text);
    } catch (error) { if (epoch === workspaceEpoch.current) report(error); }
    finally { setRescanning(false); }
  }
  async function clearBrowser() {
    if (!window.confirm("Clear your browser data? This closes your browser and deletes its sign-ins, cookies, history and cache on the host. Files it already downloaded are kept.")) return;
    setClearingBrowser(true);
    try {
      await api("/api/browser/clear", { method: "POST" });
      setBrowserPanel(false);
      const text = "Browser data cleared. Next time you open the browser, sites start signed out.";
      setOkNotice(text); setNotice(text);
    } catch (error) { report(error); }
    finally { setClearingBrowser(false); }
  }
  async function saveTitle(event: FormEvent) {
    event.preventDefault();
    if (!rename) return;
    try {
      const { chat } = await api<{ chat: Chat }>(`/api/chats/${rename.id}`, { method: "PATCH", body: JSON.stringify({ title: editingTitle }) });
      setChats(previous => previous.map(c => c.id === chat.id ? chat : c));
      setDetail(previous => previous?.chat.id === chat.id ? { ...previous, chat } : previous);
      setRename(null);
    } catch (error) { report(error); }
  }
  async function confirmDelete() {
    if (!deleteChat) return;
    try {
      await api(`/api/chats/${deleteChat.id}`, { method: "DELETE" });
      setChats(previous => previous.filter(c => c.id !== deleteChat.id));
      if (detail?.chat.id === deleteChat.id) { detailRef.current = null; draftRef.current = ""; draftSaved.current = null; await newChat(true); }
      setDeleteChat(null);
    } catch (error) { report(error); }
  }
  async function logout() {
    try {
      stopDictation();
      await flushDraft(true);
      await api("/api/auth/sign-out", { method: "POST", body: "{}" });
      clearAccount();
    } catch (error) { report(error); }
  }
  /**
   * Dictate with this PC's speech engine: no privacy note (the audio goes only to this PC, and isn't kept). Called in the tap, which
   * also starts sound on iPhones. Stops on Stop, after 1.5 s of silence or at the time limit; the words go in at the cursor.
   */
  function startLocalDictation() {
    if (localDictation.current) return;
    const audio = unlockVoiceAudio();
    if (!audio) {
      const reason = voiceUnlockError();
      setNotice(`This browser wouldn't start sound for dictation${reason && reason !== "NoAudioContext" ? ` (${reason})` : ""}. Reload Model Chat and try again, or type instead.`);
      if (!acting) void dictationDiagnostic(api, { outcome: "failed", engine: "local", error: reason || "NoAudioContext", ms: 0, heard: false });
      return;
    }
    stopSpeaking();
    const epoch = workspaceEpoch.current;
    const owner = userRef.current?.id;
    const selectedChat = selection.current;
    const began = performance.now();
    const engine = new LocalDictation(audio, api, {
      phase: phase => { if (localDictation.current === engine) setDictating(state => ({ phase, since: state?.since ?? Date.now() })); },
      level: value => dictationLevel.current?.style.setProperty("--level", value.toFixed(3)),
    });
    const current = () => localDictation.current === engine && epoch === workspaceEpoch.current && owner === userRef.current?.id && selectedChat === selection.current;
    const audit = (outcome: "ended" | "failed", error: string | null, heard: boolean) => { void dictationDiagnostic(api, { outcome, engine: "local", error, ms: performance.now() - began, heard }); };
    localDictation.current = engine;
    setDictating({ phase: "starting", since: Date.now() }); setDictationSeconds(0); setNotice("");
    void engine.run().then(result => {
      if (!current()) return;
      audit("ended", result.reason === "quiet" ? "no-speech" : null, Boolean(result.text));
      const limit = result.reason === "limit" ? ` Dictation stops after ${DICTATION_MAX_MS / 1000} seconds; tap the microphone to carry on.` : "";
      if (!result.text) {
        setNotice(result.reason === "quiet" ? `Dictate didn't hear anything, so it stopped. Tap the microphone and start speaking, or type instead. ${VOICE_CHAT_HINT}`
          : `Dictate didn't catch any words. Tap the microphone and try again, or type instead.${limit}`);
        return;
      }
      // At the cursor (or in place of the selection), as typing would.
      const box = composer.current;
      const start = box?.selectionStart ?? draftRef.current.length;
      const next = insertDictation(draftRef.current, start, box?.selectionEnd ?? start, result.text, LIMITS.inputCharacters);
      draftRef.current = next.draft;
      setDraft(next.draft);
      setDraftState("saving");
      requestAnimationFrame(() => { const node = composer.current; if (node && document.activeElement === node) node.setSelectionRange(next.caret, next.caret); });
      if (next.cut) setNotice(`The message reached its ${LIMITS.inputCharacters.toLocaleString()}-character limit, so the dictated text was shortened. Review it before sending.`);
      else if (limit) setNotice(limit.trim());
    }, error => {
      // A cancel has already cleared localDictation, so current() is false; an AbortError here is the microphone's ("in use").
      if (!current()) return;
      audit("failed", error instanceof DictationProblem ? error.code : failureName(error), false);
      if (error instanceof RequestError && (error.status === 401 || error.code === "workspace-changed")) { report(error); return; }
      setNotice(error instanceof DictationProblem ? error.message : voiceFailure({ status: error instanceof RequestError ? error.status : undefined, name: (error as { name?: string } | null)?.name,
        message: error instanceof RequestError ? error.message : undefined, network: error instanceof TypeError || error instanceof SyntaxError, timeout: (error as { name?: string } | null)?.name === "TimeoutError" },
      thisDevice(), "dictation").text);
    }).finally(() => {
      if (localDictation.current === engine) { localDictation.current = null; setDictating(null); }
      void audio.close().catch(() => undefined);
    });
  }
  function startDictation() {
    if (!voiceConsent) { setVoiceDialog(true); return; }
    const Constructor = dictationConstructor(window as VoiceWindow);
    if (!Constructor) { setNotice("Dictation is not supported by this browser. Use a supported browser such as Edge or Chrome, or type instead."); return; }
    stopSpeaking();
    const instance = new Constructor();
    const epoch = workspaceEpoch.current;
    const owner = userRef.current?.id;
    const selectedChat = selection.current;
    const current = () => recognition.current === instance && epoch === workspaceEpoch.current && owner === userRef.current?.id && selectedChat === selection.current;
    // How this attempt ends (never what was said) goes to the audit, so "it stopped and heard nothing" leaves evidence.
    const began = performance.now();
    let heard = false;
    let failed: string | null = null;
    const hint = voiceAvailable ? ` ${VOICE_CHAT_HINT}` : "";
    const audit = () => { if (!acting) void dictationDiagnostic(api, { outcome: failed ? "failed" : "ended", engine: "browser", error: failed, ms: performance.now() - began, heard }); };
    dictationStopped.current = false;
    instance.lang = navigator.language || "en-US"; instance.interimResults = true; instance.continuous = true;
    instance.onresult = event => {
      if (!current()) return;
      heard = true;
      let final = ""; let interimText = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) final += event.results[i][0].transcript + " ";
        else interimText += event.results[i][0].transcript;
      }
      if (final) {
        const next = draftRef.current + (draftRef.current && !draftRef.current.endsWith(" ") ? " " : "") + final;
        if (next.length > LIMITS.inputCharacters) {
          instance.stop();
          setNotice(`Dictation reached the ${LIMITS.inputCharacters.toLocaleString()}-character message limit. The transcript was shortened; review it before sending.`);
        }
        draftRef.current = next.slice(0, LIMITS.inputCharacters);
        setDraft(draftRef.current);
        setDraftState("saving");
      }
      setInterim(interimText);
    };
    instance.onerror = event => {
      if (!current()) return;
      if (event.error !== "aborted") { failed = event.error; setNotice(`${voiceError(event.error)}${hint}`); }
      setListening(false); setInterim("");
    };
    instance.onend = () => {
      if (!current()) return;
      setListening(false); setInterim("");
      if (!heard && !failed && !dictationStopped.current) setNotice(`Dictation stopped without hearing anything. Tap the microphone and start speaking straight away, or type instead.${hint}`);
      audit();
    };
    recognition.current = instance;
    try { instance.start(); setListening(true); }
    catch (error) { failed = (error as { name?: string } | null)?.name || "Error"; setNotice(`${message(error)}${hint}`); audit(); }
  }
  /**
   * Starting to type asks the host to start this chat's Copilot session now (nothing is sent, so it costs nothing); the message then
   * uses it if the chat, model and thinking level still match, and its first words come sooner. Repeated at most every few minutes.
   */
  function prewarmReply(text: string) {
    const chat = detailRef.current?.chat;
    const owner = userRef.current?.id;
    const model = selectedModel;
    if (!text.trim() || !chat || !owner || !model || chat.mode === "code" || browserOn || researchMode || replyRunning) return;
    const level = thinkingLevel;
    const key = JSON.stringify([owner, chat.id, model, level ?? null]);
    if (prewarmed.current?.key === key && Date.now() - prewarmed.current.at < PREWARM_REPEAT_MS) return;
    prewarmed.current = { key, at: Date.now() };
    void requestJson(`/api/chats/${chat.id}/prewarm`, { method: "POST", headers: { "x-model-chat-subject": owner },
      body: JSON.stringify({ model, ...(level ? { thinking: level } : {}) }) }).catch(() => { prewarmed.current = null; });
  }
  function readAloud(id: string, text: string) {
    const wasSpeaking = speaking === id;
    stopSpeaking();
    if (wasSpeaking) return;
    // With the host's speech engine (not while acting): voice mode's own voice and speed, made on the host.
    const chatId = detailRef.current?.chat.id;
    if (voiceInfo?.available && chatId && userRef.current) {
      // iPhone: "playback" lets the reading go on in the background and on the lock screen (see setAudioSessionType). Never while
      // Dictate is recording: "playback" can't record.
      const appleMobile = thisDevice() === "iphone" && !localDictation.current;
      if (appleMobile) setAudioSessionType("playback");
      const context = unlockVoiceAudio();
      if (context) { void readAloudLocally(id, chatId, voiceInfo, context); return; }
      if (appleMobile) setAudioSessionType("auto");
    }
    if (!speechAvailable) { setNotice("Read-aloud is not supported by this browser."); return; }
    const epoch = speechEpoch.current;
    recognition.current?.stop();
    const chunks = text.match(/[\s\S]{1,220}(?:\s|$)|[\s\S]{1,220}/g) || [text];
    const speak = (index: number) => {
      if (speechEpoch.current !== epoch) return;
      if (index >= chunks.length) { setSpeaking(null); return; }
      const utterance = new SpeechSynthesisUtterance(chunks[index]);
      utterance.lang = navigator.language;
      utterance.onend = () => speak(index + 1);
      utterance.onerror = event => {
        if (speechEpoch.current !== epoch) return;
        if (!["interrupted", "canceled"].includes(event.error)) setNotice("Read-aloud stopped. Check your browser's voice support.");
        setSpeaking(null);
      };
      window.speechSynthesis.speak(utterance);
    };
    setSpeaking(id); speak(0);
  }
  /** Plays a reply spoken on the host, sentence by sentence as each arrives; the tap that started it unlocked the sound (iPhones). */
  async function readAloudLocally(id: string, chatId: string, status: VoiceStatus, context: AudioContext) {
    const epoch = speechEpoch.current;
    const current = () => speechEpoch.current === epoch;
    const controller = new AbortController();
    const sources = new Set<AudioBufferSourceNode>();
    // While the page is hidden: an inaudible keep-alive until the last sentence has arrived, and a report on return (voice.background).
    const background = new BackgroundMonitor("read", context, api);
    let received = false;
    const onVisibility = () => {
      if (!current()) return;
      if (document.visibilityState === "hidden") { background.hide(true); if (!received) background.keepAlive(true); }
      else background.show();
    };
    const onState = () => background.state();
    document.addEventListener("visibilitychange", onVisibility);
    context.addEventListener("statechange", onState);
    localSpeech.current = { controller, context, sources, background, cleanup: () => {
      document.removeEventListener("visibilitychange", onVisibility);
      context.removeEventListener("statechange", onState);
    } };
    recognition.current?.stop();
    setSpeaking(id);
    const prefs = readSavedPreferences();
    let playEnd = 0;
    let shown = false;
    const play = (pcm: string, sampleRate: number) => {
      const samples = pcm16Base64ToFloat32(pcm);
      if (!samples.length || !current()) return;
      if (context.state !== "running") void context.resume().catch(() => undefined);
      const buffer = context.createBuffer(1, samples.length, sampleRate);
      buffer.getChannelData(0).set(samples);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const at = Math.max(context.currentTime + 0.05, playEnd);
      source.start(at);
      playEnd = at + buffer.duration;
      background.schedule(at, playEnd);
      sources.add(source);
      source.onended = () => { sources.delete(source); source.disconnect(); };
      // The lock screen shows "Read aloud · Model Chat" once reading has started; Pause or Stop there stops it.
      if (!shown) { shown = true; readAloudMedia(true); }
    };
    try {
      const response = await fetch(`/api/chats/${chatId}/messages/${id}/speak`, {
        method: "POST", signal: controller.signal, headers: { "Content-Type": "application/json", "x-model-chat-subject": userRef.current!.id },
        body: JSON.stringify({ voice: chooseVoice(prefs.voice, status.voices, status.defaultVoice) ?? "", speed: prefs.speed }),
      });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error?.message || data.error || "This reply couldn't be read aloud.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const lines = new LineSplitter();
      const handle = (line: string) => {
        const event = JSON.parse(line) as ReadAloudEvent;
        if (event.type === "speech") play(event.pcm, event.sampleRate);
        else if (event.type === "empty") setNotice("This reply has nothing to read aloud (only code or tables).");
        else if (event.type === "error") throw new Error(event.error);
      };
      for (;;) {
        const chunk = await reader.read();
        for (const line of lines.push(decoder.decode(chunk.value, { stream: !chunk.done }))) handle(line);
        if (chunk.done) break;
      }
      for (const line of lines.flush()) handle(line);
      received = true;
      background.keepAlive(false);
      while (current() && context.currentTime < playEnd) await new Promise(resolve => setTimeout(resolve, 100));
    } catch (error) {
      if (current() && !(error instanceof DOMException && error.name === "AbortError")) setNotice(`Read-aloud stopped: ${message(error)}`);
    } finally {
      if (current()) { setSpeaking(null); finishLocalSpeech(); }
    }
  }
  function finishLocalSpeech() {
    const playing = localSpeech.current;
    localSpeech.current = null;
    if (!playing) return;
    playing.controller.abort();
    for (const source of playing.sources) { source.onended = null; try { source.stop(); } catch { /* Already finished. */ } }
    playing.cleanup?.();
    const background = playing.background;
    if (background?.isHidden) {
      // Finished or stopped while the page is hidden: reported when it's back.
      background.stop();
      background.keepAlive(false);
      const back = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", back);
        background.show();
        background.dispose();
      };
      document.addEventListener("visibilitychange", back);
    } else background?.dispose();
    readAloudMedia(false);
    void playing.context.close().catch(() => undefined);
    // Reading has stopped: the audio session goes back to the default, unless something else (voice chat) has set its own since.
    if (audioSessionInfo().type === "playback") setAudioSessionType("auto");
  }
  /** Read aloud on the lock screen and in Control Center: Pause or Stop there stops the reading. */
  function readAloudMedia(on: boolean) {
    const session = navigator.mediaSession;
    if (!session) return;
    try {
      if (!on) {
        if (session.metadata?.title !== "Read aloud") return;
        session.metadata = null;
        session.playbackState = "none";
        for (const action of ["pause", "stop"] as const) session.setActionHandler(action, null);
        return;
      }
      if (typeof MediaMetadata === "function") session.metadata = new MediaMetadata({ title: "Read aloud", artist: "Model Chat" });
      session.playbackState = "playing";
      for (const action of ["pause", "stop"] as const) session.setActionHandler(action, () => { localSpeech.current?.background?.lockPause(); stopSpeaking(); });
    } catch { /* Media controls aren't supported here. */ }
  }
  // Voice chat's sound must start inside this tap (iPhones), so its AudioContext is created here and handed to the voice view.
  function openVoice() {
    if (!voiceAvailable || voiceAudio) return;
    if (voiceBlock) { setNotice(voiceBlock.text); void voiceDiagnostic(api, { outcome: "blocked", step: voiceBlock.step }); return; }
    stopSpeaking();
    // iPhone: "play-and-record" lets answers keep speaking in the background and on the lock screen (see setAudioSessionType). It is
    // set here, in the tap, before the AudioContext and the microphone exist; voice chat sets it back to "auto" when it closes.
    const appleMobile = thisDevice() === "iphone";
    setVoiceSpeakHidden(appleMobile && setAudioSessionType("play-and-record"));
    const context = unlockVoiceAudio();
    if (!context) {
      if (appleMobile) setAudioSessionType("auto");
      const reason = voiceUnlockError();
      setNotice(reason === "NoAudioContext" ? "Voice chat needs a browser that can play audio. Try Safari, Chrome, Edge or Brave."
        : `This browser wouldn't start sound for voice chat${reason ? ` (${reason})` : ""}. Close other apps playing sound, then tap Voice chat again; if it keeps happening, reload Model Chat.`);
      void voiceDiagnostic(api, { outcome: "failed", step: "open", error: reason });
      return;
    }
    stopDictation(); stopSpeaking();
    setVoiceAudio(context);
  }
  // The spoken reply streams like a typed one; failures before it starts come back as JSON, like every other request.
  async function voiceStream(url: string, init: RequestInit) {
    const response = await fetch(url, { ...init, headers: { "Content-Type": "application/json", ...(userRef.current ? { "x-model-chat-subject": userRef.current.id } : {}), ...init.headers } });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new RequestError(data.error?.message || data.error || "The spoken reply couldn't start.", response.status, data.code);
    }
    return response;
  }

  const navigation = <>
    {menu && <Dialog title="Menu" onClose={() => setMenu(false)}>
      <div className="menu-items">
        <button onClick={() => { setMenu(false); setHow(true); }}><BookOpen size={16} /><span>How Model Chat works &amp; Demos</span></button>
        {user && <button onClick={() => { setMenu(false); setSettings(true); }}><Settings2 size={16} /><span>Account &amp; connection</span></button>}
        {actor?.appRole === "superuser" && !acting && <button onClick={() => { setMenu(false); setAdmin(true); }}><ShieldCheck size={16} /><span>Users &amp; audit</span></button>}
      </div>
    </Dialog>}
    {how && <Dialog title="How Model Chat works & Demos" onClose={() => { if (!demoLoading) setHow(false); }}>
      <div className="how-intro">
        <p><strong>Email + password. No OTP.</strong> Any email address, including Gmail, works. This is a Model Chat account, not Google sign-in. Use a unique password of at least 12 characters.</p>
        <ol>
          <li>Sign in, choose an available Copilot model, and write a question or load an example below.</li>
          <li>Press Send for a real streamed answer. Stop keeps any partial reply. Ordinary accounts have separate chats; the app superuser can view chats/files and act as users, with an audit log.</li>
          <li>Attach supported documents to ask questions about them. Reopen chats or switch models without losing their saved context.</li>
          <li>Ask for a PDF, chart, GIF/MP4 animation or Word/Excel/PowerPoint file. The model runs Python in an offline, disposable sandbox on the host and attaches the results; the sandbox has no internet access and can&apos;t install software. See Account &amp; connection for its libraries and limits.</li>
          <li>Where the host owner has turned on web search (a <strong>Web</strong> chip shows in the message box), the model can search the web for current information and lists its sources under the reply. <strong>Deep research</strong> plans a research run you review, then searches, reads full pages and writes a long cited report in the background.</li>
          <li>In those chats you can also ask for a picture (&ldquo;a cow in Paris, watercolor&rdquo;). Copilot&apos;s image model draws it right in the reply; say what to change to edit it, or attach your own photo and ask for changes.</li>
          <li>The model button sets the model and, for models that support it, how much it thinks (Off to Max).</li>
        </ol>
        <p>All accounts use the host owner&apos;s Copilot quota. Prompts and extracted file text are sent to Copilot; availability and usage limits apply.</p>
      </div>
      {access.installAddress && <div className="settings-section install-note"><h3><Smartphone size={16} /> Install on your phone</h3>
        <p>Open <a href={`${access.installAddress}?install`} target="_blank" rel="noopener noreferrer">{access.installAddress.replace(/^https:\/\//, "")}?install</a> on your phone. On Android, tap <strong>Install app</strong>. On iPhone, in Safari, tap <strong>Share</strong> then <strong>Add to Home Screen</strong>.</p>
        <p>The app opens the shareable link, which always finds where Model Chat is running now, so it keeps working when this page&apos;s address changes. It shows a small browser bar at the top, and you sign in again after each address change. Installing this page&apos;s own address wouldn&apos;t work for long, because it changes.</p>
      </div>}
      <h3 className="demo-heading">Try a small example</h3>
      <p>Each button creates a separate chat with a ready-to-edit draft. The budget example also attaches a synthetic CSV. <strong>Nothing is sent to a model until you press Send.</strong> Your current draft is saved before switching.</p>
      {!user && <p className="demo-guidance">Sign in or create an account first to load an example.</p>}
      {user && locked && <p className="demo-guidance" role="status">{demoLoading ? "Opening your example..." : "Finish or stop the current operation before loading an example."}</p>}
      <div className="demo-cards">{DEMOS.map(sample => <button key={sample.id} disabled={!user || locked} onClick={() => void launchDemo(sample.id)} aria-label={`Load ${sample.title}`}>
        {sample.id === "budget" ? <FileText size={16} /> : sample.id === "writing" ? <Pencil size={16} /> : <MessageSquare size={16} />}
        <strong>{sample.title}</strong><span>{sample.description}</span><small>Load example draft <ArrowRight size={16} /></small>
      </button>)}</div>
      <div className="settings-section"><h3><Mic size={16} /> Voice and files</h3><p>{voiceInfo?.available ? <>Dictate turns your speech into text on the host computer, with the same speech engine as voice chat; the audio isn&apos;t kept or sent anywhere else. While acting as another user it uses your browser&apos;s speech service, which may process audio online.</> : <>Dictate uses your browser&apos;s speech service, which may process audio online.</>} Read aloud uses the host computer&apos;s voices when voice chat is set up there, otherwise your browser&apos;s. Uploaded recordings are different: their speech is transcribed locally with Whisper, and video adds up to four sampled frames. Review extracted text with the eye icon before sending.</p><p>Uploads are saved in parts and processed in the background. There is no preset total upload-size, media-duration, or processing-time cutoff. Keep chatting or switch conversations while processing; cancel or retry from the file card. Available disk space, safe-format/decoder budgets, and model context still apply. Large files use labeled excerpts in model requests; full extracted text is available in pages. Videos and images need a vision model. Sampled frames are not continuous video understanding. No files are executed.</p></div>
    </Dialog>}
  </>;
  if (booting) return <main className="boot"><Brand /><LoaderCircle className="spin" aria-label="Loading account" /></main>;
  if (!user) return <><AuthScreen notice={notice} access={access} onMenu={() => setMenu(true)} onSuccess={next => { setNotice(""); applyAccount(next, null); }} />{navigation}</>;

  const welcome = !loadingChat && !detail?.messages.length;
  const toggleRail = () => setRail(value => {
    window.localStorage.setItem("modelchat:sidebar", value ? "full" : "rail");
    return !value;
  });
  const toggleThinking = (id: string) => setOpenThinking(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const rescanButton = (file: Attachment) => <button type="button" className="text-button rescan-button" disabled={rescanning} onClick={() => void rescanMedia(file.chatId)}>
    {rescanning ? <LoaderCircle className="spin" size={14} aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}<span>Rescan media folder</span></button>;
  const sentFile = (file: Attachment) => file.uploadComplete === 0
    // Sent while still uploading: on its way (from this or another page), or it never arrived (failed or left out).
    ? <span key={file.id} className="sent-file"><span className={`file-chip sent arriving ${file.processingStatus || ""}`} title={file.processingError || undefined}>
      {file.processingStatus === "uploading" ? <LoaderCircle className="spin" size={16} /> : <FileX size={16} />}
      <span>{file.name}<small>{file.processingStatus === "uploading" ? "Still uploading" : file.processingStatus === "failed" ? "Didn't upload" : "Left out"}</small></span></span></span>
    : file.missing
    ? <span key={file.id} className="sent-file missing"><span className="file-chip sent missing" title="This file is missing from the media folder. Put it back where it was, or rescan if you moved it."><FileX size={16} /><span>{file.name}<small>Missing from the media folder</small></span></span>{rescanButton(file)}</span>
    : <span key={file.id} className="sent-file"><a className="file-chip sent" title={file.notes} href={`/api/chats/${file.chatId}/files/${file.id}`}><FileText size={16} /><span>{file.name}</span><ArrowDown size={16} /></a>
    {file.preview === "pdf" ? <a className="icon-button" aria-label={`Open PDF preview of ${file.name}`} title="Open PDF preview" href={`/api/chats/${file.chatId}/files/${file.id}/preview`} target="_blank" rel="noopener noreferrer"><Eye size={16} /></a>
      : <IconButton label={`Preview extracted text for ${file.name}`} onClick={() => void previewFile(file)}><Eye size={16} /></IconButton>}</span>;
  const arrivingFile = (item: Transfer) => <span key={item.id} className="sent-file"><span className={`file-chip sent arriving ${item.error ? "failed" : "uploading"}`}>
    {item.error ? <FileX size={16} /> : <LoaderCircle className="spin" size={16} />}
    <span>{item.name}<small>{item.error ? "Couldn't upload" : item.active ? `${Math.round(item.progress * 100)}% uploaded` : "Waiting to upload"}</small></span></span></span>;
  /** How a set of files reads in one line, for example "97 photos · 63 uploaded". */
  const filesSummary = (total: number, arrived: number, photos: boolean, failed = 0) =>
    `${total} ${photos ? total === 1 ? "photo" : "photos" : total === 1 ? "file" : "files"}${arrived < total ? ` · ${arrived} uploaded` : ""}${failed ? ` · ${failed} failed` : ""}`;
  /** A message's files: in full, or (past FILE_LIST_COLLAPSE) one line that opens into the list. Files still on their way show too. */
  const fileList = (key: string, files: Attachment[], arriving: Transfer[] = []) => {
    // A file this page is still sending may already be listed by the server (as not yet arrived): it counts once, with its progress.
    const live = new Map(arriving.filter(item => item.fileId).map(item => [item.fileId!, item]));
    const extra = arriving.filter(item => !item.fileId || !files.some(file => file.id === item.fileId));
    const total = files.length + extra.length;
    if (!total) return null;
    const open = total <= FILE_LIST_COLLAPSE || openFileLists.has(key);
    const photos = files.every(file => isImageFile(file)) && extra.every(item => item.image);
    const arrived = files.filter(file => file.uploadComplete !== 0).length;
    return <div className="sent-files">
      {total > FILE_LIST_COLLAPSE && <button type="button" className="file-summary" aria-expanded={open} onClick={() => toggleFileList(key)}>
        {photos ? <ImageIcon size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" />}<span>{filesSummary(total, arrived, photos)}</span><small>{open ? "Hide" : "Show all"}</small></button>}
      {open && <>{files.map(file => file.uploadComplete === 0 && live.has(file.id) ? arrivingFile(live.get(file.id)!) : sentFile(file))}{extra.map(arrivingFile)}</>}
    </div>;
  };
  const composerPending = pending.filter(file => !composerTransfers.some(transfer => transfer.fileId === file.id && !transfer.error));
  const composerFileCount = composerTransfers.length + composerPending.length;
  const composerFilesOpen = composerFileCount <= FILE_LIST_COLLAPSE || openFileLists.has("composer");
  const suggest = (text: string) => { setDraft(text); draftRef.current = text; setDraftState("saving"); composer.current?.focus(); };

  return <div className={`app-shell ${rail ? "rail" : ""}`}>
    {sidebar && <button className="sidebar-backdrop" aria-label="Close sidebar" onClick={() => setSidebar(false)} />}
    <aside className={`sidebar ${sidebar ? "open" : ""}`}>
      <div className="sidebar-top">
        <button type="button" className="icon-button rail-toggle" aria-label={rail ? "Expand sidebar" : "Collapse sidebar"} title={rail ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!rail} onClick={toggleRail}><PanelLeft size={18} /></button>
        <IconButton label="Close sidebar" onClick={() => setSidebar(false)}><X size={18} /></IconButton>
        <Brand />
      </div>
      <button className="new-chat" title="New conversation" onClick={() => void newChat()} disabled={locked}><SquarePen size={18} /><span>New conversation</span></button>
      <div className="sidebar-label">Recent</div>
      <nav className="chat-list" aria-label="Chat history">
        {chats.length === 0 && <p className="history-empty">No conversations yet</p>}
        {chats.map(chat => <div className={`chat-item ${detail?.chat.id === chat.id ? "selected" : ""}`} key={chat.id}>
          <button className="chat-select" onClick={() => void openChat(chat)} disabled={locked}>{chat.mode === "code" && <Code2 size={14} className="chat-mode-icon" aria-label="Coding chat" />}<span>{chat.title}</span></button>
          <div className="chat-actions">
            <IconButton label={`Rename ${chat.title}`} disabled={locked} onClick={() => { setEditingTitle(chat.title); setRename(chat); }}><Pencil size={16} /></IconButton>
            <IconButton label={`Delete ${chat.title}`} disabled={locked} onClick={() => setDeleteChat(chat)}><Trash2 size={16} /></IconButton>
          </div>
        </div>)}
      </nav>
      <div className="sidebar-footer">
        <button className="side-item" title="Menu: help, demos and settings" onClick={() => { setSidebar(false); setMenu(true); }}><Menu size={18} /><span>Menu</span></button>
        <button className="account-button" title={`${user.name}: Account & connection`} onClick={() => { setSidebar(false); setSettings(true); }}><span className="avatar">{user.name.slice(0, 1).toUpperCase()}</span><span className="account-text"><strong>{user.name}</strong><small>Account &amp; connection</small></span></button>
      </div>
    </aside>
    <main className={`main-panel ${welcome ? "empty" : ""}`}>
      {welcome && <LampLight restY={0.3} quiet=".welcome" />}
      <header className="topbar">
        <IconButton label="Open sidebar" onClick={() => setSidebar(true)}><Menu size={18} /></IconButton>
        {detail?.messages.length || codeChat ? <span className="topbar-title">{detail!.chat.title}</span> : <span className="topbar-brand"><Brand /></span>}
        {codeChat && <button type="button" className="topbar-action" aria-label="Workspace" aria-pressed={Boolean(codePanel)} title="Changes, terminal output, preview and background processes" onClick={() => setCodePanel(tab => tab ? null : "changes")}><PanelRight size={16} /><span>Workspace</span></button>}
      </header>
      {acting && <div className="acting-banner" role="status"><div><strong>Acting as {user.name}</strong><span>{user.email} · Signed in as {actor?.email}. Actions are audited.</span></div><button onClick={() => void returnToSelf()} disabled={locked}>Return to my workspace</button>{(busy || remoteBusy) && <small>Stop the current reply before returning.</small>}</div>}
      {connectionError && <div className="connection-banner" role="status"><ShieldCheck size={16} /><span>{connectionError}</span><button onClick={() => setSettings(true)}>Setup</button></div>}
      {notice && <div className={`notice ${notice === okNotice ? "success" : ""}`} role={notice === okNotice ? "status" : "alert"}><span>{notice}</span><IconButton label="Dismiss message" onClick={() => setNotice("")}><X size={16} /></IconButton></div>}
      <div className="conversation-wrap">
      <div className="conversation" ref={scroller} onScroll={() => {
        const node = scroller.current;
        if (!node) return;
        const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
        follow.current = distance < 120;
        setAtBottom(distance < Math.max(320, node.clientHeight * 0.6));
      }}>
        {loadingChat ? <div className="loading-chat"><LoaderCircle className="spin" /> Opening conversation...</div> :
          welcome ? codeChat ? <div className="welcome">
            <h1>Code in {folderName(detail!.chat.projectPath)}</h1>
            <p>{codeBlocked ? codeStatus?.reason || "Coding mode isn't available here." : <>Ask for a change, a fix or a new app in <code title={detail!.chat.projectPath || ""}>{detail!.chat.projectPath}</code>. Commands and file changes wait for your approval.</>}</p>
          </div> : <div className="welcome">
            <h1>Start with a question or a file</h1>
            <p>{pending.length ? processing ? "Your files are processing. You can keep writing meanwhile." : readyPending.length ? "Your files are ready. Ask about them below." : "Some uploads need attention before you send." : "Choose any of your Copilot models in the box below. Switch models mid-conversation and the context carries over."}</p>
          </div> : <div className="message-list">
            {detail!.messages.map((item, index) => {
              const time = new Date(item.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
              const files = detail!.attachments.filter(f => f.messageId === item.id || f.linkedMessageIds?.includes(item.id));
              if (item.role === "user") {
                const reply = detail!.messages[index + 1];
                const versions = item.siblings;
                const version = versions ? versions.indexOf(item.id) : -1;
                const editBlocked = locked || researchActive || branching || !modelAvailable || codeBlocked;
                const long = item.content.length > 1600 || item.content.split("\n").length > 24;
                const open = expanded.has(item.id);
                if (editing?.id === item.id) return <article key={item.id} data-message-id={item.id} className="message user editing" aria-label="Your message, being edited">
                  <EditBox text={editing.text} files={files} keep={editing.keep} disabled={editBlocked} code={Boolean(codeChat)} research={Boolean(reply?.research) && researchAvailable}
                    modelLabel={`${modelLabel(selectedModel, models)}${thinkingLevel ? ` · ${THINKING_LABELS[thinkingLevel as ThinkingLevel] || thinkingLevel}` : ""}`}
                    onChange={(text, keep) => setEditing({ id: item.id, text, keep })} onCancel={() => setEditing(null)}
                    onSend={() => void send(undefined, false, { id: item.id, content: editing.text, keep: editing.keep, research: Boolean(reply?.research) && researchAvailable })} />
                </article>;
                return <article key={item.id} data-message-id={item.id} className={`message user ${flashId === item.id ? "flash" : ""}`} aria-label="Your message">
                  {fileList(item.id, files, transfers.filter(transfer => transfer.sent === item.id))}
                  <div className={`bubble ${long && !open ? "clamped" : ""}`}>{item.content}</div>
                  {long && <button type="button" className="text-button bubble-more" aria-expanded={open} onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next; })}>{open ? "Show less" : "Show all"}</button>}
                  <div className="user-actions">
                    {item.voice && <span className="voice-mark" role="img" aria-label="Spoken" title="Spoken in voice chat"><Mic size={13} aria-hidden="true" /></span>}
                    {versions && <span className="versions" role="group" aria-label="Versions of this message">
                      <IconButton label="Previous version" disabled={version <= 0 || editBlocked} onClick={() => void showVersion(versions[version - 1])}><ChevronLeft size={16} /></IconButton>
                      <span className="version-count" aria-live="polite">{version + 1} / {versions.length}</span>
                      <IconButton label="Next version" disabled={version >= versions.length - 1 || editBlocked} onClick={() => void showVersion(versions[version + 1])}><ChevronRight size={16} /></IconButton>
                    </span>}
                    <IconButton label="Edit message" title={editBlocked ? "Wait for the current reply to finish, or stop it, to edit" : "Edit and send a new version from here"} disabled={editBlocked} onClick={() => startEdit(item)}><Pencil size={15} /></IconButton>
                    <time className="hover-time" dateTime={new Date(item.createdAt).toISOString()}>{time}</time>
                  </div>
                  {item.error && <div className={`message-status ${item.status}`} role="status">{item.error}</div>}
                </article>;
              }
              const streaming = item.status === "streaming";
              return <article key={item.id} data-message-id={item.id} className={`message assistant ${streaming ? "streaming" : ""}`} aria-label="Assistant message">
                <span className="reply-mark" aria-hidden="true"><Leaf size={14} /></span>
                <div className="reply-body">
                  <div className="reply-meta"><span className="model-tag" title={item.model}>{modelLabel(item.model, models)}</span>{item.voice && <span className="voice-mark" role="img" aria-label="Spoken" title="Spoken in voice chat"><Mic size={13} aria-hidden="true" /></span>}{item.thinking && <span className="thinking-tag" title="Thinking level for this reply">{THINKING_LABELS[item.thinking as ThinkingLevel] || item.thinking}</span>}{item.contextNote && <span className="context-note" title={`${item.contextNote}. The full history stays saved and shown here; the model saw a summary of the older messages, passages from them that match your message, and the latest messages in full.`}><Layers size={12} aria-hidden="true" />Earlier messages summarised</span>}<time className="hover-time" dateTime={new Date(item.createdAt).toISOString()}>{time}</time></div>
                  {item.research && <ResearchCard research={item.research} deciding={researchDeciding === item.research.id} onStart={plan => void startResearchRun(item.research!.id, plan)} onCancel={() => void stop()} />}
                  {item.reasoning && <Thinking text={item.reasoning} live={streaming && !item.content} open={openThinking.has(item.id)} onToggle={() => toggleThinking(item.id)} />}
                  {codeChat && <div className="code-cards">{(detail!.codeEvents || []).filter(event => event.messageId === item.id).map(event =>
                    <CodeCard key={event.id} event={event} live={Boolean(detail!.codeLive) || streaming} showImages={codeReady} deciding={deciding.has(String((event.data.approval as { id?: string } | undefined)?.id))} onDecide={(id, decision) => void decide(id, decision)} />)}</div>}
                  {item.research && !item.content ? null : <div className="markdown">
                    {item.content ? <Md text={item.content} /> : streaming ? <span className="pending-reply">{(busy || rejoined) && /web/i.test(streamStage) ? <Globe size={14} className="stage-globe" aria-hidden="true" /> : <><i /><i /><i /></>}{busy || rejoined ? streamStage : "Processing attachments or generating reply"}</span> : files.length ? null : <p className="muted">No answer was generated.</p>}
                  </div>}
                  {streaming && (busy || rejoined) && item.content && <div className="tool-stage" role="status">{/web/i.test(streamStage) ? <Globe size={16} className="stage-globe" aria-hidden="true" /> : <LoaderCircle className="spin" size={16} />}{streamStage}</div>}
                  {item.sources && item.sources.length > 0 && <Sources sources={item.sources} />}
                  {files.filter(f => f.preview || isImageFile(f)).map(file => {
                    const source = `/api/chats/${file.chatId}/files/${file.id}/preview`;
                    const download = `/api/chats/${file.chatId}/files/${file.id}`;
                    const meta = `${fileKind(file.name)} · ${formatSize(file.size)}`;
                    if (file.missing) return <ImagePlaceholder key={`preview-${file.id}`} name={file.name} meta={meta} reason="Missing from the media folder" action={rescanButton(file)} />;
                    // Generated images show in the reply (SVG and other formats as a drawn copy); ones that can't be shown get a placeholder.
                    if (file.preview === "image") return <ImageTile key={`preview-${file.id}`} src={source} download={download} name={file.name} meta={meta} />;
                    if (file.preview === "pdf") return <a key={`preview-${file.id}`} className="exhibit exhibit-pdf" href={source} target="_blank" rel="noopener noreferrer" aria-label={`Preview ${file.name} in a new tab`}>
                      <span className="sheet" aria-hidden="true"><span>PDF</span></span><span className="exhibit-text"><strong>{file.name}</strong><small>PDF · {formatSize(file.size)} · opens in a new tab</small></span><ArrowRight size={16} />
                    </a>;
                    if (file.preview === "video") return <figure key={`preview-${file.id}`} className="exhibit">
                      <video className="generated-preview" src={source} controls preload="metadata" aria-label={`Generated ${file.name}`} />
                      <figcaption><span>{file.name}</span><span>{meta}</span></figcaption>
                    </figure>;
                    return <ImagePlaceholder key={`preview-${file.id}`} name={file.name} download={download} meta={meta} />;
                  })}
                  {files.some(f => f.preview !== "image" && !isImageFile(f)) && <div className="sent-files">{files.filter(f => f.preview !== "image" && !isImageFile(f)).map(sentFile)}</div>}
                  {item.filesNote && <div className="message-status files-note" role="status"><FileX size={14} aria-hidden="true" />{item.filesNote}</div>}
                  {streaming && waitingFiles && (busy || rejoined) && index === detail!.messages.length - 1 && item.parentId && <div className="waiting-files" role="group" aria-label="Waiting for files">
                    <span>The reply starts by itself once they've arrived. Stop cancels it; the files stay with your message.</span>
                    <button type="button" className="text-button" onClick={() => void leaveOutWaiting(item.parentId!)}>Start without them</button>
                  </div>}
                  {item.error && <div className={`message-status ${item.status}`} role="status">{item.error}</div>}
                  {!streaming && (item.status === "error" || item.status === "cancelled") && !item.research && index === detail!.messages.length - 1 && item.parentId && <div className="reply-actions">
                    <button type="button" className="text-button retry-reply" disabled={sendLocked || researchActive || branching || !modelAvailable || codeBlocked}
                      title="Send your message again as a new version, with its files; photos already looked at aren't analysed again" onClick={() => retryReply(item)}><RefreshCw size={14} aria-hidden="true" />Retry</button>
                  </div>}
                  {item.content && !streaming && <div className="reply-actions">
                    <IconButton label={speaking === item.id ? "Stop reading" : "Read aloud"} disabled={!speechAvailable && !voiceInfo?.available} aria-pressed={speaking === item.id} onClick={() => readAloud(item.id, item.content)}><Volume2 size={16} /></IconButton>
                  </div>}
                </div>
              </article>;
            })}
          </div>}
        <div ref={bottom} />
      </div>
      {!welcome && !loadingChat && detail && <ThreadNav scroller={scroller} atBottom={atBottom} onJump={jumpTo} onLatest={jumpToLatest}
        items={detail.messages.filter(item => item.role === "user").map(item => ({ id: item.id, text: item.content, time: new Date(item.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }))} />}
      </div>
      <div className="composer-wrap">
        <div className={`composer-frame ${replyRunning ? "working" : ""}`}>
        <span className="composer-glow" aria-hidden="true" />
        <form className={`composer ${listening ? "listening" : ""}`} onSubmit={send}
          onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
          onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); void upload(event.dataTransfer.files); } }}>
          {composerFileCount > FILE_LIST_COLLAPSE && <div className="pending-files"><button type="button" className="file-summary" aria-expanded={composerFilesOpen} onClick={() => toggleFileList("composer")}>
            {uploading ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <ImageIcon size={16} aria-hidden="true" />}
            <span>{filesSummary(composerFileCount, composerPending.filter(file => file.uploadComplete !== 0).length, composerPending.every(file => isImageFile(file)) && composerTransfers.every(item => item.image),
              composerTransfers.filter(item => item.error).length + composerPending.filter(file => file.processingStatus === "failed").length)}</span>
            <small>{composerFilesOpen ? "Hide" : "Show all"}</small></button></div>}
          {composerFilesOpen && composerTransfers.length > 0 && <div className="pending-files" aria-label="File transfers">{composerTransfers.map(transfer => <div className="file-chip transfer" key={transfer.id} data-active={transfer.active}>
            {transfer.active ? <LoaderCircle className="spin" size={16} /> : <FileText size={16} />}
            <span>{transfer.name}<small>{transfer.error || (transfer.active ? `${Math.round(transfer.progress * 100)}% uploaded` : "Waiting to upload")}</small>
              <progress aria-label={`Upload progress for ${transfer.name}`} max={1} value={transfer.progress} /></span>
            <IconButton label={`Remove transfer ${transfer.name}`} onClick={() => removeTransfer(transfer)}><X size={16} /></IconButton>
          </div>)}</div>}
          {composerFilesOpen && composerPending.length > 0 && <div className="pending-files">{composerPending.map(file => {
            const status = file.processingStatus || "ready";
            const running = ["queued", "processing"].includes(status);
            return <div className={`file-chip file-job ${status}`} title={`${file.notes} ${file.characters.toLocaleString()} characters.`} key={file.id}>
              {running ? <LoaderCircle className="spin" size={16} /> : <FileText size={16} />}
              <span>{file.name}<small>{formatSize(file.size)} · {file.missing ? "Missing from the media folder" : file.processingStage || status}{file.processingProgress && running ? ` · ${Math.round(file.processingProgress * 100)}%` : ""}{file.frameCount ? ` · ${file.frameCount} ${file.mimeType === "application/zip" ? file.frameCount === 1 ? "image" : "images" : file.frameCount === 1 ? "frame" : "frames"}` : ""}</small>{file.processingError && <small className="file-error">{file.processingError}</small>}</span>
              <IconButton label={`Preview extracted text for ${file.name}`} disabled={status !== "ready"} onClick={() => void previewFile(file)}><Eye size={16} /></IconButton>
              {file.uploadComplete !== 0 && !file.missing && <a className="icon-button" aria-label={`Download original ${file.name}`} href={`/api/chats/${file.chatId}/files/${file.id}`}><ArrowDown size={16} /></a>}
              {file.missing && <IconButton label={`Rescan the media folder for ${file.name}`} disabled={rescanning} onClick={() => void rescanMedia(file.chatId)}><RefreshCw size={16} /></IconButton>}
              {(running || status === "uploading") && <IconButton label={`Cancel processing ${file.name}`} onClick={() => void controlFile(file, "cancel")}><Square size={16} /></IconButton>}
              {file.uploadComplete !== 0 && ["failed", "cancelled"].includes(status) && <IconButton label={`Retry processing ${file.name}`} onClick={() => void controlFile(file, "retry")}><RefreshCw size={16} /></IconButton>}
              <IconButton label={`Remove ${file.name}`} disabled={switching || demoLoading} onClick={() => void removeFile(file)}><X size={16} /></IconButton>
            </div>;
          })}</div>}
          {(uploading || pending.some(file => file.processingStatus && file.processingStatus !== "ready")) && <p className="file-guidance">{researchMode
            ? "Deep research needs its files in first: wait for them, or choose Send text only to leave them for later."
            : "You can send now: the reply waits for files still uploading or processing and starts by itself once they're in (keep this page open while they upload). Send text only leaves them for later."}</p>}
          {extraImageRequests > 0 && <p className="file-guidance" role="status">These images/frames need up to {extraImageRequests} additional Copilot {extraImageRequests === 1 ? "request" : "requests"} with this model, using extra quota. Each is analyzed separately at its supplied detail; one reply combines the results. Analyses are saved for later turns.</p>}
          <label className="sr-only" htmlFor="message">Message</label>
          <textarea id="message" ref={composer} rows={1} placeholder={listening ? "Listening" : codeChat ? "Describe a change, a fix or an app to build" : researchMode ? "What should I research?" : "Ask Model Chat"} value={draft}
            onChange={event => { draftRef.current = event.target.value; setDraft(event.target.value); setDraftState("saving"); prewarmReply(event.target.value); }} maxLength={LIMITS.inputCharacters} disabled={composeLocked}
            onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
            onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void upload(event.clipboardData.files); } }} />
          {interim && <div className="interim" aria-live="polite">{interim}</div>}
          {dictating && <div className="dictation-bar">
            {dictating.phase === "recording" ? <span ref={dictationLevel} className="dictation-level" aria-hidden="true"><span /></span> : <LoaderCircle className="spin" size={14} aria-hidden="true" />}
            <span className="dictation-text" role="status">{dictating.phase === "starting" ? "Starting the microphone\u2026" : dictating.phase === "recording" ? "Listening\u2026 pause or tap Stop" : "Writing out what you said\u2026"}</span>
            {dictating.phase === "recording" && <span className="dictation-time" aria-hidden="true">{`${Math.floor(dictationSeconds / 60)}:${String(dictationSeconds % 60).padStart(2, "0")}`}</span>}
            {dictating.phase !== "transcribing" && <button type="button" className="text-button" onClick={() => localDictation.current?.stop("user")}>Stop</button>}
            <IconButton label="Cancel dictation" onClick={stopDictation}><X size={14} /></IconButton>
          </div>}
          <div className="composer-tools">
            <div className="tool-group">
              <input type="file" accept={FILE_ACCEPT} multiple ref={fileInput} className="sr-only" tabIndex={-1} onChange={event => void upload(event.target.files)} />
              {codeChat ? <button type="button" className="project-chip" title={`${detail!.chat.projectPath}. Open the workspace panel.`} onClick={() => setCodePanel(tab => tab ? null : "changes")}><FolderOpen size={16} /><span>{folderName(detail!.chat.projectPath)}</span></button>
                : <button type="button" className="icon-button tool" aria-label="Attach files" title="Attach files. You can also drop files here or paste images; Send includes all of them." onClick={() => fileInput.current?.click()} disabled={uploadLocked}>{uploading ? <LoaderCircle className="spin" size={18} /> : <Plus size={20} />}</button>}
              <button type="button" className={`icon-button tool ${listening || dictating ? "active" : ""}`} aria-label={listening || dictating ? "Stop dictation" : "Dictate"} disabled={composeLocked || !dictationEngine}
                title={!dictationEngine ? "Dictation unavailable in this browser; text chat works." : listening || dictating ? "Stop dictation"
                  : dictationEngine === "local" ? "Dictate: your speech becomes text on Model Chat's computer" : "Dictate with your browser's speech service"}
                onClick={() => {
                  if (dictating) localDictation.current?.stop("user");
                  else if (listening) { dictationStopped.current = true; recognition.current?.stop(); }
                  else if (dictationEngine === "local") startLocalDictation();
                  else startDictation();
                }}><Mic size={18} /></button>
              {webInfo?.enabled && !codeChat && <span className="web-chip" title="Web search is on: the model can search the web for current information and cite its sources.">
                <Globe size={14} aria-hidden="true" /><span>Web</span></span>}
              {researchAvailable && <button type="button" className="research-chip" aria-pressed={researchMode} disabled={composeLocked}
                title={researchMode ? "Deep research is on for this message: you'll review a plan, then it searches, reads full pages and writes a cited report in the background." : "Deep research: plan, search, read full pages and write a cited report. Runs in the background; you review the plan first."}
                onClick={() => { setResearch(value => !value); composer.current?.focus(); }}><Telescope size={14} aria-hidden="true" /><span>Deep research</span></button>}
              {browserAvailable && <span className="browser-chip-group">
                <button type="button" className="research-chip browser-chip" aria-pressed={browserOn} disabled={composeLocked}
                  title={!browserInfo?.available ? browserInfo?.reason || "The browser isn't available." : browserOn ? "Browser is on: the model can use your own browser on the host (open sites, click, type). Your input in the live view takes over." : "Let the model use a browser for this account (for example a site you sign in to, such as Figma)."}
                  onClick={() => { const on = !browserMode; setBrowserMode(on); if (on) setBrowserPanel(true); composer.current?.focus(); }}><AppWindow size={14} aria-hidden="true" /><span>Browser</span></button>
                {browserOn && !browserPanel && <button type="button" className="icon-button tool" aria-label="Show the browser" title="Show the live browser" onClick={() => setBrowserPanel(true)}><PanelRight size={16} /></button>}
              </span>}
              {codeReady && <div className="mode-switch" role="group" aria-label="Mode">
                <button type="button" aria-pressed={!codeChat} disabled={composeLocked} title="Ordinary chat: no access to this computer" onClick={() => { if (codeChat) void newChat(); }}>Chat</button>
                <button type="button" aria-pressed={codeChat} disabled={composeLocked} title="Work on a project folder on this computer, with your approval for each command and change" onClick={() => { if (!codeChat) void chooseCode(); }}>Code</button>
              </div>}
              {(uploading || pending.length > readyPending.length) && <span className="upload-status">{uploading ? `${composerTransfers.filter(item => item.active).length} uploading` : `${readyPending.length} of ${pending.length} ready`}</span>}
              {uploading && <button type="button" className="text-button" onClick={() => {
                for (const item of composerTransfers) removeTransfer(item);
                setNotice("Upload stopped. Files that had already arrived stay attached.");
              }}>Cancel upload</button>}
              {(pending.length > readyPending.length || composerTransfers.length > 0) && <button type="button" className="text-button" disabled={!draft.trim() || sendLocked || !modelAvailable} onClick={() => void send(undefined, true)}>Send text only</button>}
            </div>
            <div className="send-group">{draft.length > LIMITS.inputCharacters * 0.9 && <small>{draft.length.toLocaleString()}/{LIMITS.inputCharacters.toLocaleString()}</small>}
              <ModelPicker models={models} value={selectedModel} thinking={thinking} loading={modelLoading} disabled={composeLocked || modelLoading || !models.length}
                onModel={id => { setSelectedModel(id); setDraftState("saving"); }} onThinking={level => { setThinking(level); setDraftState("saving"); }} />
              {voiceAvailable && <button type="button" className="voice-button" aria-label="Voice chat" aria-disabled={voiceBlock ? true : undefined} onClick={openVoice}
                title={voiceBlock?.text ?? "Voice chat: talk with the model and hear its answers"}><AudioLines size={18} /></button>}
              {busy || remoteBusy || researchActive ? <button type="button" className="send-button stop" aria-label={researchActive ? "Stop research" : "Stop reply"} title={researchActive ? "Stop the research run. Pages read so far stay in its details." : "Stop the reply; partial text is kept. You can keep writing meanwhile."} onClick={() => void stop()}><Square size={14} fill="currentColor" /></button> :
                <button type="submit" className="send-button" aria-label={researchMode ? "Plan research" : "Send message"} title={researchMode ? "Draft a research plan (Enter). You review it before research starts." : "Send (Enter). Shift + Enter adds a new line."} disabled={!draft.trim() || sendLocked || !modelAvailable || codeBlocked}><ArrowUp size={18} /></button>}
            </div>
          </div>
        </form>
        </div>
        {welcome && codeChat && !codeBlocked && <div className="suggestions">
          <button title="A small page with a live preview" onClick={() => suggest("Create a small web page with a counter button. Start it on 127.0.0.1 in the background and tell me the URL so I can preview it.")}><Code2 size={16} /><span>Build a small web app</span></button>
          <button title="The model reads the folder and summarises it" onClick={() => suggest("Explain what this project contains and how to build and run it.")}><FileText size={16} /><span>Explain this project</span></button>
        </div>}
        {welcome && !codeChat && pending.length === 0 && <div className="suggestions">
          <button title="The model starts by asking you one question" onClick={() => suggest("Help me think through an idea. Ask me one useful question to get started.")}><MessageSquare size={16} /><span>Think something through</span></button>
          <button title="CSV, PDF, Word, Excel, web pages, ZIP archives, images or recordings" onClick={() => fileInput.current?.click()} disabled={uploadLocked}><FileText size={16} /><span>Explore a document</span></button>
          <button title="The model asks what you want to say first" onClick={() => suggest("Help me write something clear and concise. Ask what I want to communicate.")}><Pencil size={16} /><span>Write something</span></button>
          {sandboxInfo?.ready && <button title="PDF, chart, GIF or MP4, Word, Excel or PowerPoint" onClick={() => suggest("Create a one-page PDF report and a matching bar-chart PNG for these sample figures: Q1 = 12, Q2 = 18, Q3 = 15, Q4 = 22. Include a short summary in the PDF.")}><Code2 size={16} /><span>Make a file</span></button>}
        </div>}
        <div className="composer-caption">
          {draftState === "error" ? <span className="caption-warning" role="status">Draft not saved, retry before leaving</span> : <span className="sr-only" role="status">{draftState === "saving" ? "Saving draft…" : "Draft saved"}</span>}
          {codeBlocked && <span className="caption-warning">{codeStatus?.reason || "Coding mode isn't available here."}</span>}
        </div>
      </div>
    </main>
    {codeChat && codePanel && detail && <CodePanel chatId={detail.chat.id} project={detail.chat.projectPath || ""} events={detail.codeEvents || []} live={Boolean(detail.codeLive) || replyRunning}
      tab={codePanel} appPort={codeStatus?.localUrl.split(":").pop() || "3210"} remote={codeStatus?.via === "tunnel"} api={api} onTab={setCodePanel} onClose={() => setCodePanel(null)}
      onChanged={() => void refreshChat(detail.chat.id).catch(report)} onError={report} />}
    {browserPanel && browserAvailable && <BrowserPanel key={user.id} api={api} subject={user.id} onClose={() => setBrowserPanel(false)} onError={report}
      replyRunning={busy || remoteBusy} onStopReply={() => void stop()} />}
    {voiceAudio && voiceAvailable && voiceInfo && <VoiceMode key={user.id} audio={voiceAudio} status={voiceInfo} api={api} openStream={voiceStream} ensureChat={ensureChat}
      refreshChat={refreshChat} models={models} model={selectedModel} thinking={thinkingLevel ?? null} onModel={id => { setSelectedModel(id); setDraftState("saving"); }}
      onClose={() => setVoiceAudio(null)} onError={report} lastAnswer={lastAnswer(detail)} speakHidden={voiceSpeakHidden} />}
    {projectPicker && <Dialog title="Open a project" onClose={() => setProjectPicker(false)}>
      <ProjectPicker api={api} root={codeStatus?.projectsRoot || null} platform={codeStatus?.platform} onOpen={openCodeChat} />
    </Dialog>}
    {settings && <Dialog title="Account & connection" onClose={() => setSettings(false)}>
      <div className="settings-account"><span className="avatar">{user.name.slice(0, 1).toUpperCase()}</span><div><strong>{user.name}</strong><p>{user.email}</p></div></div>
      <div className="settings-section"><h3>{theme === "light" ? <Sun size={16} /> : <Moon size={16} />} Appearance</h3>
        <div className="theme-switch" role="group" aria-label="Theme">
          <button type="button" aria-pressed={theme === "dark"} onClick={() => chooseTheme("dark")}><Moon size={14} aria-hidden="true" />Dark</button>
          <button type="button" aria-pressed={theme === "light"} onClick={() => chooseTheme("light")}><Sun size={14} aria-hidden="true" />Light</button>
        </div>
        <p>Dark is the default. Your choice is saved in this browser only. The lamp-light effect on the sign-in and new-chat screens stays still if your device asks for reduced motion, and on phones.</p>
      </div>
      <div className="settings-section"><h3><ShieldCheck size={16} /> {access.tunnelMode ? "Temporary remote access" : "Personal, local-only"}</h3><p>{access.tunnelMode ? "A temporary Cloudflare HTTPS tunnel is active. Anyone with the link can create an email/password account without OTP. This link uses the app's password login, not Cloudflare Access. Cloudflare relays the traffic. Stop the tunnel when finished." : "This app listens on 127.0.0.1 only. Use only the app's explicit temporary-tunnel mode for remote access; do not otherwise expose it through a proxy, LAN or the internet."} App accounts have separate histories and files, but all use the host owner&apos;s Copilot account and usage limits.</p><p>Histories stay in this app&apos;s local SQLite database, and original files (uploads and everything generated) in the host&apos;s <strong>Model Chat Media</strong> folder, one folder per chat. If the host owner moves or deletes a file there, its chat shows it as missing, with a rescan that finds moved files. Prompts, chat context, extracted file text and web searches go to GitHub Copilot when you send. These are not end-to-end encrypted; people with access to your Windows account or backups can read local data.</p><p>Models can make mistakes. Check important answers.</p></div>
      <div className="settings-section"><h3><span className={`status-dot ${connectionError ? "offline" : ""}`} /> Copilot connection</h3><p>{connectionError || `${models.length} models discovered from the Copilot SDK. Availability may differ from the desktop app and can change with your plan.`}</p><p>Already signed-in CLI credentials are reused through supported SDK authentication. If sign-in is needed, run this from the app folder:</p><code className="command">npm run copilot:login</code><button className="secondary-button" onClick={() => void refreshModels()} disabled={modelLoading}><RefreshCw size={16} /> Refresh connection</button></div>
      <div className="settings-section"><h3><FileText size={16} /> Files and model context</h3>
        <p>Select multiple supported files together, add another selection, drag files onto the composer or paste images. Three files can transfer concurrently per account, six across the app. Each shows progress and can be removed. Processing continues in the background.</p>
        <p>Send includes every attached file, not just the first four. Unfinished or failed attachments must finish or be retried/removed; Send text only explicitly leaves attachments for later. Full extracted text is retained and indexed. Requests use labeled excerpts within a shared context budget adjusted for conversation history, rather than silently dropping files.</p>
        <p>If current images or video frames exceed the model&apos;s per-request image allowance, additional real Copilot requests analyze the overflow at the supplied pixel detail. They use extra quota; one final reply combines the results. Completed per-image analyses are saved. Earlier images are represented by these saved analyses or prior conversation, not claimed to be freshly re-viewed. Reattach an original if a later question needs a fresh pixel inspection. Descriptions can miss details; originals remain available.</p>
        <p>TXT, Markdown, CSV, JSON, LOG, YAML/XML, saved web pages (HTML: readable text and links; scripts never run), selectable-text PDF, DOCX, XLSX, PNG/JPEG/WebP/static GIF, the listed audio/video formats, and ZIP archives (each supported file inside is read as if uploaded separately, with a contents list of what was and wasn&apos;t read; archives inside the ZIP aren&apos;t opened) are supported. There is no preset total file-size or storage quota; disk reserves and decoder safeguards still apply. Photos up to 268 megapixels and 65,535 pixels per side are accepted, including 200 MP phone photos and wide panoramas; the model gets an upright copy at most 2048 pixels on its longest side, and the original is kept. Files that claim far more pixels than their size could hold are rejected as unsafe. Video frames are sampled from videos up to 8K. No scanned-PDF OCR, macros or executable uploads. Context and model output remain finite; original files and saved prompts are not truncated.</p>
        <p>Download originals from message chips. X removes unsent files; deleting a chat removes its files and saved image analyses. Histories and drafts survive user/chat switches. Up to 100 chats and 100 turns per chat remain.</p>
      </div>
      <div className="settings-section"><h3><Layers size={16} /> Long chats, edits and navigation</h3>
          <p><strong>Edit</strong> a message you sent with its pencil (shown on hover, always on touch screens), then Send: you get a new reply from that point with the current model and thinking level. Earlier versions and the replies after them stay saved; switch with ‹ 2 / 3 ›. The model only sees the version shown. In coding chats, files changed by later turns aren&apos;t rolled back.</p>
          <p><strong>Long chats keep working.</strong> Each request can use the chosen model&apos;s whole context window. When a chat outgrows it, older messages are summarised by the cheapest available model (one extra request), saved and reused, while the latest messages and passages that match your question go in full; those replies say &ldquo;Earlier messages summarised&rdquo;. The full history stays here. A message can be up to {LIMITS.inputCharacters.toLocaleString()} characters.</p>
          <p><strong>Find your way:</strong> the marks along the right edge are your messages. Hover for a preview, click to jump; Alt+↑ and Alt+↓ step between them and &ldquo;Latest&rdquo; returns to the end. On a phone, the list button shows them all.</p>
          <p>Replies in different chats run at the same time, so you can start a new chat while another answers. Each chat answers one message at a time. Only if this computer is short of memory does a reply wait to start; it starts by itself, and Stop cancels it.</p>
        </div>        <div className="settings-section"><h3><Code2 size={16} /> Code runner</h3><p>{sandboxInfo?.message || "Checking the code runner..."}</p>{sandboxInfo?.ready && <><p>Ask for a PDF report, chart, GIF/MP4 animation, or Word/Excel/PowerPoint file. The model writes Python that runs in a disposable Linux sandbox on this computer (WSL). Each run has <strong>no internet or network access</strong>, cannot install packages, cannot see Windows, other chats or other users, and is deleted afterwards. Only files from this chat that the model selects are copied in.{sandboxInfo.limits && <> Limits per run: about {sandboxInfo.limits.wallSeconds} seconds, {sandboxInfo.limits.cpus} CPUs, {Math.round(sandboxInfo.limits.memoryBytes / 1024 ** 3)} GB memory, {Math.round(sandboxInfo.limits.workBytes / 1024 ** 2)} MB scratch space and {sandboxInfo.limits.outputFiles} output files; up to 8 runs per reply.</>}</p><p>Available libraries: {sandboxInfo.libraries.join(", ")}. Only the host owner can add libraries, using a command on this computer; they cannot be installed from chat.</p><p>Results are attached to the reply. Images (PNG, JPEG, GIF, WebP, SVG, BMP, TIFF and AVIF) appear in the conversation: tap or click one to see it full screen, and use its download button for the original file. SVG and the less common formats are shown as a drawn copy, so an SVG never runs code here. Other image types show a placeholder with a download. MP4/WebM videos play in the reply, PDFs open in a preview, and other files such as HTML or Word documents are downloads. Generated code can be wrong; check important results. Runs use the host owner&apos;s Copilot quota like any message.</p></>}</div>
      {webInfo && <div className="settings-section"><h3><Globe size={16} /> Web search</h3><p>{webInfo.enabled
        ? "On for your chats. When a question needs current information, the model can search the web and cite its sources under the reply. Searches run on GitHub's servers through the host owner's Copilot account, not from this computer. Web results can be wrong or out of date; check important facts. The model sees search results, not whole pages, so it can't fully read a link you paste."
        : `Off for this account. ${webInfo.reason ?? ""} Replies use only the model's training and what you share.`}</p>
        {actor?.appRole === "superuser" && !acting && <p>Who can use it: {webInfo.scope === "everyone" ? "every account" : webInfo.scope === "off" ? "nobody (turned off)" : "only your own chats"}. Change it on the host with <code>npm run web:search -- owner | everyone --yes | off</code>. It is never offered while acting as another user. Each use is recorded in the audit log, without the search text.</p>}
      </div>}
      {webInfo?.enabled && <div className="settings-section"><h3><ImageIcon size={16} /> Pictures</h3>
        <p>Ask for a picture and the model makes it with Copilot&apos;s image model; it appears in the reply, full screen on tap or click, with a download. To change it, say what to change, or attach your own PNG, JPEG or WebP photo and ask for an edit. Charts and diagrams are still drawn by the code runner from exact data. Each picture uses the host owner&apos;s Copilot AI credits, and the Copilot plan or its organization can turn image generation off; the model then says so.</p></div>}
      {webInfo?.enabled && <div className="settings-section"><h3><Telescope size={16} /> Deep research</h3>
        <p>Turn on <strong>Deep research</strong> in the message box for one message. The model drafts a plan for you to review or edit; after you start it, it searches the web, reads full pages and writes a long report with numbered citations and a sources list. It runs on the server, so you can close the tab or open other chats and come back to the result. Stop ends it.</p>
        <p>Each run uses up to 12 searches, 10 full pages, 45 model requests and 15 minutes, with your chosen model and thinking level (the plan uses at most Medium). Searches run on GitHub&apos;s servers; <strong>full pages are downloaded by this computer</strong> from public internet addresses only, never local or private ones, without cookies or saved sign-ins. Pages that need JavaScript, PDFs and sites blocked by this computer&apos;s network protection can&apos;t be read. Start, finish and counts are audited, without search text or page contents.</p>
      </div>}
      {browserInfo && !acting && <div className="settings-section"><h3><AppWindow size={16} /> Browser</h3>
        {browserInfo.available ? <>
          <p>Turn on <strong>Browser</strong> in the message box and the model can use a real Brave browser on the host computer: open sites, read pages, click, type, scroll, drag and take screenshots, for example in Figma after you sign in. The live view shows what it does. Click, tap or type in the live view at any time to take over (to sign in, for example); the model waits until you choose Hand back or send another message. Stop ends the reply and its browser actions.</p>
          <p>Your account has its own browser profile on the host, so sign-ins and history stay between visits and other accounts can&apos;t see them. It never uses the host owner&apos;s own Brave profile. It opens <strong>public internet sites only</strong>: never this computer, its local network or its work network. Google doesn&apos;t allow signing in to its accounts in an automated browser, so use a site&apos;s own email and password instead of &quot;Continue with Google&quot;. Passwords typed in the live view travel through this app (and the shared link&apos;s tunnel) to the host. Downloads during a reply are attached to it; others go to your Browser downloads folder on the host. Unused browsers close after 10 minutes. Starts, stops and visited domains are audited, never page contents, typed text or screenshots.</p>
          <button type="button" className="secondary-button" disabled={clearingBrowser} onClick={() => void clearBrowser()}>{clearingBrowser ? <LoaderCircle className="spin" size={16} /> : <Trash2 size={16} />} Clear browser data</button>
        </> : <p>{browserInfo.reason}</p>}
      </div>}
      {actor?.appRole === "superuser" && !acting && codeStatus && <div className="settings-section"><h3><FolderOpen size={16} /> Coding mode</h3><p>{codeStatus.available ? <>Available in this browser. Choose Code in the message box to work on a project folder{codeStatus.projectsRoot ? <> (new projects go in <code>{codeStatus.projectsRoot}</code>)</> : null}. The model uses this computer&apos;s own tools; every command, file change and web fetch waits for your approval, and Model Chat&apos;s data, .env files and credentials are always blocked.</> : codeStatus.reason}</p><p>Only the superuser account can use it, never while acting as someone else. {codeStatus.remoteEnabled ? "It also works through the shared link with your normal sign-in (remote coding is on); live previews still open only in a browser on this computer." : "It works only from a browser on this computer, not through the shared link."}</p></div>}
      {actor?.appRole === "superuser" && !acting && codeStatus && <div className="settings-section"><h3><ShieldCheck size={16} /> Two-step verification</h3><TwoFactorSettings status={codeStatus} api={api} onChanged={() => void api<CodingStatus>("/api/code/status").then(setCodeStatus).catch(report)} /></div>}
      <div className="settings-section"><h3><Mic size={16} /> Local audio/video processing</h3><p>{mediaInfo?.message || "Checking local media configuration..."} {mediaInfo?.ready && <>Whisper model: {mediaInfo.model}, running on this computer&apos;s CPU.</>}</p><p>MP3, WAV, M4A, AAC, FLAC, OGG, OPUS, MP4, MOV, WEBM, MKV and AVI are accepted when their streams are decodable. Speech becomes a machine transcript; video also supplies up to four still frames. Copilot receives those extracted inputs when you press Send, not native audio/video. Transcription can be imperfect, and unsampled visual events may be missed.</p><p>One recording and one document can process at a time; others wait in a durable queue. No media-duration or overall-processing deadline is imposed. Long recordings are decoded/transcribed in bounded-memory windows, and processing may take a long time. Closing the browser does not discard accepted uploads. Interrupted jobs resume from the beginning after a server restart. Administrator-created delegated jobs stop if that administrator loses access or signs out. Transcription uses installed local packages/cached weights, without a speech API key. Public-link uploads pass through Cloudflare.</p></div>
      <div className="settings-section"><h3><ShieldCheck size={16} /> Administrator access</h3><p>The app superuser can view users&apos; chat sessions and files and act as a user to send messages or modify chats. An audit log records the real actor, effective user, action, object IDs, time and outcome—not prompt/file contents or credentials. {acting && <>You are still signed in as {actor?.email}; signing out ends that real login session.</>}</p></div>
      <div className="settings-section"><h3><Mic size={16} /> Voice and passwords</h3><p>{dictationEngine === "local" ? <>Dictate (the microphone by the message box) writes out what you say on the host computer, in English or Hindi, and puts it at the cursor for you to review: no browser speech service, and no recording is kept. It stops when you tap Stop, after 1.5 seconds of silence, or after {DICTATION_MAX_MS / 1000} seconds.</> : <>Dictation uses browser speech recognition, not a realtime audio model. Your browser may send microphone audio to its speech provider.</>} {voiceInfo?.available ? <>Read aloud uses the host computer&apos;s own voices (below), not an online service.</> : <>Read-aloud uses your browser&apos;s voices, which may also use an online service.</>} Text works without either feature.</p>{voiceInfo?.available && <ReadAloudVoice status={voiceInfo} />}{voiceInfo?.available && <p><strong>Voice chat</strong> (the sound-wave button beside Send) is different: your speech becomes text on the host computer and only that text goes to the chat&apos;s Copilot model, which answers out loud with voices that also run on the host. Talk to interrupt. No recording is kept; spoken turns are saved in the chat like typed ones, marked with a microphone. With the camera or screen sharing on, a picture taken when you finish speaking goes with your words (models that can see images only).</p>}<p>No email verification, password reset, or recovery service is configured. Use a unique password and keep a local backup. A temporary shared preview is not production hosting.</p></div>
      <button className="secondary-button logout" onClick={() => void logout()} disabled={uploading || demoLoading}><LogOut size={16} /> Sign out{busy ? " and stop reply" : ""}</button>
    </Dialog>}
    {rename && <Dialog title="Rename conversation" onClose={() => setRename(null)}><form onSubmit={saveTitle}><label className="field-label" htmlFor="chat-title">Conversation name</label><input autoFocus id="chat-title" maxLength={80} required value={editingTitle} onChange={event => setEditingTitle(event.target.value)} /><div className="dialog-actions"><button type="button" className="secondary-button" onClick={() => setRename(null)}>Cancel</button><button className="primary-button" disabled={!editingTitle.trim()}>Save name</button></div></form></Dialog>}
    {deleteChat && <Dialog title="Delete this conversation?" onClose={() => setDeleteChat(null)}><p><strong>{deleteChat.title}</strong> and its messages will be removed from this app. This cannot be undone. Its files stay on the host, in the Model Chat Media folder under Deleted chats. Existing backups are not erased.</p><div className="dialog-actions"><button className="secondary-button" onClick={() => setDeleteChat(null)}>Keep it</button><button className="danger-button" onClick={() => void confirmDelete()}>Delete conversation</button></div></Dialog>}
    {voiceDialog && <Dialog title="A quick note about dictation" onClose={() => setVoiceDialog(false)}><p>Your browser may send audio to its speech-recognition service. Dictation is not processed locally by this app or by the selected chat model. Review and edit the transcript before sending.</p><div className="dialog-actions"><button className="secondary-button" onClick={() => setVoiceDialog(false)}>Keep typing</button><button className="primary-button" onClick={() => { setVoiceConsent(true); setVoiceDialog(false); setNotice("Dictation enabled for this sign-in. Click Dictate to start the microphone."); }}>I understand</button></div></Dialog>}
    {navigation}
    {filePreview && <Dialog title={filePreview.name} onClose={() => setFilePreview(null)}><p>{filePreview.notes}</p><pre className="extracted-text">{filePreview.text}</pre><div className="dialog-actions"><button className="secondary-button" disabled={filePreview.cursor === 0} onClick={() => void previewFile(filePreview.file, Math.max(0, filePreview.cursor - 8))}>Previous text page</button><button className="secondary-button" disabled={filePreview.nextCursor === null} onClick={() => { if (filePreview.nextCursor !== null) void previewFile(filePreview.file, filePreview.nextCursor); }}>Next text page</button></div></Dialog>}
    {admin && actor?.appRole === "superuser" && !acting && <Dialog title="Users & audit" onClose={() => setAdmin(false)}><AdminPanel request={api} actorId={actor.id} busy={locked} onAct={actAs} /></Dialog>}
  </div>;
}

/**
 * Editing a sent message in place, like ChatGPT: Send adds a new version from this point (with the chat's current model and thinking level);
 * the old version and the replies after it stay saved and reachable with the ‹ › switcher.
 */
function EditBox({ text, files, keep, disabled, code, research, modelLabel, onChange, onCancel, onSend }: {
  text: string; files: Attachment[]; keep: string[]; disabled: boolean; code: boolean; research: boolean; modelLabel: string;
  onChange: (text: string, keep: string[]) => void; onCancel: () => void; onSend: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight + 2, Math.round(window.innerHeight * 0.5))}px`;
  }, [text]);
  useEffect(() => { const node = box.current; if (node) { node.focus(); node.setSelectionRange(node.value.length, node.value.length); } }, []);
  const kept = files.filter(file => keep.includes(file.id));
  const removed = files.length - kept.length;
  return <form className="edit-box" onSubmit={event => { event.preventDefault(); if (!disabled && text.trim()) onSend(); }}>
    <label className="sr-only" htmlFor="edit-message">Edit your message</label>
    <textarea id="edit-message" ref={box} value={text} maxLength={LIMITS.inputCharacters} onChange={event => onChange(event.target.value, keep)}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); onCancel(); }
        else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); if (!disabled && text.trim()) onSend(); }
      }} />
    {files.length > 0 && <div className="edit-files" aria-label="Attachments of this message">
      {kept.map(file => <span className="file-chip edit-file" key={file.id}><FileText size={14} /><span>{file.name}</span>
        <button type="button" className="icon-button" aria-label={`Remove ${file.name} from the new version`} onClick={() => onChange(text, keep.filter(id => id !== file.id))}><X size={14} /></button></span>)}
      {removed > 0 && <button type="button" className="text-button" onClick={() => onChange(text, files.map(file => file.id))}>Restore {removed} removed</button>}
    </div>}
    <p className="edit-note">{code
      ? <>Sends a new version from here and starts a fresh coding session with this branch&apos;s history. <strong>File changes made by later turns stay on disk; nothing is rolled back</strong>, and background processes from the old session stop.</>
      : research ? <>Sends a new deep research request from here: you&apos;ll review a new plan first. The earlier version and its report stay saved.</>
      : <>Sends a new version from here with {modelLabel}. The earlier version and the replies after it stay saved; switch between them with ‹ ›.</>}</p>
    <div className="edit-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
      <button type="submit" className="primary-button" disabled={disabled || !text.trim()} title={disabled ? "Wait for the current reply to finish, or stop it" : "Send (Enter)"}>Send</button>
    </div>
  </form>;
}
function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="dialog" aria-label={title} onCancel={onClose} onClick={event => { if (event.target === dialog.current) onClose(); }}>
    <div className="dialog-heading"><h2>{title}</h2><IconButton label="Close dialog" onClick={onClose}><X size={16} /></IconButton></div>
    {children}
  </dialog>;
}

function AuthScreen({ onSuccess, notice, access, onMenu }: { onSuccess: (account: AccountView) => void; notice: string; access: { registrationAllowed: boolean; tunnelMode: boolean }; onMenu: () => void }) {
  const [signup, setSignup] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // After a correct password on an account with two-step verification, the server waits for a code before creating a session.
  const [challenge, setChallenge] = useState<null | "totp" | "backup">(null);
  const [code, setCode] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (challenge) {
        await requestJson(`/api/auth/two-factor/${challenge === "totp" ? "verify-totp" : "verify-backup-code"}`, {
          method: "POST", body: JSON.stringify({ code: code.replace(/\s/g, "") }),
        });
      } else {
        const signedIn = await requestJson<{ twoFactorRedirect?: boolean }>(`/api/auth/${signup ? "sign-up" : "sign-in"}/email`, {
          method: "POST", body: JSON.stringify({ email: email.trim(), password }),
        });
        if (signedIn?.twoFactorRedirect) { setChallenge("totp"); setCode(""); setPassword(""); return; }
      }
      const result = await requestJson<AccountView>("/api/account");
      setPassword(""); setCode(""); setChallenge(null); onSuccess(result);
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  if (challenge) return <main className="auth-page">
    <LampLight restY={0.22} quiet=".auth-card" />
    <section className="auth-side auth-only">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-mobile-brand"><Brand /></div>
        <h2>Two-step verification</h2>
        <p>{challenge === "totp" ? "Enter the 6-digit code from your authenticator app." : "Enter one of your backup codes. Each one works once."}</p>
        {error && <div className="auth-error" role="alert">{error}</div>}
        <label htmlFor="code">{challenge === "totp" ? "Authentication code" : "Backup code"}</label>
        <input id="code" autoComplete="one-time-code" inputMode={challenge === "totp" ? "numeric" : "text"} autoFocus value={code} onChange={event => setCode(event.target.value)} required maxLength={32} placeholder={challenge === "totp" ? "123456" : "Backup code"} />
        <button className="primary-button auth-submit" disabled={busy || !code.trim()}>{busy ? <LoaderCircle className="spin" size={16} aria-label="Verifying" /> : "Verify"}</button>
        <div className="auth-toggle">
          <button type="button" onClick={() => { setChallenge(challenge === "totp" ? "backup" : "totp"); setCode(""); setError(""); }}>{challenge === "totp" ? "Use a backup code" : "Use your authenticator app"}</button>
          <button type="button" onClick={() => { setChallenge(null); setCode(""); setError(""); }}>Back to sign in</button>
        </div>
      </form>
    </section>
  </main>;
  return <main className="auth-page with-story">
    <LampLight restX={0.34} restY={0.24} quiet=".auth-card, .auth-story-body > h1, .auth-story-body > p" />
    <button className="menu-button auth-menu" type="button" onClick={onMenu}><Menu size={16} /><span>Menu</span></button>
    <section className="auth-story">
      <Brand />
      <div className="auth-story-body">
        <h1>Chat with Copilot models about your files</h1>
        <p>Ask in plain words, switch models mid-conversation, and get answers, charts and documents back. Chat history is stored on the host computer.</p>
        <BudgetPreview />
      </div>
      <span className="auth-local"><ShieldCheck size={16} /> Runs on the host&apos;s computer. Messages go to GitHub Copilot.</span>
    </section>
    <section className="auth-side">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-mobile-brand"><Brand /></div>
        <h2>{signup ? "Create an account" : "Sign in"}</h2>
        <p>{signup ? "Any email address works, including Gmail. No OTP or verification email." : "Use your Model Chat email and password. No OTP or verification email."}</p>
        {(error || notice) && <div className="auth-error" role="alert">{error || notice}</div>}
        <label htmlFor="email">Email</label><input id="email" type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required maxLength={254} placeholder="you@example.com" />
        <label htmlFor="password">Password</label><input id="password" type="password" autoComplete={signup ? "new-password" : "current-password"} value={password} onChange={event => setPassword(event.target.value)} required minLength={signup ? 12 : 1} maxLength={128} placeholder={signup ? "At least 12 characters" : "Your password"} />
        {signup && <small className="password-note">Use a unique password, not your Gmail password. This is not Google sign-in. No password recovery is configured.</small>}
        <button className="primary-button auth-submit" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} aria-label={signup ? "Creating account" : "Signing in"} /> : signup ? "Create account" : "Sign in"}</button>
        {access.registrationAllowed && <div className="auth-toggle">{signup ? "Already have an account?" : "No account yet?"}<button type="button" onClick={() => { setSignup(!signup); setError(""); setPassword(""); }}>{signup ? "Sign in" : "Create an account"}</button></div>}
        <div className="auth-boundary"><ShieldCheck size={16} /><span>{access.tunnelMode ? "Public signup is open. All model requests use the host owner's Copilot quota. Cloudflare relays traffic." : "Accounts are local to this app, not GitHub accounts. All share this machine's Copilot entitlement. Loopback access only."} Ordinary accounts have separate histories. The app superuser can view your chats and files and act as you; administrator actions are audited.</span></div>
      </form>
    </section>
  </main>;
}
