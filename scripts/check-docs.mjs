import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ROOT_DOC_FILES = ['README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'SECURITY.md'];
const DOC_DIRS = ['docs/en', 'docs/zh-CN'];

function collectMarkdownFiles(dirAbs) {
  const results = [];
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const fullPath = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripCodeBlocksAndInlineCode(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let activeFenceChar = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFenceChar) {
        activeFenceChar = marker[0];
        activeFenceLen = marker.length;
        kept.push('');
        continue;
      }
      if (marker[0] === activeFenceChar && marker.length >= activeFenceLen) {
        activeFenceChar = null;
        activeFenceLen = 0;
        kept.push('');
        continue;
      }
    }
    if (activeFenceChar) {
      kept.push('');
    } else {
      // Mask inline code spans on the line so `[text](example)` inside backticks isn't checked.
      kept.push(line.replace(/`[^`\n]+`/g, ''));
    }
  }

  return kept;
}

function normalizeLinkTarget(rawTarget) {
  let target = rawTarget.trim();
  if (target.startsWith('<') && target.includes('>')) {
    target = target.slice(1, target.indexOf('>')).trim();
  } else {
    // Strip optional title suffix: path/to/file.md "Title"
    const wsIdx = target.search(/\s/);
    if (wsIdx !== -1) {
      target = target.slice(0, wsIdx);
    }
  }

  if (
    target.length === 0 ||
    target.startsWith('#') ||
    /^(?:https?:|mailto:|tel:|data:)/i.test(target)
  ) {
    return null;
  }

  const hashIdx = target.indexOf('#');
  if (hashIdx !== -1) {
    target = target.slice(0, hashIdx);
  }
  const queryIdx = target.indexOf('?');
  if (queryIdx !== -1) {
    target = target.slice(0, queryIdx);
  }

  if (target.length === 0) {
    return null;
  }

  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

const docFiles = [];
for (const rel of ROOT_DOC_FILES) {
  const abs = path.join(ROOT_DIR, rel);
  if (existsSync(abs)) {
    docFiles.push(abs);
  }
}
for (const relDir of DOC_DIRS) {
  const absDir = path.join(ROOT_DIR, relDir);
  if (existsSync(absDir)) {
    docFiles.push(...collectMarkdownFiles(absDir).sort());
  }
}

const brokenLinks = [];
let checkedLinks = 0;

for (const mdFile of docFiles) {
  const relFile = path.relative(ROOT_DIR, mdFile).replace(/\\/g, '/');
  const lines = stripCodeBlocksAndInlineCode(readFileSync(mdFile, 'utf8'));
  const linkRegex = /!?\[[^\]]*\]\(([^)\n]+)\)/g;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    linkRegex.lastIndex = 0;
    let match;
    while ((match = linkRegex.exec(line)) !== null) {
      const target = normalizeLinkTarget(match[1]);
      if (!target) {
        continue;
      }
      checkedLinks += 1;
      const resolved = path.resolve(path.dirname(mdFile), target);
      if (!existsSync(resolved)) {
        brokenLinks.push(`${relFile}:${i + 1}: broken link/image "${target}"`);
      }
    }
  }
}

if (brokenLinks.length > 0) {
  console.error(`Docs check failed with ${brokenLinks.length} broken link(s):`);
  for (const err of brokenLinks) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Docs check passed: inspected ${docFiles.length} markdown file(s), verified ${checkedLinks} relative link(s)/image(s).`,
);
