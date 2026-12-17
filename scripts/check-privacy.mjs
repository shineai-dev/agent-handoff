import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAFE_HOME_USERNAMES = new Set([
  'alice',
  'bob',
  'dev',
  'user',
  'test',
  'runner',
  'example',
  'your-user',
  'username',
  'me',
  'work',
  'ci',
  'agent',
]);

const SKIP_CONTENT_FILES = new Set([
  'pnpm-lock.yaml',
  'scripts/check-privacy.mjs',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf',
  '.zip',
  '.gz',
  '.zst',
  '.wasm',
  '.mp4',
  '.mov',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
]);

const FORBIDDEN_FILE_PATTERNS = [
  { label: 'tracked .env file', match: (base) => base === '.env' },
  {
    label: 'tracked .env.* file',
    match: (base) => base.startsWith('.env.') && base !== '.env.example',
  },
  {
    label: 'tracked SQLite/DB file',
    match: (base) => /\.sqlite(?:[^/]*)$/i.test(base) || /\.db$/i.test(base),
  },
  {
    label: 'tracked key/certificate file',
    match: (base) => /\.(?:pem|key|p12|pfx)$/i.test(base),
  },
];

const SECRET_RULES = [
  {
    name: 'private-key',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    name: 'sk-token',
    regex: /\bsk-[A-Za-z0-9_-]{20,}/,
  },
  {
    name: 'github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  },
  {
    name: 'aws-access-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    name: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}/,
  },
];

const HOME_PATH_REGEX =
  /(?:^|[^A-Za-z0-9_])((?:[A-Za-z]:[\\/]+|\/)(?:Users|home)[\\/]+([A-Za-z0-9._-]+))/gi;

function listTrackedFiles() {
  const stdout = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout
    .split('\0')
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, '/'));
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

const trackedFiles = listTrackedFiles();
const findings = [];
let scannedTextFiles = 0;

for (const relPath of trackedFiles) {
  const baseName = path.posix.basename(relPath);

  for (const rule of FORBIDDEN_FILE_PATTERNS) {
    if (rule.match(baseName)) {
      findings.push(`${relPath}: [forbidden-file] ${rule.label}`);
    }
  }

  if (SKIP_CONTENT_FILES.has(relPath)) {
    continue;
  }

  const ext = path.posix.extname(baseName).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    continue;
  }

  const absPath = path.join(ROOT_DIR, relPath);
  if (!existsSync(absPath)) {
    continue;
  }

  const rawBuf = readFileSync(absPath);
  if (isBinaryBuffer(rawBuf)) {
    continue;
  }

  scannedTextFiles += 1;
  const lines = rawBuf.toString('utf8').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    for (const rule of SECRET_RULES) {
      if (rule.regex.test(line)) {
        findings.push(`${relPath}:${lineNo}: [${rule.name}] potential secret detected`);
      }
    }

    HOME_PATH_REGEX.lastIndex = 0;
    let match;
    while ((match = HOME_PATH_REGEX.exec(line)) !== null) {
      const matchedPath = match[1];
      const userName = match[2];
      // Ignore `/home/...` matches in lowercase when they are clearly not a POSIX user home? No, check username against safe set.
      if (!SAFE_HOME_USERNAMES.has(userName.toLowerCase())) {
        findings.push(
          `${relPath}:${lineNo}: [personal-home-path] hardcoded user path "${matchedPath}"`,
        );
      }
    }
  }
}

if (findings.length > 0) {
  console.error(`Privacy check failed with ${findings.length} finding(s):`);
  for (const finding of findings) {
    console.error(`  - ${finding}`);
  }
  process.exit(1);
}

console.log(
  `Privacy check passed: inspected ${trackedFiles.length} tracked files (${scannedTextFiles} text files scanned, 0 findings).`,
);
