import stripAnsi from 'strip-ansi';
import type { CompressInput, CompressResult, OutputCompressor } from '../types.js';
import { truncateUtf8 } from './markdown.js';

export interface DefaultCompressorOptions {
  maxLines?: number;
  headLines?: number;
  tailLines?: number;
  maxBytes?: number;
}

const DEFAULT_MAX_LINES = 30;
const DEFAULT_HEAD_LINES = 8;
const DEFAULT_TAIL_LINES = 12;
const DEFAULT_MAX_BYTES = 16 * 1024;

const GIT_CMD_RE = /\bgit\s+(status|diff|log)\b/i;
const GIT_HINT_LINE_RE = /^\s*\(use "git .*\)\s*$/;
const TEST_RUNNER_RE =
  /\b(vitest|jest|pytest|go\s+test|cargo\s+test|npm\s+test|pnpm\s+(?:-\S+\s+)*test|yarn\s+(?:-\S+\s+)*test)\b/i;
const LINTER_TYPECHECK_RE = /\b(eslint|ruff|flake8|mypy|tsc)\b/i;
const PKG_BUILD_RE =
  /\b(?:npm\s+(?:install|i|ci|run\s+build)|pnpm\s+(?:install|i|add|build)|yarn\s+(?:install|add|build)|pip3?\s+install|cargo\s+build|vite\s+build|webpack)\b|^\s*yarn(?:\s+--\S+)*\s*$/i;
const INFRA_CMD_RE = /\b(?:docker\s+(?:build|compose\s+build|ps)|kubectl)\b/i;

const PASSING_TEST_LINE_RE =
  /^\s*(?:[✓✔]|PASS\b|---\s+PASS:|ok\s+\S+|===\s+RUN\b|test\s+.+\.\.\.\s+ok\s*$|\S+::\S+\s+PASSED\b)/;
const ERROR_LINE_RE =
  /\b(FAIL|FAILED|Error|AssertionError|TypeError|ReferenceError|SyntaxError|panic|Traceback)\b|error TS\d+|[✗×❯]|^\s+at\s+/;
const TEST_SUMMARY_LINE_RE =
  /\b(Test Files|Test Suites|Tests|Duration|Snapshots|Ran \d+ tests|test result:|FAILED|Found \d+ errors?)\b/i;

const PKG_BOILERPLATE_RE =
  /^\s*(?:Downloading\b|Downloaded\b|Collecting\b|Using cached\b|Requirement already satisfied:|Fetching\b|Resolving\b|Resolution step|Fetch step|Link step|Progress:\s*resolved|npm http\b|npm timing\b|npm sill\b|idealTree:|reify:|Compiling\b|Checking\b|Blocking waiting for file lock|transforming\b|rendering chunks|computing gzip size|modules by path|asset\s+\S+\s+\[emitted\]|[✓✔]\s+\d+\s+modules transformed)/i;
const PKG_KEEP_RE =
  /\b(error|err!|warn|warning|deprecated|failed|fatal|enoent|eaccess|added \d+ packages|Done in|Successfully installed|Finished\b|built in\b|compiled successfully|Packages:|dependencies:|devDependencies:|up to date)\b|error\[E\d+\]|error TS\d+/i;

const DOCKER_BUILD_CMD_RE = /\bdocker\s+(?:compose\s+)?build\b/i;
const DOCKER_BUILD_BOILERPLATE_RE =
  /^(?:#\d+\s+(?:\[\d+\/\d+\]|\[internal\]|DONE\b|CACHED\b|transferring\b|load metadata\b|sha256:)|--->\s|Removing intermediate container\b|Sending build context\b|(?:[a-f0-9]+:\s*)?(?:Pulling from|Waiting|Downloading|Extracting|Verifying Checksum|Pull complete|Already exists)\b)/i;
const DOCKER_BUILD_KEEP_RE =
  /\b(ERROR|FAILED|fatal|warning|Successfully built|Successfully tagged|naming to|writing image)\b|^\s*#\d+\s+ERROR:/i;

/**
 * Returns true when a shell command is handled by specialized structured rules
 * (git or test runners) rather than generic RTK log/summary compression.
 */
export function isStructuredShellCommand(cmd: string): boolean {
  return GIT_CMD_RE.test(cmd) || TEST_RUNNER_RE.test(cmd);
}

function historyRef(anchorId: string): string {
  return `history-full.md#${anchorId}`;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

/**
 * Strips ANSI escapes, resolves `\r` progress-bar overwrites per line,
 * and collapses 3+ consecutive blank lines into 1.
 */
function normalizeOutputLines(raw: string): string[] {
  const noAnsi = stripAnsi(raw).replace(/\r\n/g, '\n');
  const rawLines = noAnsi.split('\n');
  const resolved = rawLines.map((line) => {
    const trimmedCr = line.replace(/\r+$/, '');
    const lastCr = trimmedCr.lastIndexOf('\r');
    return lastCr === -1 ? trimmedCr : trimmedCr.slice(lastCr + 1);
  });
  return collapseBlankLines(resolved);
}

function collapseBlankLines(lines: string[]): string[] {
  const result: string[] = [];
  let blankBuffer: string[] = [];

  const flushBlanks = () => {
    if (blankBuffer.length >= 3) {
      result.push('');
    } else {
      result.push(...blankBuffer);
    }
    blankBuffer = [];
  };

  for (const line of lines) {
    if (line.trim() === '') {
      blankBuffer.push('');
    } else {
      flushBlanks();
      result.push(line);
    }
  }
  flushBlanks();
  return result;
}

function extractReadTarget(input?: string): string {
  if (!input || !input.trim()) return 'file';
  const trimmed = input.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ['file_path', 'path', 'file', 'target_file', 'AbsolutePath']) {
        const val = parsed[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          return val.trim();
        }
      }
    } catch {
      // Fall through to plain-text target extraction
    }
  }
  return trimmed.split(/\r?\n/)[0].slice(0, 120);
}

function foldHeadTail(
  lines: string[],
  head: number,
  tail: number,
  anchorId: string,
  label = 'lines omitted',
): string[] {
  if (lines.length <= head + tail || lines.length <= 2) {
    return lines;
  }
  const safeHead = Math.max(1, head);
  const safeTail = Math.max(1, tail);
  if (safeHead + safeTail >= lines.length) {
    return lines;
  }
  const omitted = lines.length - safeHead - safeTail;
  return [
    ...lines.slice(0, safeHead),
    `... (${omitted} ${label}, see ${historyRef(anchorId)})`,
    ...lines.slice(lines.length - safeTail),
  ];
}

function compressGitOutput(
  lines: string[],
  anchorId: string,
  maxLines: number,
  headLines: number,
  tailLines: number,
): string[] {
  const withoutHints = collapseBlankLines(
    lines.filter((line) => !GIT_HINT_LINE_RE.test(line)),
  );
  const hintsStripped = lines.length - withoutHints.length;

  if (withoutHints.length > maxLines) {
    const diffHeaders = withoutHints.filter((line) => line.startsWith('diff --git '));
    if (diffHeaders.length > 0) {
      const keptHeaders =
        diffHeaders.length > maxLines
          ? foldHeadTail(diffHeaders, headLines, tailLines, anchorId)
          : diffHeaders;
      const omitted = withoutHints.length - keptHeaders.length;
      const summaryLines = withoutHints.filter((line) =>
        /^\s*\d+\s+files?\s+changed\b/.test(line),
      );
      return [
        ...keptHeaders,
        ...summaryLines,
        `... (${omitted} diff lines omitted, ${diffHeaders.length} files changed, see ${historyRef(anchorId)})`,
      ];
    }
    return foldHeadTail(withoutHints, headLines, tailLines, anchorId);
  }

  if (hintsStripped > 0) {
    return [
      ...withoutHints,
      `... (${hintsStripped} git hint lines omitted, see ${historyRef(anchorId)})`,
    ];
  }

  return withoutHints;
}

function compressTestRunnerOutput(
  lines: string[],
  status: CompressInput['status'],
  anchorId: string,
  maxLines: number,
  headLines: number,
  tailLines: number,
): string[] {
  if (status === 'error') {
    const keepIndices = new Set<number>();
    const tailStart = Math.max(0, lines.length - tailLines);

    for (let i = 0; i < lines.length; i++) {
      if (
        i >= tailStart ||
        ERROR_LINE_RE.test(lines[i]) ||
        TEST_SUMMARY_LINE_RE.test(lines[i])
      ) {
        keepIndices.add(i);
      }
    }

    if (keepIndices.size === lines.length) {
      return lines.length > maxLines
        ? foldHeadTail(lines, headLines, tailLines, anchorId)
        : lines;
    }

    const assembled: string[] = [];
    let lastIncluded = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!keepIndices.has(i)) continue;
      if (lastIncluded !== -1 && i - lastIncluded > 1) {
        const gap = i - lastIncluded - 1;
        assembled.push(`... (${gap} lines omitted, see ${historyRef(anchorId)})`);
      } else if (lastIncluded === -1 && i > 0) {
        assembled.push(`... (${i} lines omitted, see ${historyRef(anchorId)})`);
      }
      assembled.push(lines[i]);
      lastIncluded = i;
    }

    return assembled.length > maxLines
      ? foldHeadTail(assembled, headLines, tailLines, anchorId)
      : assembled;
  }

  const kept: string[] = [];
  let foldedCount = 0;
  for (const line of lines) {
    if (PASSING_TEST_LINE_RE.test(line)) {
      foldedCount++;
    } else {
      kept.push(line);
    }
  }

  const cleaned = collapseBlankLines(kept);
  if (foldedCount > 0) {
    const marker = `... (${foldedCount} passing lines folded, see ${historyRef(anchorId)})`;
    const body =
      cleaned.length > maxLines
        ? foldHeadTail(cleaned, headLines, tailLines, anchorId)
        : cleaned;
    const summaryIdx = body.findIndex((line) => TEST_SUMMARY_LINE_RE.test(line));
    if (summaryIdx >= 0) {
      return [...body.slice(0, summaryIdx), marker, ...body.slice(summaryIdx)];
    }
    return [...body, marker];
  }

  return cleaned.length > maxLines
    ? foldHeadTail(cleaned, headLines, tailLines, anchorId)
    : cleaned;
}

function isCollapsibleRepeatedLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= 4 && /[a-zA-Z0-9]{2,}/.test(trimmed);
}

/**
 * Collapses consecutive identical non-blank lines (2+) and repeated noisy
 * non-blank lines appearing 3+ times across the output with `(× N)`.
 */
function collapseDuplicateLines(lines: string[]): string[] {
  const grouped: { line: string; count: number }[] = [];
  for (const line of lines) {
    const prev = grouped[grouped.length - 1];
    if (prev && line.trim() !== '' && prev.line === line) {
      prev.count++;
    } else {
      grouped.push({ line, count: 1 });
    }
  }

  const totalCounts = new Map<string, number>();
  for (const entry of grouped) {
    if (entry.line.trim() === '') continue;
    totalCounts.set(entry.line, (totalCounts.get(entry.line) ?? 0) + entry.count);
  }

  const emittedRepeated = new Set<string>();
  const result: string[] = [];

  for (const entry of grouped) {
    if (entry.line.trim() === '') {
      result.push(entry.line);
      continue;
    }

    const total = totalCounts.get(entry.line) ?? entry.count;
    if (total >= 3 && isCollapsibleRepeatedLine(entry.line)) {
      if (emittedRepeated.has(entry.line)) continue;
      emittedRepeated.add(entry.line);
      result.push(`${entry.line} (× ${total})`);
      continue;
    }

    if (entry.count >= 2) {
      result.push(`${entry.line} (× ${entry.count})`);
    } else {
      result.push(entry.line);
    }
  }

  return result;
}

function compressPackageBuildOutput(
  lines: string[],
  anchorId: string,
  maxLines: number,
  headLines: number,
  tailLines: number,
): string[] {
  const filtered = lines.filter(
    (line) => !PKG_BOILERPLATE_RE.test(line) || PKG_KEEP_RE.test(line),
  );
  const cleaned = collapseDuplicateLines(collapseBlankLines(filtered));
  const omitted = lines.length - filtered.length;

  if (cleaned.length > maxLines) {
    return foldHeadTail(cleaned, headLines, tailLines, anchorId, 'build/install lines omitted');
  }
  if (omitted > 0) {
    return [
      ...cleaned,
      `... (${omitted} build/install lines omitted, see ${historyRef(anchorId)})`,
    ];
  }
  return cleaned;
}

interface ParsedDiagnostic {
  file: string;
  severity: 'error' | 'warning';
  rule: string;
  displayLine: string;
}

const ESLINT_FILE_RE =
  /^(?:[a-zA-Z]:[\\/]|\/|\.\.?[\\/])?[^\s:]+\.(?:[jt]sx?|mjs|cjs|py|css|scss|vue|svelte|json|ya?ml|md)$/i;
const TSC_PAREN_RE = /^(.+?)\(\d+,\d+\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/i;
const TSC_COLON_RE = /^(.+?):\d+:\d+\s*-\s*(error|warning)\s+(TS\d+):\s*(.+)$/i;
const ESLINT_STYLISH_RE = /^\s+(\d+:\d+)\s+(error|warning)\s+(.+?)\s{2,}(\S+)\s*$/i;
const ESLINT_COMPACT_RE =
  /^(.+?):\s*line\s+\d+,\s*col\s+\d+,\s*(error|warning)\s*-\s*(.+?)\s*\(([^)]+)\)\s*$/i;
const MYPY_RE = /^(.+?):\d+(?::\d+)?:\s*(error|warning):\s*(.+?)(?:\s+\[([^\]]+)\])?$/i;
const RUFF_FLAKE_RE = /^(.+?):\d+(?::\d+)?:\s*([A-Z]+\d+)\s+(.+)$/;
const LINT_SUMMARY_RE = /^\s*(?:✖\s+\d+\s+problems?|Found\s+\d+\s+errors?)/i;

function parseLinterDiagnostics(lines: string[]): {
  diagnostics: ParsedDiagnostic[];
  summaryLines: string[];
} {
  const diagnostics: ParsedDiagnostic[] = [];
  const summaryLines: string[] = [];
  let currentFile: string | undefined;

  for (const line of lines) {
    if (LINT_SUMMARY_RE.test(line)) {
      summaryLines.push(line.trim());
      continue;
    }

    const tscMatch = TSC_PAREN_RE.exec(line) ?? TSC_COLON_RE.exec(line);
    if (tscMatch) {
      diagnostics.push({
        file: tscMatch[1].trim(),
        severity: tscMatch[2].toLowerCase() === 'warning' ? 'warning' : 'error',
        rule: tscMatch[3],
        displayLine: line,
      });
      continue;
    }

    const eslintCompact = ESLINT_COMPACT_RE.exec(line);
    if (eslintCompact) {
      diagnostics.push({
        file: eslintCompact[1].trim(),
        severity: eslintCompact[2].toLowerCase() === 'warning' ? 'warning' : 'error',
        rule: eslintCompact[4].trim(),
        displayLine: line,
      });
      continue;
    }

    const eslintStylish = ESLINT_STYLISH_RE.exec(line);
    if (eslintStylish) {
      const file = currentFile ?? 'unknown';
      diagnostics.push({
        file,
        severity: eslintStylish[2].toLowerCase() === 'warning' ? 'warning' : 'error',
        rule: eslintStylish[4].trim(),
        displayLine: `${file}:${line.trim()}`,
      });
      continue;
    }

    const mypyMatch = MYPY_RE.exec(line);
    if (mypyMatch) {
      diagnostics.push({
        file: mypyMatch[1].trim(),
        severity: mypyMatch[2].toLowerCase() === 'warning' ? 'warning' : 'error',
        rule: mypyMatch[4]?.trim() || 'mypy',
        displayLine: line,
      });
      continue;
    }

    const ruffMatch = RUFF_FLAKE_RE.exec(line);
    if (ruffMatch) {
      diagnostics.push({
        file: ruffMatch[1].trim(),
        severity: 'error',
        rule: ruffMatch[2].trim(),
        displayLine: line,
      });
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length > 0 && !/^\s/.test(line) && ESLINT_FILE_RE.test(trimmed)) {
      currentFile = trimmed;
    }
  }

  return { diagnostics, summaryLines };
}

function compressLinterOutput(
  lines: string[],
  anchorId: string,
  headLines: number,
  tailLines: number,
): string[] {
  if (lines.length <= 25) {
    return lines;
  }

  const { diagnostics, summaryLines } = parseLinterDiagnostics(lines);
  if (diagnostics.length === 0) {
    return foldHeadTail(lines, headLines, tailLines, anchorId);
  }

  const byFile = new Map<string, { errors: number; warnings: number }>();
  const byRule = new Map<string, number>();
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const diag of diagnostics) {
    if (diag.severity === 'warning') {
      totalWarnings++;
    } else {
      totalErrors++;
    }
    const fileEntry = byFile.get(diag.file) ?? { errors: 0, warnings: 0 };
    if (diag.severity === 'warning') {
      fileEntry.warnings++;
    } else {
      fileEntry.errors++;
    }
    byFile.set(diag.file, fileEntry);
    byRule.set(diag.rule, (byRule.get(diag.rule) ?? 0) + 1);
  }

  const keptDiags = diagnostics.slice(0, 12).map((d) => d.displayLine);
  const out: string[] = [...keptDiags];

  if (diagnostics.length > 12) {
    out.push(
      `... (${diagnostics.length - 12} more diagnostics omitted, see ${historyRef(anchorId)})`,
    );
  } else {
    out.push(
      `... (${lines.length - keptDiags.length} lines omitted, see ${historyRef(anchorId)})`,
    );
  }

  out.push(
    `Summary: ${totalErrors} error(s), ${totalWarnings} warning(s) across ${byFile.size} file(s)`,
  );

  const fileSummary = [...byFile.entries()]
    .sort((a, b) => b[1].errors + b[1].warnings - (a[1].errors + a[1].warnings))
    .slice(0, 6)
    .map(([file, c]) => `${file} (${c.errors}E/${c.warnings}W)`)
    .join(', ');
  if (fileSummary) {
    out.push(`Files: ${fileSummary}`);
  }

  const ruleSummary = [...byRule.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([rule, count]) => `${rule} (${count})`)
    .join(', ');
  if (ruleSummary) {
    out.push(`Rules: ${ruleSummary}`);
  }

  for (const summaryLine of summaryLines) {
    out.push(summaryLine);
  }

  return out;
}

function compressInfraOutput(
  lines: string[],
  cmd: string,
  anchorId: string,
  maxLines: number,
  headLines: number,
  tailLines: number,
): string[] {
  if (DOCKER_BUILD_CMD_RE.test(cmd)) {
    const filtered = lines.filter(
      (line) => !DOCKER_BUILD_BOILERPLATE_RE.test(line) || DOCKER_BUILD_KEEP_RE.test(line),
    );
    const cleaned = collapseDuplicateLines(collapseBlankLines(filtered));
    const omitted = lines.length - filtered.length;
    if (cleaned.length > maxLines) {
      return foldHeadTail(cleaned, headLines, tailLines, anchorId, 'docker build lines omitted');
    }
    if (omitted > 0) {
      return [
        ...cleaned,
        `... (${omitted} docker build lines omitted, see ${historyRef(anchorId)})`,
      ];
    }
    return cleaned;
  }

  const header = lines[0] ?? '';
  if (lines.length > 12 && /^\s*(?:CONTAINER ID|NAME)\s+/i.test(header)) {
    const isDockerPs = /\bdocker\s+ps\b/i.test(cmd);
    const unhealthyOrNotable = lines.slice(1).filter((line) => {
      if (line.trim() === '') return false;
      if (isDockerPs) {
        return !/\bUp\b/i.test(line) || /\b(unhealthy|Exited|Restarting|Dead|Paused|Created)\b/i.test(line);
      }
      return (
        !/\b(Running|Completed|Succeeded)\b/i.test(line) ||
        /\b(Error|CrashLoopBackOff|ImagePullBackOff|ErrImagePull|Pending|Terminating|Evicted|Failed|OOMKilled)\b/i.test(line) ||
        /\b0\/\d+\b/.test(line)
      );
    });
    const omittedHealthy = lines.length - 1 - unhealthyOrNotable.length;
    if (omittedHealthy > 0) {
      const result = [
        header,
        ...unhealthyOrNotable,
        `... (${omittedHealthy} healthy/running entries omitted, see ${historyRef(anchorId)})`,
      ];
      return result.length > maxLines
        ? foldHeadTail(result, headLines, tailLines, anchorId)
        : result;
    }
  }

  const collapsed = collapseDuplicateLines(lines);
  return collapsed.length > maxLines
    ? foldHeadTail(collapsed, headLines, tailLines, anchorId)
    : collapsed;
}

function applyToolRules(
  lines: string[],
  originalLines: number,
  input: CompressInput,
  opts: Required<DefaultCompressorOptions>,
): string[] {
  const { anchorId, status, tool } = input;

  if (tool === 'read') {
    if (lines.length > 15) {
      const target = extractReadTarget(input.input);
      return [
        `[Read] ${target} (${originalLines} lines — full content in ${historyRef(anchorId)})`,
      ];
    }
    return lines;
  }

  if (tool === 'edit' || tool === 'write') {
    if (lines.length > 30) {
      return foldHeadTail(lines, 15, 10, anchorId);
    }
    return lines;
  }

  if (tool === 'search') {
    if (lines.length > 20) {
      const remaining = lines.length - 15;
      return [
        ...lines.slice(0, 15),
        `... (${remaining} more matches, see ${historyRef(anchorId)})`,
      ];
    }
    return lines;
  }

  if (tool === 'shell') {
    const cmd = (input.shell ?? input.input ?? '').trim();
    if (GIT_CMD_RE.test(cmd)) {
      return compressGitOutput(lines, anchorId, opts.maxLines, opts.headLines, opts.tailLines);
    }
    if (LINTER_TYPECHECK_RE.test(cmd)) {
      return compressLinterOutput(lines, anchorId, opts.headLines, opts.tailLines);
    }
    if (TEST_RUNNER_RE.test(cmd)) {
      return compressTestRunnerOutput(
        lines,
        status,
        anchorId,
        opts.maxLines,
        opts.headLines,
        opts.tailLines,
      );
    }
    if (PKG_BUILD_RE.test(cmd)) {
      return compressPackageBuildOutput(
        lines,
        anchorId,
        opts.maxLines,
        opts.headLines,
        opts.tailLines,
      );
    }
    if (INFRA_CMD_RE.test(cmd)) {
      return compressInfraOutput(
        lines,
        cmd,
        anchorId,
        opts.maxLines,
        opts.headLines,
        opts.tailLines,
      );
    }
  }

  const collapsed = collapseDuplicateLines(lines);
  if (collapsed.length > opts.maxLines) {
    return foldHeadTail(collapsed, opts.headLines, opts.tailLines, anchorId);
  }
  return collapsed;
}

function enforceByteBudget(
  text: string,
  maxBytes: number,
  anchorId: string,
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }

  const notice = `\n... (truncated to ${maxBytes} bytes, see ${historyRef(anchorId)})`;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  if (maxBytes <= noticeBytes) {
    return truncateUtf8(text, maxBytes).text;
  }

  const { text: prefix } = truncateUtf8(text, maxBytes - noticeBytes);
  return `${prefix}${notice}`;
}

/**
 * Creates a deterministic, zero-LLM output compressor inspired by RTK.
 */
export function createDefaultCompressor(
  opts: DefaultCompressorOptions = {},
): OutputCompressor {
  const resolved: Required<DefaultCompressorOptions> = {
    maxLines: opts.maxLines ?? DEFAULT_MAX_LINES,
    headLines: opts.headLines ?? DEFAULT_HEAD_LINES,
    tailLines: opts.tailLines ?? DEFAULT_TAIL_LINES,
    maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
  };

  return {
    name: 'default',
    compress(input: CompressInput): CompressResult {
      const originalLines = countLines(input.output);
      const normalizedLines = normalizeOutputLines(input.output);
      const compressedLines = applyToolRules(
        normalizedLines,
        originalLines,
        input,
        resolved,
      );
      const joined = compressedLines.join('\n');
      const finalText = enforceByteBudget(joined, resolved.maxBytes, input.anchorId);

      return {
        text: finalText,
        compressed: finalText !== input.output,
        originalLines,
        keptLines: countLines(finalText),
        engine: 'builtin',
      };
    },
  };
}
