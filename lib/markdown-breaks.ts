/** The part of a Markdown syntax tree this plugin looks at (mdast nodes). */
type MdNode = { type: string; value?: string; children?: MdNode[] };

/**
 * A remark plugin: a single line break inside a paragraph shows as a line break (as in ChatGPT and Gemini) instead of joining the
 * lines into one, so "one per line" answers stay one per line. Code blocks and inline code keep their own text (they hold a value,
 * not text children), and table cells can't contain line breaks.
 */
export function remarkLineBreaks() {
  const walk = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap(child => {
      if (child.type === "text" && child.value?.includes("\n")) {
        return child.value.split(/\r?\n/).flatMap((line, index): MdNode[] => index ? [{ type: "break" }, { type: "text", value: line }] : [{ type: "text", value: line }]);
      }
      walk(child);
      return [child];
    });
  };
  return (tree: MdNode) => { walk(tree); };
}
