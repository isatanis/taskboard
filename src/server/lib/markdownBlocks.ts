/**
 * Keeps free text (agent or owner written, possibly multi-line) inside its
 * own Markdown block, so it cannot merge into or fake a neighbouring section.
 */
export function quoteBlock(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

export function listItem(text: string): string {
  return `- ${text.split(/\r\n?|\n/).join('\n  ')}`;
}
