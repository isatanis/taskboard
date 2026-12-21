/**
 * Snippets are cut from Markdown source; drop the marks a two-line preview
 * cannot render. Only marks that Markdown itself would read as such are removed:
 * a `**` or `#` inside ordinary text (`2**8`, `issue # 5`) is content.
 */
export function plainSnippet(snippet: string): string {
  // Code spans are set aside first so their contents are never touched.
  const code: string[] = [];
  return snippet
    .replace(/^[ \t]*```.*$\n?/gm, '')
    .replace(/`([^`\n]+)`/g, (_, body: string) => `\u0000${String(code.push(body) - 1)}\u0000`)
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/gm, '')
    .replace(/(?<![\w*])\*\*(?=\S)([^\n]*?[^\s*])\*\*(?![\w*])/g, '$1')
    .replace(/\u0000(\d+)\u0000/g, (_, index: string) => code[Number(index)] ?? '');
}
