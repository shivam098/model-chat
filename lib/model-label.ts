/**
 * A model's display name: its catalogue name, or (while the catalogue is loading, or for a model no longer offered) one made from its
 * id, for example "claude-haiku-5.5" → "Claude Haiku 5.5" and "gpt-6-luna" → "GPT-6 Luna".
 */
export function modelLabel(id: string, models?: readonly { id: string; name?: string }[]) {
  return models?.find(model => model.id === id)?.name || readableModelId(id);
}
export function readableModelId(id: string) {
  const words: string[] = [];
  for (const part of id.split(/[-_\s]+/).filter(Boolean)) {
    const lower = part.toLowerCase();
    if (/^\d/.test(part) && words.at(-1) === "GPT") words[words.length - 1] = `GPT-${part}`;
    else if (lower === "gpt" || lower === "mai") words.push(lower.toUpperCase());
    else words.push(/^\d/.test(part) ? part : part[0].toUpperCase() + part.slice(1));
  }
  return words.join(" ") || id;
}
