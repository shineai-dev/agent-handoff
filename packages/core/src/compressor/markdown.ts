/**
 * Truncates `text` to fit within `maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function truncateUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }

  let usedBytes = 0;
  let endCodeUnits = 0;

  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > maxBytes) {
      return { text: text.slice(0, endCodeUnits), truncated: true };
    }
    usedBytes += chBytes;
    endCodeUnits += ch.length;
  }

  return { text, truncated: false };
}

/**
 * Wraps `content` in a Markdown fenced code block using enough backticks
 * so any embedded backtick runs inside `content` cannot prematurely close it.
 */
export function codeFence(content: string, lang?: string): string {
  let longestRun = 0;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longestRun) {
        longestRun = run.length;
      }
    }
  }

  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const header = lang ? `${fence}${lang}` : fence;

  if (content.length === 0) {
    return `${header}\n${fence}`;
  }

  const body = content.endsWith('\n') ? content : `${content}\n`;
  return `${header}\n${body}${fence}`;
}
