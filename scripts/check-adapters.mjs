import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = path.join(ROOT_DIR, 'packages', 'cli', 'dist', 'index.js');

const REQUIRED_ADAPTER_IDS = [
  'antigravity',
  'codex',
  'workbuddy',
  'dsh',
  'codebuddy',
  'claude',
  'opencode',
  'pi',
];

if (!existsSync(CLI_ENTRY)) {
  console.error(`Adapter check failed: ${CLI_ENTRY} not found. Run "pnpm build" first.`);
  process.exit(1);
}

const stdout = execFileSync(process.execPath, [CLI_ENTRY, 'plugins', '--json'], {
  cwd: ROOT_DIR,
  encoding: 'utf8',
});

let parsed;
try {
  parsed = JSON.parse(stdout);
} catch (err) {
  console.error(`Adapter check failed: invalid JSON output from CLI plugins command: ${err}`);
  process.exit(1);
}

const loadErrors = Array.isArray(parsed?.loadErrors) ? parsed.loadErrors : null;
const plugins = Array.isArray(parsed?.plugins) ? parsed.plugins : null;

if (!loadErrors || !plugins) {
  console.error('Adapter check failed: JSON output missing "plugins" or "loadErrors" array.');
  process.exit(1);
}

if (loadErrors.length > 0) {
  console.error(`Adapter check failed: ${loadErrors.length} plugin load error(s):`);
  for (const err of loadErrors) {
    console.error(`  - ${err?.source ?? 'unknown'}: ${err?.message ?? String(err)}`);
  }
  process.exit(1);
}

const registeredIds = new Set(plugins.map((p) => p?.id).filter((id) => typeof id === 'string'));
const missingIds = REQUIRED_ADAPTER_IDS.filter((id) => !registeredIds.has(id));

if (missingIds.length > 0) {
  console.error(`Adapter check failed: missing built-in adapter(s): ${missingIds.join(', ')}`);
  process.exit(1);
}

console.log(
  `Adapter check passed: ${REQUIRED_ADAPTER_IDS.length} built-in adapters registered (${REQUIRED_ADAPTER_IDS.join(', ')}), 0 load errors.`,
);
