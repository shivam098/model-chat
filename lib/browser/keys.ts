/**
 * Turns a key pressed in the live view into what the remote browser receives. Keys on the US layout's main block go as real key
 * presses (by their physical position, with Shift, Control, Alt and Meta), so page shortcuts such as Figma's V, Shift+1 or
 * Ctrl+= work and typing still inserts the same characters. Characters the US layout can't produce (é, AltGr symbols, other
 * layouts' punctuation) are inserted as text.
 */
export interface KeyLike { key: string; code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }
export type RemoteKey = { kind: "key"; key: string } | { kind: "text"; text: string };

const US: Record<string, [string, string]> = {
  Space: [" ", " "], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"], Backslash: ["\\", "|"],
  Semicolon: [";", ":"], Quote: ["'", "\""], Comma: [",", "<"], Period: [".", ">"], Slash: ["/", "?"], Backquote: ["`", "~"],
};
for (let index = 0; index < 26; index++) { const letter = String.fromCharCode(97 + index); US[`Key${letter.toUpperCase()}`] = [letter, letter.toUpperCase()]; }
"1!2@3#4$5%6^7&8*9(0)".match(/../g)!.forEach(pair => { US[`Digit${pair[0]}`] = [pair[0], pair[1]]; });
const NAMED = new Set(["Enter", "Backspace", "Tab", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Insert",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"]);

export function remoteKey(event: KeyLike): RemoteKey | null {
  const us = US[event.code];
  const modifiers = [event.ctrlKey && "Control", event.altKey && "Alt", event.metaKey && "Meta"].filter(Boolean) as string[];
  if (event.key.length === 1) {
    const usual = us && (event.key === us[0] || event.key === us[1] || event.key.toLowerCase() === us[0]);
    // Ctrl+Alt with a character the US layout wouldn't give is AltGr typing (for example @ on a German keyboard).
    if (usual || (us && modifiers.length && !(event.ctrlKey && event.altKey))) return { kind: "key", key: [...modifiers, ...(event.shiftKey ? ["Shift"] : []), event.code].join("+") };
    return modifiers.length && !(event.ctrlKey && event.altKey) ? null : { kind: "text", text: event.key };
  }
  if (NAMED.has(event.key)) return { kind: "key", key: [...modifiers, ...(event.shiftKey ? ["Shift"] : []), event.key].join("+") };
  return null;
}

const MODIFIER_NAMES: Record<string, string> = { control: "Control", ctrl: "Control", alt: "Alt", option: "Alt", meta: "Meta", cmd: "Meta", command: "Meta", shift: "Shift", controlormeta: "ControlOrMeta" };
/**
 * A shortcut written by the model ("Shift+1", "Control+a", "!") as the same physical key press a keyboard makes ("Shift+Digit1",
 * "Control+KeyA", "Shift+Digit1"), so pages see the key and code they expect. Named keys (Enter, ArrowDown) pass through.
 */
export function keyCombo(combo: string) {
  const plus = combo.length > 1 && combo.endsWith("++");
  const parts = combo.length === 1 ? [combo] : plus ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
  const last = parts.pop()!;
  const modifiers = parts.filter(Boolean).map(part => MODIFIER_NAMES[part.toLowerCase()] ?? part);
  if (last.length !== 1) return [...modifiers, last].join("+");
  for (const [code, [plain, shifted]] of Object.entries(US)) {
    // A letter means its key whatever its case (Control+A is Ctrl and the A key); other shifted characters need Shift.
    if (last === plain || (/^[A-Z]$/.test(last) && last.toLowerCase() === plain)) return [...modifiers, code].join("+");
    if (last === shifted) return [...modifiers.filter(item => item !== "Shift"), "Shift", code].join("+");
  }
  return [...modifiers, last].join("+");
}