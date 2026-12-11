import { z } from "zod";
import { createHash } from "node:crypto";
import type { Tool } from "@github/copilot-sdk";
import { authFor } from "@/lib/auth";
import { getStore } from "@/lib/store";
import { AccessService, type AccessContext } from "@/lib/access";
import { AppError, errorResponse } from "@/lib/errors";
import { assertLocalRequest, clientKind, readBytes, readJson, requireAccess, routePattern } from "@/lib/http";
import { LIMITS, MESSAGE_BODY_BYTES } from "@/lib/contracts";
import { validateFileName } from "@/lib/files";
import { imageAccess, listModels, modelLevels, prepareSession, replyReasoningEffort, runCopilotReply, type PreparedSession, type ReplyInput, type ReplyRunner } from "@/lib/copilot";
import { IMAGE_EXTENSIONS, IMAGE_STAGE, imageFileName } from "@/lib/image-tool";
import { browserAvailability, openBrowser, type BrowserSession, type ReplyBinding } from "@/lib/browser/session";
import { browserInstruction, createBrowserTools } from "@/lib/browser/tools";
import { browserAudit, handleBrowserApi } from "@/lib/browser/routes";
import { INSTALL_BRAVE } from "@/lib/browser/brave";
import { prepareImageTurn, type TurnOptions } from "@/lib/image-turn";
import { chooseSummaryModel } from "@/lib/condense";
import { codeToolInstruction, createCodeTool, previewMatches } from "@/lib/code-tool";
import { SourceLog, createReaderTools, readerInstruction } from "@/lib/reader-tools";
import { sandboxConfig, sandboxStatus } from "@/lib/sandbox";
import { webSearchStatus } from "@/lib/web-search";
import { beginResearch, cancelResearch, researchAllowed, startResearch } from "@/lib/research";
import { THINKING_LEVELS, type ThinkingLevel } from "@/lib/thinking";
import { handleVoiceApi, VOICE_ACTING, type PrepareVoiceTurn, type SpeculateVoiceTurn } from "@/lib/voice/routes";
import { voiceSession, warmInBackground } from "@/lib/voice/session";
import { readAloud } from "@/lib/voice/read-aloud";
import { voiceAvailability } from "@/lib/voice/worker";
import { discardPrewarm, discardSessionPrewarms, prewarm, takePrewarmed, type PreparedReply, type ReplyPlan } from "@/lib/prewarm";
import { accepted, Speculation } from "@/lib/voice/speculation";
import { VOICE_STYLE } from "@/lib/voice/speech-text";
import { voiceTurn } from "@/lib/voice/turn";
import { createChatStream, followReply, stopReply, stopSessionReplies, hasSessionReply, type FileWait, type StreamSecurity } from "@/lib/stream";
import { isImageName } from "@/lib/file-wait";
import { disposeCodeChat, handleCodeApi, handleCodeMessage } from "@/lib/coding/routes";
import { hasCodeSession } from "@/lib/coding/agent";
import { tunnelMode } from "@/lib/config";
import { signupSchema } from "@/lib/signup";
import { DEMO_IDS } from "@/lib/demos";
import { createDemoChat } from "@/lib/demo-storage";
import { mediaStatus } from "@/lib/media";
import { UploadStore } from "@/lib/upload-store";
import { receiveUpload, rejectExecutableHeader, requireDiskCapacity, UPLOAD_PART_BYTES } from "@/lib/upload-io";
import { startFileJobs } from "@/lib/file-jobs";
import { displayImage, RENDER_MAX_BYTES, RENDERED_IMAGE_TYPES } from "@/lib/image-render";
import { stableLinkConfig } from "@/lib/stable-link.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const parsingState = globalThis as typeof globalThis & { modelChatTransfers?: Map<string, number> };
const parsing = parsingState.modelChatTransfers ||= new Map();
/** Most files one request can start at once (a selection of photos, for example). */
const START_BATCH = 200;
/** Most files one message can carry (sent with it, or kept by a new version of it). */
const MESSAGE_FILES = 2000;
type StartedBatch = { fileIds: (string | null)[]; errors: (string | null)[]; partBytes: number };
/**
 * Batches of files being started, by the page's batch id, so the same start arriving twice at once is handled once. A start repeated
 * later (its answer was lost; the page tried again, perhaps much later) finds its files by the batch id saved with them.
 */
const startState = globalThis as typeof globalThis & { modelChatStarts?: Map<string, Promise<StartedBatch>> };
const startingBatches = startState.modelChatStarts ||= new Map();
function transferSlot(userId: string) {
  if ((parsing.get(userId) || 0) >= LIMITS.transfersPerUser || [...parsing.values()].reduce((sum, value) => sum + value, 0) >= LIMITS.transfersPerApp) {
    throw new AppError(429, "All file-transfer slots are busy. This upload can retry shortly.");
  }
  parsing.set(userId, (parsing.get(userId) || 0) + 1);
  return () => { const remaining = (parsing.get(userId) || 1) - 1; if (remaining) parsing.set(userId, remaining); else parsing.delete(userId); };
}
type RouteContext = { params: Promise<{ segments: string[] }> };
const accountId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const draftSchema = z.object({
  chatId: z.uuid().optional(), draft: z.string().max(LIMITS.inputCharacters), model: z.string().max(128).optional(), thinking: z.enum(THINKING_LEVELS).optional(),
}).strict();
const pagination = z.coerce.number().int().min(0).max(100_000);
/** A camera or screen frame of up to about 3 MB (base64). */
const VOICE_FRAME_BASE64 = 4_000_000;
type ReplyRequest = { content: string; model: string; thinking?: ThinkingLevel; fileIds: string[]; browser: boolean; editOf?: string; keepFileIds: string[] };
/** Runs an action with side effects now, or (a reply started speculatively in voice mode) once its turn adopts the reply. */
const later = (input: ReplyInput, action: () => void) => input.defer ? input.defer(action) : action();
/** A voice reply's tool runs only once its turn has adopted the reply (at once for an ordinary one); see Speculation. */
function afterAcceptance(tool: Tool, input: () => ReplyInput): Tool {
  const handler = tool.handler;
  if (!handler) return tool;
  return { ...tool, handler: async (...args: Parameters<NonNullable<Tool["handler"]>>) => { await accepted(input()); return handler(...args); } } as Tool;
}
type ModelInfo = Awaited<ReturnType<typeof listModels>>[number];
/** What a session started early must match: the chat, model, thinking level and web search. */
const planKey = (chatId: string, model: string, thinking: ThinkingLevel | undefined, web: boolean) => JSON.stringify([chatId, model, thinking ?? null, web]);

async function handle(request: Request, routeContext: RouteContext): Promise<Response> {
  let access: AccessContext | null = null;
  let security: AccessService | undefined;
  let category = "request";
  let route: string[] = [];
  try {
    assertLocalRequest(request);
    const { segments: s } = await routeContext.params;
    route = s;
    const method = request.method;
    category = s[0] === "admin" ? "admin.request" : s[0] === "auth" ? "account.request" : "workspace.request";
    if (s.length === 1 && s[0] === "health" && method === "GET") return Response.json({ ok: true });
    // The shareable GitHub Pages address, where the app can be installed on a phone (the tunnel address changes, so it can't).
    if (s.length === 1 && s[0] === "access" && method === "GET") {
      let installAddress: string | null = null;
      try { installAddress = stableLinkConfig()?.address ?? null; } catch { /* Misconfigured: no install guidance. */ }
      return Response.json({ registrationAllowed: true, tunnelMode, installAddress });
    }
    const store = getStore();
    const uploads = new UploadStore(store);
    security = new AccessService(store);
    if (s[0] === "auth") {
      const endpoint = s.slice(1).join("/");
      const auth = await authFor(request);
      const session = await auth.api.getSession({ headers: request.headers });
      if (session) access = security.resolve(session.user.id, session.session.id, endpoint === "sign-out");
      if (access?.delegationId && !["sign-out", "get-session"].includes(endpoint)) {
        security.record(access, "account.security", null, "denied", "acting_security_change", true);
        throw new AppError(403, "Return to your own workspace before changing authentication.");
      }
      const twoFactorManage = ["two-factor/enable", "two-factor/disable"].includes(endpoint);
      if (!((method === "POST" && ["sign-up/email", "sign-in/email", "sign-out", "two-factor/verify-totp", "two-factor/verify-backup-code"].includes(endpoint)) ||
          (method === "POST" && twoFactorManage) ||
          (method === "GET" && endpoint === "get-session"))) throw new AppError(404, "Endpoint not found.");
      // Only the superuser manages the optional two-step verification; verifying a code is part of anyone's sign-in once it's on.
      if (twoFactorManage && (!access || security.check(access).appRole !== "superuser")) {
        if (access) security.record(access, "account.two_factor", null, "denied", "not_superuser", true);
        throw new AppError(access ? 403 : 401, access ? "Only the superuser account uses two-step verification." : "Sign in first.");
      }
      if (method === "POST") {
        const body = endpoint === "sign-up/email"
          ? JSON.stringify(await readJson(request, signupSchema, 16 * 1024))
          : (await readBytes(request, 16 * 1024)).toString("utf8");
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        request = new Request(request.url, { method, headers, body });
      }
      const response = await auth.handler(request);
      if (response.ok && access && (twoFactorManage || (endpoint === "two-factor/verify-totp" && session))) {
        security.record(access, endpoint === "two-factor/enable" ? "account.two_factor.setup" : endpoint === "two-factor/disable" ? "account.two_factor.off" : "account.two_factor.on", access.actor.id, "allowed", null, true);
      }
      if (response.ok && session && endpoint === "sign-out") {
        if (access?.delegationId) security.record(access, "acting.stop", access.subject.id, "allowed", "logout", true);
        security.logout(session.user.id, session.session.id);
        stopSessionReplies(session.session.id);
        discardSessionPrewarms(session.session.id);
      }
      return response;
    }
    access = await requireAccess(request, s.length === 1 && s[0] === "account");
    const ctx = access;
    const guard = security;
    const user = ctx.subject;
    const run = <T,>(action: string, id: string | null, operation: () => T, created?: (result: T) => string | null) => guard.run(ctx, action, id, operation, created);
    const saveDraft = (input: z.infer<typeof draftSchema>) => run("draft.save", input.chatId ?? null, () => {
      if (!input.chatId && !input.draft) return null;
      const chat = input.chatId ? store.chat(user.id, input.chatId) : store.createChat(user.id);
      store.saveDraft(user.id, chat.id, input.draft, input.model, input.thinking);
      return store.chat(user.id, chat.id);
    }, chat => chat?.id ?? null);
    if (s.length === 1 && s[0] === "account" && method === "GET") {
      return Response.json(run("workspace.account", user.id, () => guard.account(ctx)));
    }
    if (s.length === 1 && s[0] === "media-status" && method === "GET") {
      return Response.json(run("media.status", null, () => mediaStatus()));
    }
    // Finds this account's files that were moved within the media folder, by their SHA-256.
    if (s.length === 2 && s[0] === "media" && s[1] === "rescan" && method === "POST") {
      run("media.rescan", user.id, () => undefined);
      return Response.json(await store.media.rescan(user.id));
    }
    if (s.length === 1 && s[0] === "sandbox-status" && method === "GET") {
      return Response.json(run("sandbox.status", null, () => sandboxStatus()));
    }
    if (s.length === 1 && s[0] === "web-status" && method === "GET") {
      return Response.json(webSearchStatus(ctx, guard));
    }
    if (s[0] === "admin") {
      if (s.length === 2 && s[1] === "acting" && method === "POST") {
        guard.requireAdmin(ctx);
        if (hasSessionReply(ctx.sessionId)) throw new AppError(409, "Stop the current reply before switching users.");
        const input = await readJson(request, z.object({ userId: accountId, chatId: z.uuid().optional(), previous: draftSchema.optional() }).strict(), MESSAGE_BODY_BYTES);
        return Response.json(store.db.transaction(() => {
          guard.check(ctx);
          if (input.previous) saveDraft(input.previous);
          const next = guard.start(ctx, input.userId);
          if (input.chatId) store.chat(next.subject.id, input.chatId);
          return { ...guard.account(next), chatId: input.chatId ?? store.listChats(next.subject.id)[0]?.id ?? null };
        })());
      }
      if (s.length === 2 && s[1] === "stop" && method === "POST") {
        guard.requireAdmin(ctx, true);
        if (hasSessionReply(ctx.sessionId)) throw new AppError(409, "Stop the current reply before returning to your workspace.");
        const input = await readJson(request, z.object({ previous: draftSchema.optional() }).strict(), MESSAGE_BODY_BYTES);
        return Response.json(store.db.transaction(() => {
          if (input.previous) saveDraft(input.previous);
          const next = guard.stop(ctx);
          return { ...guard.account(next), chatId: store.listChats(next.subject.id)[0]?.id ?? null };
        })());
      }
      guard.requireAdmin(ctx);
      const params = new URL(request.url).searchParams;
      const search = z.string().max(100).parse(params.get("q") || "");
      const offset = pagination.parse(params.get("offset") || 0);
      if (s.length === 2 && s[1] === "users" && method === "GET") return Response.json(guard.users(ctx, search, offset));
      if (s.length === 4 && s[1] === "users" && s[3] === "chats" && method === "GET") return Response.json(guard.userChats(ctx, accountId.parse(s[2]), search, offset));
      if (s.length === 2 && s[1] === "audit" && method === "GET") {
        const before = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(params.get("before") || Number.MAX_SAFE_INTEGER);
        return Response.json(guard.audit(ctx, before));
      }
      throw new AppError(404, "Admin endpoint not found.");
    }
    if (s.length === 1 && s[0] === "drafts" && method === "POST") return Response.json({ chat: saveDraft(await readJson(request, draftSchema, MESSAGE_BODY_BYTES)) });
    if (s.length === 1 && s[0] === "demos" && method === "POST") {
      const input = await readJson(request, z.object({
        demoId: z.enum(DEMO_IDS),
        previous: z.object({ chatId: z.uuid().optional(), draft: z.string().max(LIMITS.inputCharacters) }).strict().optional(),
      }).strict(), MESSAGE_BODY_BYTES);
      return Response.json(run("demo.create", null, () => createDemoChat(store, user.id, input.demoId, input.previous), result => result.detail.chat.id), { status: 201 });
    }
    if (s.length === 1 && s[0] === "models" && method === "GET") {
      const models = await listModels(new URL(request.url).searchParams.get("refresh") === "1");
      return Response.json(run("models.list", null, () => ({ models: models.map(m => ({ id: m.id, name: m.name, multiplier: m.billing?.multiplier, vision: Boolean(m.capabilities.supports.vision && m.capabilities.limits.vision), maxImages: m.capabilities.limits.vision?.max_prompt_images, levels: modelLevels(m) })), authenticated: true })));
    }
    if (s[0] === "code") return await handleCodeApi(request, s, ctx, guard, store);
    if (s[0] === "browser") return await handleBrowserApi(request, s, ctx, guard, store);
    const streamSecurity: StreamSecurity = {
      actorId: ctx.actor.id, sessionId: ctx.sessionId, check: () => { guard.check(ctx); },
      accepted: (userMessageId, assistantId) => {
        guard.record(ctx, "message.send", userMessageId, "allowed");
        guard.record(ctx, "message.begin", assistantId, "allowed");
      },
      finished: (messageId, status, lost) => guard.record(ctx, "message.finish", messageId, lost ? "denied" : status === "error" ? "error" : "allowed", lost ? "access_ended" : status),
    };
    // An edit is recorded with the version it replaces, on top of the usual send records.
    const editSecurity = (editOf?: string): StreamSecurity => !editOf ? streamSecurity : { ...streamSecurity, accepted: (userMessageId, assistantId) => {
      streamSecurity.accepted(userMessageId, assistantId);
      guard.record(ctx, "message.edit", userMessageId, "allowed", `new version of ${editOf}`);
    } };
    // A text message or (`voice`) a spoken turn. With a plan, the plan fixes its tools and web search, so a session started early can serve it.
    const buildReply = async (chatId: string, body: ReplyRequest, planned?: { plan: ReplyPlan; prepared?: PreparedSession; voice?: boolean }) => {
      if (new Set(body.fileIds).size !== body.fileIds.length) throw new AppError(400, "Repeated file IDs are not allowed.");
      if (body.browser && ctx.delegationId) { guard.record(ctx, "browser.request", chatId, "denied", "acting", true); throw new AppError(403, "The browser isn't available while acting as another user."); }
      if (body.browser && !browserAvailability().available) throw new AppError(503, INSTALL_BRAVE);
      store.assertIdle(user.id, chatId);
      // Files still uploading or processing (or ones that failed) don't hold the message back: the reply waits for them on the host
      // and then answers with the ones that arrived, naming the rest. Voice turns only carry files that are already ready.
      const carried = body.editOf ? [...new Set(body.keepFileIds)] : [];
      const turnFiles = [...body.fileIds, ...carried.filter(id => !body.fileIds.includes(id))];
      const states = store.fileStates(chatId, turnFiles);
      const waitingFiles = !planned && states.some(state => state.status && state.status !== "ready");
      if (waitingFiles) store.assertSendable(user.id, chatId, body.fileIds);
      else store.contextFiles(user.id, chatId, body.fileIds);
      const models = await listModels();
      guard.check(ctx);
      const model = models.find(m => m.id === body.model);
      if (!model) throw new AppError(400, "That model is no longer available. Refresh the model list and select another.");
      const maxImages = model.capabilities.limits.vision?.max_prompt_images ?? 0;
      if (waitingFiles && states.some(state => isImageName(state.name, state.mimeType === "application/octet-stream" ? null : state.mimeType))
        && (!model.capabilities.supports.vision || !Number.isSafeInteger(maxImages) || maxImages < 1)) {
        throw new AppError(400, "The selected files include images or video frames. Choose a vision-capable model; nothing has been sent.");
      }
      const edit = body.editOf ? { editOf: body.editOf, keepFileIds: body.keepFileIds } : undefined;
      const audit = (id: string, outcome: "allowed" | "denied" | "error", reason: string) => guard.record(ctx, "image.analysis", id, outcome, reason, true);
      // Photos that couldn't be looked at are named on the reply too. A spoken turn doesn't first finish an earlier message's photos.
      const turnOptions: TurnOptions = {
        summaryModel: chooseSummaryModel(models, model), record: (action, id, outcome, reason) => guard.record(ctx, action, id, outcome, reason, true),
        onSkipped: (_images, notice, reply) => reply.onFilesNote?.(notice), resume: !planned?.voice,
      };
      let turn: ReturnType<typeof prepareImageTurn> = waitingFiles
        ? { prompt: "", runner: async () => { throw new AppError(409, "This reply's files haven't arrived yet."); } } as unknown as ReturnType<typeof prepareImageTurn>
        : prepareImageTurn(store, user.id, chatId, body.content, body.fileIds, model, runCopilotReply, audit, body.thinking, { ...edit, ...turnOptions });
      // Once the files are in: the request is worked out as for a message carrying exactly the ones that arrived (as an edit of the
      // message just saved, so its history is the conversation before it). The others are named to the model and on the reply.
      const waitFor: FileWait | undefined = waitingFiles ? {
        fileIds: turnFiles,
        build: (started, ready, left) => {
          guard.check(ctx);
          turn = prepareImageTurn(store, user.id, chatId, body.content, [], model, runCopilotReply, audit, body.thinking,
            { ...turnOptions, editOf: started.user.id, keepFileIds: ready, missingFiles: left.map(file => ({ name: file.name,
              status: file.reason === "failed" ? "didn't arrive (its upload or processing failed); tell the user it isn't covered" : "left out before it arrived; tell the user it isn't covered" })) });
          return turn;
        },
      } : undefined;
      const sandbox = sandboxConfig();
      // Decided on the server for this turn: the owner's own chats by default, never while acting as another user.
      const web = planned ? planned.plan.web : webSearchStatus(ctx, guard).enabled;
      // Copilot's image tool follows the web search setting; the account's catalog says whether its image model is available.
      const imageGeneration = planned ? planned.plan.imageGeneration : web ? await imageAccess() : undefined;
      guard.check(ctx);
      // The code runner and (when switched on) the browser tools, with one instruction describing exactly the tools offered.
      const base: ReplyRunner = async input => {
        if (planned) {
          const { plan, prepared } = planned;
          plan.bind(input);
          // A session started early that this reply didn't take (its configuration differed) is closed with it.
          try { await turn.runner({ ...input, onWeb: plan.sources ? plan.sources.wrap(input.onWeb) : input.onWeb, tools: plan.tools.length ? plan.tools : undefined, toolInstruction: plan.toolInstruction, style: plan.style, prepared }); }
          finally { if (prepared && !prepared.claimed()) void prepared.close(); }
          return;
        }
        const browserTools = input.tools ?? [];
        // Chats with web search also read sources in full (pages, PDFs, papers); reads are listed with the reply's web sources.
        const sources = new SourceLog();
        const readerTools = input.webSearch ? createReaderTools({
          signal: input.signal, authorize: () => { guard.check(ctx); }, onProgress: input.onProgress, onActivity: input.onActivity,
          onSource: source => sources.add(source), audit: (action, outcome, reason) => guard.record(ctx, action, chatId, outcome, reason, true),
        }) : [];
        const tools = [...(sandbox ? [createCodeTool({
          store, access: ctx, chatId, assistantMessageId: input.assistantMessageId!, signal: input.signal,
          authorize: () => { guard.check(ctx); }, onProgress: input.onProgress, onActivity: input.onActivity, onAttachments: input.onAttachments,
          audit: (action, objectId, outcome, reason) => guard.record(ctx, action, objectId, outcome, reason, true),
        })] : []), ...browserTools, ...readerTools];
        const instruction = [
          sandbox ? codeToolInstruction(sandbox, Boolean(input.webSearch), input.imageGeneration === "available", browserTools.length > 0) : undefined,
          browserTools.length ? browserInstruction() : undefined,
          readerTools.length ? readerInstruction() : undefined,
          !sandbox && (browserTools.length || readerTools.length) ? "You have no other tools apart from those described here, no file access and no shell." : undefined,
        ].filter(Boolean).join("\n");
        return turn.runner({ ...input, onWeb: sources.wrap(input.onWeb), tools: tools.length ? tools : undefined, toolInstruction: instruction || undefined });
      };
      const imaging: ReplyRunner = !imageGeneration ? base : input => {
        let made = 0;
        return base({
          ...input, imageGeneration,
          // A reply started speculatively saves its pictures only once its turn adopts it.
          onImage: image => later(input, () => {
            made++;
            try {
              guard.check(ctx);
              // Named after what the user asked for (the model's own prompt to the image tool is a long description).
              const name = imageFileName(body.content || image.prompt, made, image.edit, image.mimeType);
              const saved = uploads.storeGenerated(ctx, chatId, input.assistantMessageId!, {
                name, extension: IMAGE_EXTENSIONS[image.mimeType] ?? "png", bytes: image.bytes, mimeType: image.mimeType, text: "[Generated image]",
                notes: `${image.edit ? "Edited" : "Made"} with Copilot image generation.`, stage: IMAGE_STAGE,
              });
              // Audited without the prompt or pixels: who, which chat's file, and whether it was a new image or an edit.
              guard.record(ctx, "image.generate", saved.id, "allowed", image.edit ? "edited" : "generated", true);
              input.onAttachments?.();
            } catch (error) {
              guard.record(ctx, "image.generate", chatId, "error", error instanceof AppError ? `http_${error.status}` : "not_saved", true);
              console.error("[model-chat] A generated image wasn't saved:", error instanceof Error ? error.message : "Unknown");
            }
          }),
          onImageUsage: usage => guard.record(ctx, "image.usage", chatId, "allowed", `${usage.model} · ${usage.credits === null ? "cost not reported" : `${usage.credits} AI credits`}${usage.imageTokens !== null ? ` · ${usage.imageTokens} image tokens` : ""}${usage.outputTokens !== null ? ` · ${usage.outputTokens} output tokens` : ""}`, true),
        });
      };
      // The browser switch: this reply's browser tools open (or reuse) the account's own Brave; downloads during the reply become its files.
      const browsing: ReplyRunner = !body.browser ? imaging : async input => {
        const binding: ReplyBinding = { chatId, messageId: input.assistantMessageId!, access: ctx, onAttachments: input.onAttachments };
        let bound: BrowserSession | undefined;
        const tools = createBrowserTools({
          session: async () => {
            guard.check(ctx);
            const session = await openBrowser(user.id, user.email, store, browserAudit(guard, ctx), input.signal,
              () => input.onProgress?.("Waiting to start the browser: this computer is short of memory. It starts by itself as soon as memory frees up; Stop cancels it."));
            // Sending a message with Browser on hands the browser to the model; taking over during the reply still stops it.
            if (!bound) session.setControl("model");
            session.reply = binding; bound = session;
            return session;
          },
          signal: input.signal, onProgress: input.onProgress, onActivity: input.onActivity,
          audit: (action, outcome, reason) => guard.record(ctx, action, chatId, outcome, reason, true),
        });
        try { await imaging({ ...input, tools }); }
        finally { if (bound?.reply === binding) bound.reply = null; }
      };
      const runner: ReplyRunner = !web ? browsing : async input => {
        let searches = 0;
        try {
          await browsing({ ...input, webSearch: true, onWeb: update => { searches = update.searches; input.onWeb?.(update); } });
        } finally {
          // Audited without query text: actor, subject, chat and how many searches the reply made.
          if (searches) guard.record(ctx, "web.search", chatId, "allowed", `${searches} search${searches === 1 ? "" : "es"}`, true);
        }
      };
      // Starts it as the chat's reply: with its own runner, or (voice mode) one adopting the reply started speculatively at the pause.
      // It runs on even if the browser goes away; `stop` (voice mode's interruption) ends it, as does Stop in the chat.
      const stream = (run: ReplyRunner = runner, stop?: AbortSignal) => createChatStream(store, user.id, chatId, body.content, body.model, body.fileIds, turn.prompt, run, stop,
        editSecurity(edit?.editOf), undefined, { thinking: replyReasoningEffort(model, body.thinking) ?? null, edit, voice: Boolean(planned?.voice), waitFor });
      return { prompt: turn.prompt, runner, stream, model };
    };
    // A reply's plan (its tools, web search and thinking level), worked out when the user starts speaking (voice mode) or typing, so
    // that its Copilot session can start then. The code runner's tool exists before its reply, so it follows the reply it is bound to.
    const makeReplyPlan = async (chatId: string, model: ModelInfo, thinking: ThinkingLevel | undefined, wantWeb: boolean, style?: string): Promise<ReplyPlan> => {
      const web = wantWeb && webSearchStatus(ctx, guard).enabled;
      const imageGeneration = web ? await imageAccess() : undefined;
      const sandbox = sandboxConfig();
      const bound: { input?: ReplyInput } = {};
      const reply = () => { if (!bound.input) throw new AppError(409, "This voice turn hasn't started."); return bound.input; };
      const sources = web ? new SourceLog() : undefined;
      const reader = web ? createReaderTools({
        get signal() { return reply().signal; }, authorize: () => { guard.check(ctx); }, onProgress: stage => bound.input?.onProgress?.(stage),
        onActivity: () => bound.input?.onActivity?.(), onSource: source => sources?.add(source),
        audit: (action, outcome, reason) => guard.record(ctx, action, chatId, outcome, reason, true),
      }).map(tool => afterAcceptance(tool, reply)) : [];
      const tools = [...(sandbox ? [afterAcceptance(createCodeTool({
        store, access: ctx, chatId, get assistantMessageId() { return reply().assistantMessageId!; }, get signal() { return reply().signal; },
        authorize: () => { guard.check(ctx); }, onProgress: stage => bound.input?.onProgress?.(stage), onActivity: () => bound.input?.onActivity?.(),
        onAttachments: () => bound.input?.onAttachments?.(), audit: (action, objectId, outcome, reason) => guard.record(ctx, action, objectId, outcome, reason, true),
      }), reply)] : []), ...reader];
      const toolInstruction = [
        sandbox ? codeToolInstruction(sandbox, web, imageGeneration === "available", false) : undefined,
        reader.length ? readerInstruction() : undefined,
        !sandbox && reader.length ? "You have no other tools apart from those described here, no file access and no shell." : undefined,
      ].filter(Boolean).join("\n") || undefined;
      return {
        web, imageGeneration, tools, style, sources, toolInstruction,
        reasoningEffort: replyReasoningEffort(model, thinking), bind: input => { bound.input = input; },
      };
    };
    const startPlanned = async (chatId: string, model: ModelInfo, thinking: ThinkingLevel | undefined, wantWeb: boolean, style?: string): Promise<PreparedReply> => {
      const plan = await makeReplyPlan(chatId, model, thinking, wantWeb, style);
      return { plan, session: await prepareSession({ model: model.id, tools: plan.tools, toolInstruction: plan.toolInstruction,
        reasoningEffort: plan.reasoningEffort, webSearch: plan.web, imageGeneration: plan.imageGeneration, style: plan.style }) };
    };
    const prepareVoiceTurn: PrepareVoiceTurn = async (vs, input) => {
      const chat = store.chat(user.id, input.chatId);
      if (chat.mode === "code") return;
      const model = (await listModels()).find(m => m.id === input.model);
      if (!model) return;
      // Each prepared session has its own plan, so its tools follow only the reply that takes it.
      vs.prepare(planKey(input.chatId, model.id, input.thinking, input.web), () => startPlanned(input.chatId, model, input.thinking, input.web, VOICE_STYLE));
    };
    /** What a reply's prompt was built from: the conversation shown and the chat's files. A speculative reply is used only if it hasn't changed. */
    const historyMark = (chatId: string) => JSON.stringify([
      store.messages(user.id, chatId).map(message => [message.id, message.status, message.content.length]),
      store.attachments(user.id, chatId).map(file => [file.id, file.processingStatus, file.messageId ?? null]),
    ]);
    /** A summary note sent while the reply was still speculative is saved on the reply once a turn adopts it. */
    const keepingContextNote = (chatId: string, input: ReplyInput): ReplyInput => ({ ...input, onContext: note => {
      input.onContext?.(note);
      if (input.assistantMessageId) store.setContextNote(user.id, chatId, input.assistantMessageId, note);
    } });
    const speculateVoiceTurn: SpeculateVoiceTurn = (vs, turn, seq, input) => {
      const key = planKey(input.chatId, input.model, input.thinking, input.web);
      vs.speculate(turn, seq, key, async content => {
        guard.check(ctx);
        if (store.chat(user.id, input.chatId).mode === "code") return null;
        const model = (await listModels()).find(m => m.id === input.model);
        if (!model) return null;
        // It takes the session started at the first sound; if it's discarded, the voice session starts another (see refill).
        const prepared = await vs.takePrepared(key);
        try {
          const plan = prepared?.plan ?? await makeReplyPlan(input.chatId, model, input.thinking, input.web, VOICE_STYLE);
          const built = await buildReply(input.chatId, { content, model: model.id, thinking: input.thinking, fileIds: [], browser: false, keepFileIds: [] }, { plan, prepared: prepared?.session, voice: true });
          const speculation = new Speculation({ model: model.id, prompt: built.prompt, authorize: () => { guard.check(ctx); } }, built.runner, () => { void prepared?.session.close(); });
          speculation.mark = historyMark(input.chatId);
          speculation.prepared = prepared?.session;
          return speculation;
        } catch (error) { void prepared?.session.close(); throw error; }
      });
    };
    if (s[0] === "voice") return await handleVoiceApi(request, s, ctx, guard, { prepare: prepareVoiceTurn, speculate: speculateVoiceTurn });
    if (s[0] !== "chats") throw new AppError(404, "Endpoint not found.");
    if (s.length === 1) {
      if (method === "GET") return Response.json({ chats: run("chat.list", user.id, () => store.listChats(user.id)) });
      if (method === "POST") return Response.json({ chat: run("chat.create", null, () => store.createChat(user.id), chat => chat.id) }, { status: 201 });
    }
    const chatId = s[1];
    if (!chatId || !z.uuid().safeParse(chatId).success) throw new AppError(404, "Chat not found.");
    const chat = store.chat(user.id, chatId);
    if (s.length === 2) {
      if (method === "GET") return Response.json(run("chat.read", chatId, () => ({ chat, messages: store.messages(user.id, chatId), attachments: store.attachments(user.id, chatId),
        ...(chat.mode === "code" ? { codeEvents: store.codeEvents(user.id, chatId), codeLive: hasCodeSession(chatId) } : {}) })));
      if (method === "PATCH") {
        const { title } = await readJson(request, z.object({ title: z.string().trim().min(1).max(80) }).strict());
        return Response.json({ chat: run("chat.rename", chatId, () => store.renameChat(user.id, chatId, title)) });
      }
      if (method === "DELETE") {
        run("chat.delete", chatId, () => store.deleteChat(user.id, chatId));
        if (chat.mode === "code") await disposeCodeChat(chatId);
        return Response.json({ ok: true });
      }
    }
    if (s.length === 3 && s[2] === "stop" && method === "POST") {
      run("message.stop", chatId, () => { stopReply(store, user.id, chatId); cancelResearch({ store, guard }, user.id, chatId); });
      return Response.json({ ok: true });
    }
    // A page coming back to a reply that is still running (it was in the background, lost its connection, or is another device).
    // A POST, like sending: Cloudflare's tunnel holds back a streamed GET response until it ends (measured: 19 s, all at once).
    if (s.length === 3 && s[2] === "live" && method === "POST") {
      guard.check(ctx);
      return followReply(store, user.id, chatId) ?? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    // Shows another version of an edited message; the conversation (and the model's context) follows that branch from then on.
    if (s.length === 3 && s[2] === "branch" && method === "POST") {
      const { messageId } = await readJson(request, z.object({ messageId: z.uuid() }).strict());
      const messages = run("message.branch", messageId, () => store.switchBranch(user.id, chatId, messageId));
      // A coding session remembers the branch it worked on; the next turn starts a fresh one with this branch's recap.
      if (chat.mode === "code") await disposeCodeChat(chatId);
      return Response.json({ chat: store.chat(user.id, chatId), messages, attachments: store.attachments(user.id, chatId),
        ...(chat.mode === "code" ? { codeEvents: store.codeEvents(user.id, chatId), codeLive: hasCodeSession(chatId) } : {}) });
    }
    const editFields = { editOf: z.uuid().optional(), keepFileIds: z.array(z.uuid()).max(MESSAGE_FILES).default([]) };
    if (s.length === 3 && s[2] === "messages" && method === "POST" && chat.mode === "code") return await handleCodeMessage(request, ctx, guard, store, chatId, editSecurity, streamSecurity);
    // Deep research: drafting a plan, then starting it. Both need web search for this account and are refused while acting.
    if (s.length === 3 && s[2] === "research" && method === "POST") {
      const body = await readJson(request, z.object({
        content: z.string().trim().min(1, "Write what you want researched first.").max(LIMITS.inputCharacters),
        model: z.string().min(1).max(128),
        thinking: z.enum(THINKING_LEVELS).optional(),
        fileIds: z.array(z.uuid()).default([]),
        ...editFields,
      }).strict(), MESSAGE_BODY_BYTES);
      if (chat.mode === "code") throw new AppError(400, "Deep research works in ordinary chats, not coding chats.");
      const refused = researchAllowed(guard, user.id, ctx.delegationId);
      if (refused) { guard.record(ctx, "research.plan", chatId, "denied", ctx.delegationId ? "acting" : "no_web_access", true); throw new AppError(403, refused); }
      if (new Set(body.fileIds).size !== body.fileIds.length) throw new AppError(400, "Repeated file IDs are not allowed.");
      store.assertIdle(user.id, chatId);
      const models = await listModels();
      const model = models.find(m => m.id === body.model);
      guard.check(ctx);
      if (!model) throw new AppError(400, "That model is no longer available. Refresh the model list and select another.");
      const edit = body.editOf ? { editOf: body.editOf, keepFileIds: body.keepFileIds } : undefined;
      const turn = prepareImageTurn(store, user.id, chatId, body.content, body.fileIds, model, runCopilotReply,
        (id, outcome, reason) => guard.record(ctx, "image.analysis", id, outcome, reason, true), body.thinking,
        { ...edit, summaryModel: chooseSummaryModel(models, model), record: (action, id, outcome, reason) => guard.record(ctx, action, id, outcome, reason, true) });
      const result = beginResearch({ store, guard }, { ctx, chatId, content: body.content, model, thinking: body.thinking, fileIds: body.fileIds, prompt: turn.prompt, runner: turn.runner, finalPrompt: turn.finalPrompt, edit });
      return Response.json(result, { status: 201 });
    }
    if (s.length === 5 && s[2] === "research" && s[4] === "start" && method === "POST") {
      const { plan } = await readJson(request, z.object({ plan: z.array(z.string().trim().min(1).max(300)).min(1).max(7).optional() }).strict());
      const researchId = z.uuid().parse(s[3]);
      if (ctx.delegationId) { guard.record(ctx, "research.start", researchId, "denied", "acting", true); throw new AppError(403, "Deep research isn't available while acting as another user."); }
      startResearch({ store, guard }, ctx, chatId, researchId, plan);
      return Response.json({ ok: true });
    }
    // Text chat: the session started when typing began (see prewarm) serves this message if its chat, model, thinking and web still match.
    const prewarmOwner = `${ctx.sessionId}:${user.id}`;
    const startReply = async (body: ReplyRequest) => {
      // A reply that waits for its files (they may take many minutes to arrive) doesn't hold a Copilot session started early.
      const arriving = store.fileStates(chatId, [...body.fileIds, ...(body.editOf ? body.keepFileIds : [])]).some(state => state.status && state.status !== "ready");
      if (body.browser || arriving) { discardPrewarm(prewarmOwner); return (await buildReply(chatId, body)).stream(); }
      const prewarmed = await takePrewarmed(prewarmOwner, planKey(chatId, body.model, body.thinking, webSearchStatus(ctx, guard).enabled));
      try { return (await buildReply(chatId, body, prewarmed && { plan: prewarmed.plan, prepared: prewarmed.session })).stream(); }
      catch (error) { void prewarmed?.session.close(); throw error; }
    };
    if (s.length === 3 && s[2] === "prewarm" && method === "POST") {
      const body = await readJson(request, z.object({ model: z.string().min(1).max(128), thinking: z.enum(THINKING_LEVELS).optional() }).strict());
      const model = chat.mode === "code" ? undefined : (await listModels()).find(m => m.id === body.model);
      if (!model) return Response.json({ started: false });
      guard.check(ctx);
      const web = webSearchStatus(ctx, guard).enabled;
      return Response.json({ started: prewarm(prewarmOwner, planKey(chatId, model.id, body.thinking, web), () => startPlanned(chatId, model, body.thinking, true)) });
    }
    // "Start without them": a sent message's files that haven't arrived are left out, and its waiting reply starts with the rest.
    if (s.length === 5 && s[2] === "messages" && s[4] === "leave-out" && method === "POST") {
      const messageId = z.uuid().parse(s[3]);
      const count = run("file.leave_out", messageId, () => store.leaveOutPending(user.id, chatId, messageId));
      return Response.json({ leftOut: count });
    }
    if (s.length === 3 && s[2] === "messages" && method === "POST") {
      const body = await readJson(request, z.object({
        content: z.string().trim().min(1, "Write a message first.").max(LIMITS.inputCharacters),
        model: z.string().min(1).max(128),
        thinking: z.enum(THINKING_LEVELS).optional(),
        fileIds: z.array(z.uuid()).max(MESSAGE_FILES).default([]),
        // The message box's Browser switch: this reply may use the account's own Brave.
        browser: z.boolean().default(false),
        ...editFields,
      }).strict(), MESSAGE_BODY_BYTES);
      return await startReply(body);
    }
    // Read aloud with voice mode's local voices (the browser's own voices are used while acting, or where the engine isn't set up).
    if (s.length === 5 && s[2] === "messages" && s[4] === "speak" && method === "POST") {
      if (ctx.delegationId) { guard.record(ctx, "voice.read", chatId, "denied", "acting", true); throw new AppError(403, VOICE_ACTING); }
      const availability = voiceAvailability();
      if (!availability.available) throw new AppError(503, availability.reason);
      const messageId = z.uuid().parse(s[3]);
      const body = await readJson(request, z.object({ voice: z.string().min(1).max(64), speed: z.number().min(0.7).max(1.4).default(1) }).strict());
      const item = store.messages(user.id, chatId).find(message => message.id === messageId && message.role === "assistant");
      if (!item) throw new AppError(404, "Message not found.");
      guard.record(ctx, "voice.read", messageId, "allowed", null, true);
      warmInBackground();
      return readAloud(item.content, body.voice, body.speed, request.signal);
    }
    // A spoken turn from voice mode: transcribe it on this computer, then reply as usual and speak the reply as it is written.
    if (s.length === 3 && s[2] === "voice" && method === "POST") {
      if (ctx.delegationId) { guard.record(ctx, "voice.request", chatId, "denied", "acting", true); throw new AppError(403, VOICE_ACTING); }
      if (chat.mode === "code") throw new AppError(400, "Voice mode works in ordinary chats, not coding chats.");
      const body = await readJson(request, z.object({
        session: z.uuid(), turn: z.uuid(), seq: z.number().int().min(0).max(5000),
        model: z.string().min(1).max(128), thinking: z.enum(THINKING_LEVELS).nullish(), web: z.boolean().default(false),
        voice: z.string().min(1).max(64), speed: z.number().min(0.7).max(1.4).default(1),
        // The camera's or screen's current frame, a JPEG (base64), when one is on.
        frame: z.string().max(VOICE_FRAME_BASE64).optional(), frameSource: z.enum(["camera", "screen"]).default("camera"),
        // When it was taken, in the user's own time (the file is named after it); the host's UTC time if absent.
        frameTaken: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}$/).optional(),
      }).strict(), VOICE_FRAME_BASE64 + 4096);
      const vs = voiceSession(body.session, user.id, ctx.sessionId);
      store.assertIdle(user.id, chatId);
      const models = await listModels();
      const model = models.find(m => m.id === body.model);
      if (!model) throw new AppError(400, "That model is no longer available. Refresh the model list and select another.");
      const thinking = body.thinking ?? undefined;
      return voiceTurn({
        signal: AbortSignal.any([request.signal, vs.turnSignal(body.turn)]), voice: body.voice, speed: body.speed,
        transcript: signal => vs.transcript(body.turn, body.seq, signal).finally(() => vs.dropTurn(body.turn)),
        frame: async send => {
          if (!body.frame) return [];
          if (!(model.capabilities.supports.vision && model.capabilities.limits.vision)) {
            send({ type: "notice", text: `${model.name} can't see images, so the ${body.frameSource} wasn't sent. Choose a model that understands images to use it.` });
            return [];
          }
          const bytes = Buffer.from(body.frame, "base64");
          if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new AppError(400, "The camera frame isn't a JPEG image.");
          const { default: sharp } = await import("sharp");
          const analysis = await sharp(bytes, { limitInputPixels: 40_000_000, failOn: "error" }).timeout({ seconds: 10 }).rotate()
            .resize(2048, 2048, { fit: "inside", withoutEnlargement: true }).flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
          const stamp = body.frameTaken ?? new Date().toISOString().replace(/T/, " ").replace(/:/g, "-").slice(0, 19);
          const id = uploads.storeVoiceFrame(ctx, chatId, `${body.frameSource === "screen" ? "Screen" : "Camera"} ${stamp}.jpg`, bytes, analysis,
            `${body.frameSource === "screen" ? "Shared screen" : "Camera"} picture taken during a voice-mode turn.`);
          guard.record(ctx, "voice.frame", id, "allowed", body.frameSource, true);
          return [id];
        },
        reply: async (content, fileIds) => {
          const key = planKey(chatId, model.id, thinking, body.web);
          const speculation = await vs.takeSpeculation(body.turn, body.seq, key, content);
          if (speculation && !body.frame && !fileIds.length && speculation.mark === historyMark(chatId)) {
            try {
              guard.check(ctx);
              store.assertIdle(user.id, chatId);
              // The reply started at the pause becomes this turn's reply: what it held so far first, then the rest as it arrives.
              const response = createChatStream(store, user.id, chatId, content, model.id, [], content, input => speculation.adopt(keepingContextNote(chatId, input)),
                vs.turnSignal(body.turn), streamSecurity, undefined, { thinking: replyReasoningEffort(model, thinking) ?? null, voice: true });
              return { response, prewarmed: () => Boolean(speculation.prepared?.claimed()), release: () => undefined, speculative: true, speculations: vs.speculations(body.turn) };
            } catch (error) { speculation.discard(); throw error; }
          }
          speculation?.discard();
          const prepared = await vs.takePrepared(key);
          const plan = prepared?.plan ?? await makeReplyPlan(chatId, model, thinking, body.web, VOICE_STYLE);
          const response = (await buildReply(chatId, { content, model: model.id, thinking, fileIds, browser: false, keepFileIds: [] }, { plan, prepared: prepared?.session, voice: true })).stream(undefined, vs.turnSignal(body.turn));
          return { response, prewarmed: () => Boolean(prepared?.session.claimed()), release: () => { void prepared?.session.close(); }, speculations: vs.speculations(body.turn) };
        },
        audit: (outcome, reason) => guard.record(ctx, "voice.turn", chatId, outcome, reason, true),
      });
    }
    if (s.length === 3 && s[2] === "files" && method === "POST") {
      const release = transferSlot(user.id);
      let fileId: string | undefined;
      try {
        let name: string;
        try { name = decodeURIComponent(request.headers.get("x-file-name") || ""); }
        catch { throw new AppError(400, "Invalid file name."); }
        const extension = validateFileName(name);
        const expected = Number(request.headers.get("content-length") || 0);
        if (!Number.isSafeInteger(expected) || expected < 0) throw new AppError(400, "Invalid upload length.");
        await requireDiskCapacity(expected);
        fileId = run("file.upload.begin", null, () => uploads.create(ctx, chatId, name, extension, expected), id => id);
        await receiveUpload(request, uploads, fileId, () => { guard.check(ctx); });
        run("file.upload", fileId, () => {});
        startFileJobs(store).tick();
        return Response.json({ attachment: store.attachments(user.id, chatId).find(file => file.id === fileId) }, { status: 202 });
      } catch (error) { if (fileId) uploads.discardIncomplete(fileId); throw error; }
      finally { release(); }
    }
    if (s.length === 3 && s[2] === "files" && method === "GET") {
      return Response.json(run("file.list", chatId, () => ({ attachments: store.attachments(user.id, chatId) })));
    }
    if (s.length === 4 && s[2] === "files" && s[3] === "start" && method === "POST") {
      const single = z.object({ name: z.string().max(160), size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
      const item = z.object({ name: z.string().max(1000), size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict();
      const input = await readJson(request, z.union([single, z.object({ batchId: z.uuid().optional(), files: z.array(item).min(1).max(START_BATCH) }).strict()]));
      if (!("files" in input)) {
        const extension = validateFileName(input.name);
        await requireDiskCapacity(input.size);
        const fileId = run("file.upload.begin", null, () => uploads.create(ctx, chatId, input.name, extension, input.size), id => id);
        return Response.json({ fileId, partBytes: UPLOAD_PART_BYTES }, { status: 201 });
      }
      // A whole selection at once (for example 100 photos), so each has its place in the chat (and can be sent) before any bytes move.
      // Each file is checked on its own: one that can't be uploaded (its type, its name, empty) gets its reason; the others start.
      const batchId = input.batchId;
      const key = batchId ? `${user.id}:${ctx.sessionId}:${chatId}:${batchId}` : undefined;
      const concurrent = key ? startingBatches.get(key) : undefined;
      if (concurrent) return Response.json(await concurrent, { status: 201 });
      const result = (async (): Promise<StartedBatch> => {
        const checked = input.files.map((file): { extension: string } | { error: string } => {
          try {
            if (!file.size) throw new AppError(400, "This file is empty.");
            return { extension: validateFileName(file.name) };
          } catch (error) { return { error: error instanceof AppError ? error.message : "This file can't be uploaded." }; }
        });
        const earlier = batchId ? uploads.batchFiles(ctx, chatId, batchId) : new Map<number, string>();
        if (earlier.size) {
          return { fileIds: input.files.map((_, index) => earlier.get(index) ?? null), partBytes: UPLOAD_PART_BYTES,
            errors: checked.map((check, index) => "error" in check ? check.error : earlier.has(index) ? null : "This file was removed.") };
        }
        await requireDiskCapacity(input.files.reduce((sum, file, index) => sum + ("extension" in checked[index] ? file.size : 0), 0));
        const fileIds: (string | null)[] = [];
        try {
          for (const [index, file] of input.files.entries()) {
            const check = checked[index];
            fileIds.push("extension" in check ? run("file.upload.begin", null, () => uploads.create(ctx, chatId, file.name, check.extension, file.size, batchId ? { id: batchId, index } : undefined), id => id) : null);
          }
        } catch (error) { for (const id of fileIds) if (id) uploads.discardIncomplete(id); throw error; }
        return { fileIds, errors: checked.map(check => "error" in check ? check.error : null), partBytes: UPLOAD_PART_BYTES };
      })();
      if (key) { startingBatches.set(key, result); void result.catch(() => undefined).finally(() => startingBatches.delete(key)); }
      return Response.json(await result, { status: 201 });
    }
    if (s.length === 6 && s[2] === "files" && s[4] === "parts" && method === "POST") {
      const release = transferSlot(user.id);
      try {
        const fileId = z.uuid().parse(s[3]);
        store.fileText(user.id, chatId, fileId);
        uploads.assertUploader(ctx, fileId);
        const position = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(s[5]);
        const bytes = await readBytes(request, UPLOAD_PART_BYTES);
        if (!bytes.length) throw new AppError(400, "Upload parts cannot be empty.");
        if (!position) rejectExecutableHeader(bytes);
        await requireDiskCapacity(bytes.length);
        run("file.upload.part", fileId, () => { uploads.assertUploader(ctx, fileId); uploads.append(fileId, position, bytes); });
        return Response.json({ received: true });
      } finally { release(); }
    }
    if (s.length === 5 && s[2] === "files" && ["complete", "retry", "cancel", "abandon"].includes(s[4]) && method === "POST") {
      const fileId = z.uuid().parse(s[3]);
      store.fileText(user.id, chatId, fileId);
      run(`file.${s[4]}`, fileId, () => {
        if (s[4] === "complete") { uploads.assertUploader(ctx, fileId); uploads.enqueue(fileId); }
        else if (s[4] === "retry") uploads.retry(ctx, chatId, fileId);
        // The page gave up on this upload after retrying: it is marked failed, so a reply waiting for it goes ahead and names it.
        else if (s[4] === "abandon") { uploads.assertUploader(ctx, fileId); uploads.abandon(chatId, fileId); }
        else uploads.cancel(ctx, chatId, fileId);
      });
      startFileJobs(store).tick();
      return Response.json({ attachment: store.attachments(user.id, chatId).find(file => file.id === fileId) }, { status: 202 });
    }
    if (s.length === 4 && s[2] === "files") {
      const file = store.fileMeta(user.id, chatId, s[3]);
      if (method === "GET") return run("file.download", file.id, () => {
        const size = uploads.originalSize(file.id);
        const original = uploads.rawChunks(file.id);
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            try { guard.check(ctx); const part = original.next(); if (part.done) controller.close(); else controller.enqueue(new Uint8Array(part.value)); }
            catch (error) { controller.error(error); original.return?.(); }
          },
          cancel() { original.return?.(); },
        }), { headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, "%27")}`,
        "Content-Length": String(size),
        "X-Content-Type-Options": "nosniff",
      } });
      });
      if (method === "DELETE") {
        run("file.delete", file.id, () => store.deleteFile(user.id, chatId, s[3]));
        return Response.json({ ok: true });
      }
    }
    if (s.length === 5 && s[2] === "files" && s[4] === "preview" && method === "GET") {
      const fileId = z.uuid().parse(s[3]);
      const file = store.attachments(user.id, chatId).find(item => item.id === fileId);
      if (!file) throw new AppError(404, "File not found.");
      // SVG, BMP, TIFF and AVIF are shown as a PNG drawn here; the original stays the download.
      if (file.preview === "image" && file.mimeType && RENDERED_IMAGE_TYPES.has(file.mimeType)) {
        const original = run("file.preview", file.id, () => {
          if (uploads.originalSize(file.id) > RENDER_MAX_BYTES) throw new AppError(415, "This image is too large to show here. Download it instead.");
          return Buffer.concat([...uploads.rawChunks(file.id)]);
        });
        const shown = await displayImage(original, file.mimeType, `file:${file.id}:${original.length}:${createHash("sha256").update(original).digest("hex").slice(0, 16)}`);
        guard.check(ctx);
        return new Response(new Uint8Array(shown.bytes), { headers: {
          "Content-Type": shown.type,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name.replace(/\.[^.]+$/, "") + ".png").replace(/'/g, "%27")}`,
          "Content-Length": String(shown.bytes.length),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        } });
      }
      return run("file.preview", file.id, () => {
        const total = uploads.originalSize(file.id);
        const head = Buffer.concat([...uploads.rangeChunks(file.id, 0, 15)]);
        if (!file.preview || !file.mimeType || !previewMatches(file.mimeType, head)) throw new AppError(415, "A preview is not available for this file. Download it instead.");
        let start = 0, end = total - 1, status = 200;
        const range = request.headers.get("range");
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
          if (match && (match[1] || match[2])) {
            start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
            end = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
          }
          if (!match || !Number.isSafeInteger(start) || start > end || start >= total) {
            return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
          }
          status = 206;
        }
        const parts = uploads.rangeChunks(file.id, start, end);
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            try { guard.check(ctx); const part = parts.next(); if (part.done) controller.close(); else controller.enqueue(new Uint8Array(part.value)); }
            catch (error) { controller.error(error); parts.return?.(); }
          },
          cancel() { parts.return?.(); },
        }), { status, headers: {
          "Content-Type": file.mimeType,
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, "%27")}`,
          "Content-Length": String(end - start + 1),
          "Accept-Ranges": "bytes",
          ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}),
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
        } });
      });
    }
    if (s.length === 5 && s[2] === "files" && s[4] === "extracted" && method === "GET") {
      const job = uploads.job(s[3]);
      if (job && job.status !== "ready") { store.fileText(user.id, chatId, s[3]); throw new AppError(409, "This file is not ready. Processing continues in the background."); }
      const cursor = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(new URL(request.url).searchParams.get("cursor") || 0);
      const file = store.fileText(user.id, chatId, s[3], cursor);
      return Response.json(run("file.text.read", file.id, () => ({ name: file.name, text: file.text, notes: file.notes, nextCursor: file.nextCursor, chunkCount: file.chunkCount })));
    }
    throw new AppError(404, "Endpoint not found.");
  } catch (error) {
    if (security) {
      // The method and route (no IDs) say what was refused, also for callers that aren't signed in.
      const reason = `${error instanceof AppError ? `http_${error.status}` : "invalid_request"} ${routePattern(request.method, route)} client=${clientKind(request.headers.get("user-agent"))}`;
      try { security.record(access, category, null, "denied", reason, category !== "workspace.request"); }
      catch (auditError) { return errorResponse(auditError); }
    }
    if (error instanceof z.ZodError) return errorResponse(new AppError(400, "Invalid request parameters."));
    return errorResponse(error);
  }
}
async function route(request: Request, context: RouteContext) {
  const response = await handle(request, context);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
export { route as GET, route as POST, route as PATCH, route as DELETE };
