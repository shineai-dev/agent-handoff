import { spawn } from 'node:child_process';

const DEFAULT_CLIPBOARD_TIMEOUT_MS = 3000;

function runClipboardCommand(
  command: string,
  args: string[],
  text: string,
  timeoutMs = DEFAULT_CLIPBOARD_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(ok);
    };

    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    } catch {
      finish(false);
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures on exited child
      }
      finish(false);
    }, timeoutMs);

    child.on('error', () => {
      finish(false);
    });

    child.on('close', (code) => {
      finish(code === 0);
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when command exits before reading stdin
    });

    try {
      child.stdin.end(text, 'utf8');
    } catch {
      finish(false);
    }
  });
}

function clipboardCandidates(platform: NodeJS.Platform): Array<[string, string[]]> {
  if (platform === 'win32') {
    return [['clip.exe', []]];
  }
  if (platform === 'darwin') {
    return [['pbcopy', []]];
  }
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

/**
 * Copies text to the system clipboard across Windows, macOS, and Linux,
 * returning `false` cleanly if no clipboard utility is available.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    for (const [cmd, args] of clipboardCandidates(process.platform)) {
      if (await runClipboardCommand(cmd, args, text)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
