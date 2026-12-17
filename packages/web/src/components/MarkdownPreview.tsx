import { useState } from 'preact/hooks';

export interface MarkdownPreviewProps {
  markdown: string;
}

/**
 * Monospace preview of exported `main.md` with quick clipboard copy.
 */
export function MarkdownPreview({ markdown }: MarkdownPreviewProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard rejection in unsupported environments.
    }
  };

  return (
    <div class="markdown-preview">
      <div class="markdown-preview-toolbar">
        <span class="mono">main.md</span>
        <button type="button" class="btn btn-sm" onClick={() => void handleCopy()}>
          {copied ? '已复制 ✓' : '复制 Markdown'}
        </button>
      </div>
      <pre class="markdown-preview-code">
        <code>{markdown}</code>
      </pre>
    </div>
  );
}
