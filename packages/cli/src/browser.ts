import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

export interface FindBrowserOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean | Promise<boolean>;
}

export interface OpenBrowserOptions extends FindBrowserOptions {
  app?: boolean;
  spawnFn?: typeof spawn;
}

export interface OpenBrowserResult {
  mode: 'app' | 'browser' | 'none';
  browser?: string;
}

const MACOS_CHROMIUM_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

const LINUX_CHROMIUM_BINS = [
  'google-chrome',
  'chromium',
  'chromium-browser',
  'microsoft-edge',
  'brave-browser',
];

function getEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

async function defaultExists(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return false;
    }
    const mode = platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK;
    await access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function getWindowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const pfX86 = getEnvValue(env, 'ProgramFiles(x86)');
  const pf = getEnvValue(env, 'ProgramFiles');
  const localAppData = getEnvValue(env, 'LocalAppData');

  const raw: Array<string | undefined> = [
    pfX86 ? path.win32.join(pfX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : undefined,
    pf ? path.win32.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : undefined,
    pf ? path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    pfX86 ? path.win32.join(pfX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    localAppData
      ? path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : undefined,
    pf ? path.win32.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') : undefined,
    pfX86
      ? path.win32.join(pfX86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      : undefined,
    localAppData
      ? path.win32.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')
      : undefined,
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const item of raw) {
    if (item && !seen.has(item)) {
      seen.add(item);
      candidates.push(item);
    }
  }
  return candidates;
}

function getLinuxCandidates(env: NodeJS.ProcessEnv): string[] {
  const rawPath = getEnvValue(env, 'PATH') ?? '';
  const dirs = rawPath.split(path.posix.delimiter).filter((d) => d.length > 0);
  const candidates: string[] = [];
  for (const bin of LINUX_CHROMIUM_BINS) {
    for (const dir of dirs) {
      candidates.push(path.posix.join(dir, bin));
    }
  }
  return candidates;
}

/**
 * Probes common Chromium-based browser executables in priority order for `--app` window mode.
 */
export async function findAppBrowser(opts: FindBrowserOptions = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? ((p: string) => defaultExists(p, platform));

  let candidates: string[];
  if (platform === 'win32') {
    candidates = getWindowsCandidates(env);
  } else if (platform === 'darwin') {
    candidates = MACOS_CHROMIUM_PATHS;
  } else {
    candidates = getLinuxCandidates(env);
  }

  for (const candidate of candidates) {
    if (await exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function spawnDetached(spawnFn: typeof spawn, cmd: string, args: string[]): boolean {
  try {
    const child = spawnFn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // Ignore browser launch errors in headless environments
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens `url` in a standalone Chromium `--app` window when `opts.app` is true and a compatible
 * browser is detected, falling back gracefully to the OS default browser opener.
 */
export async function openBrowser(
  url: string,
  opts: OpenBrowserOptions = {},
): Promise<OpenBrowserResult> {
  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawnFn ?? spawn;

  if (opts.app) {
    const browser = await findAppBrowser({ ...opts, platform });
    if (browser && spawnDetached(spawnFn, browser, [`--app=${url}`])) {
      return { mode: 'app', browser };
    }
  }

  const ok =
    platform === 'win32'
      ? spawnDetached(spawnFn, 'cmd', ['/c', 'start', '', url])
      : platform === 'darwin'
        ? spawnDetached(spawnFn, 'open', [url])
        : spawnDetached(spawnFn, 'xdg-open', [url]);

  return ok ? { mode: 'browser' } : { mode: 'none' };
}
