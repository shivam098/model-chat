import sharp from "sharp";
import type { ModelInfo } from "@github/copilot-sdk";
import { IMAGE_STAGE, type NativeImage } from "./contracts";
import type { Store } from "./store";

/**
 * Copilot's built-in image tool (GPT Image models). It is the only built-in tool Model Chat admits, in ordinary chats whose
 * account may use web search, never while acting as another user. Images come back in the tool result, not on disk
 * (saveToDisk is off), and are saved once, as generated files in the chat's media folder.
 */
export const IMAGE_TOOL = "image_generation";
export { IMAGE_STAGE };
export type ImageAccess = "available" | "unavailable";
export interface GeneratedImage { bytes: Buffer; mimeType: string; prompt: string; edit: boolean; credits?: number }

export function imageInstruction(codeTool: boolean) {
  return `You can also make pictures with ${IMAGE_TOOL}: it creates or edits one PNG with Copilot's image model, using the user's AI credits. Use it when the user asks for a picture, photo, illustration, painting, logo, icon, poster or other artwork, or asks to change an attached image or one you made. ${codeTool ? "Draw charts, plots, graphs, data diagrams and anything computed with run_python instead" : "Charts, plots and data diagrams need exact data, so describe them in text or Markdown tables"}; never use ${IMAGE_TOOL} for them. To edit an image, pass its image_id in input_images; images you made in your previous reply are attached again for this. Make one image unless the user asks for more. The image appears in your reply automatically, so don't link to it, embed it or mention a path; say briefly what you made. If ${IMAGE_TOOL} reports an error (a policy, plan, access, safety or quota problem), tell the user plainly what it said and don't try to draw the picture another way.`;
}
export const IMAGES_UNAVAILABLE = "Image generation isn't available to this Copilot account right now: its plan or its organization's policy doesn't allow Copilot's image model. If the user asks for a picture, say so plainly in one sentence. You may offer a chart or diagram drawn with code instead, if you have a code tool.";

/** A short file name from what was asked, such as "cow-in-paris-eiffel-tower.png". */
export function imageFileName(prompt: string, index: number, edit: boolean, mimeType = "image/png") {
  const words = prompt.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const ignored = new Set(["a", "an", "the", "of", "and", "with", "image", "picture", "photo", "please", "make", "create", "generate", "draw", "showing",
    "me", "my", "i", "you", "it", "its", "it's", "can", "could", "would", "will", "now", "some", "for", "to", "us", "keep", "everything", "else", "same", "this", "that", "is", "be", "behind"]);
  let stem = "";
  for (const word of words.filter(item => !ignored.has(item))) {
    if ((stem ? stem.length + 1 : 0) + word.length > 40) break;
    stem = stem ? `${stem}-${word}` : word;
  }
  stem ||= edit ? "edited-image" : "image";
  if (edit && !stem.startsWith("edited")) stem = `${stem}-edited`;
  return `${stem}${index > 1 ? `-${index}` : ""}.${IMAGE_EXTENSIONS[mimeType] ?? "png"}`;
}
export const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** The images in an image-tool result: content blocks first, then binary results meant for the model. */
export function resultImages(result: { contents?: unknown[]; binaryResultsForLlm?: unknown[] } | undefined) {
  const found: { bytes: Buffer; mimeType: string }[] = [];
  const seen = new Set<string>();
  for (const item of [...(result?.contents ?? []), ...(result?.binaryResultsForLlm ?? [])]) {
    const block = item as { type?: string; data?: unknown; mimeType?: unknown };
    if (block?.type !== "image" || typeof block.data !== "string" || typeof block.mimeType !== "string" || !/^image\/(png|jpeg|webp)$/.test(block.mimeType)) continue;
    if (seen.has(block.data)) continue;
    seen.add(block.data);
    const bytes = Buffer.from(block.data, "base64");
    if (bytes.length) found.push({ bytes, mimeType: block.mimeType });
  }
  return found;
}

/**
 * Images the image tool made in the reply just before this message, attached again so "make it darker" can edit them.
 * Shrunk to the model's image limits when needed (the originals stay untouched in the media folder).
 */
export async function previousImages(store: Store, userId: string, chatId: string, lastReplyId: string | undefined, model: ModelInfo, room: number): Promise<NativeImage[]> {
  const limits = model.capabilities.limits.vision;
  if (!lastReplyId || room < 1 || !model.capabilities.supports.vision || !limits) return [];
  const ids = (store.db.prepare("SELECT f.id FROM app_file f JOIN app_file_job j ON j.fileId=f.id WHERE f.chatId=? AND f.messageId=? AND j.stage=? ORDER BY f.createdAt,f.rowid").all(chatId, lastReplyId, IMAGE_STAGE) as { id: string }[]).map(row => row.id);
  const images: NativeImage[] = [];
  for (const id of ids.slice(-room)) {
    try {
      const file = store.file(userId, chatId, id);
      let bytes = file.bytes, mimeType = file.mimeType || "image/png";
      if (bytes.length > limits.max_prompt_image_size || !limits.supported_media_types.includes(mimeType)) {
        bytes = await sharp(bytes, { limitInputPixels: 64_000_000 }).resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
        mimeType = "image/jpeg";
        if (bytes.length > limits.max_prompt_image_size || !limits.supported_media_types.includes(mimeType)) continue;
      }
      images.push({ type: "blob", mimeType, data: bytes.toString("base64"), displayName: file.name });
    } catch { /* Missing from the media folder or unreadable: the model just won't see it. */ }
  }
  return images;
}
