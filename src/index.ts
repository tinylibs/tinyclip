import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';

const TIMEOUT = 3000;

function decodeChunk(
  decoder: StringDecoder,
  chunk: Buffer | Uint8Array | string
): string {
  return typeof chunk === 'string'
    ? decoder.end() + chunk
    : decoder.write(chunk);
}

function checkUnixCommandExists(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn('which', [command]);
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}

type Command = [string, Array<string>];

/**
 * Builds an Error describing a clipboard tool that exited with a non-zero code,
 * surfacing the command, exit code and any stderr output as the failure cause.
 */
function createUnknownError(
  command: Command,
  code: number | null,
  stderr: string
): Error {
  const trimmed = stderr.trim();
  const details = [
    `command \`${command[0]}\` exited with code ${code ?? 'unknown'}`,
    trimmed && `stderr: ${trimmed}`
  ]
    .filter(Boolean)
    .join('. ');
  return new Error(details);
}

// The `.exe` suffix is required by WSL and harmless on Windows itself.
const WINDOWS_READ_COMMAND: Command = [
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-Clipboard'
  ]
];

async function getReadCommand(): Promise<Command | undefined> {
  switch (process.platform) {
    case 'darwin':
      return ['pbpaste', []];
    case 'win32':
      return WINDOWS_READ_COMMAND;
    case 'linux':
    case 'freebsd':
    case 'openbsd':
      if (process.env.WSL_DISTRO_NAME) {
        return WINDOWS_READ_COMMAND;
      }
      if (process.env.WAYLAND_DISPLAY) {
        return ['wl-paste', []];
      }
      if (await checkUnixCommandExists('xsel')) {
        return ['xsel', ['--clipboard', '--output']];
      }
      return ['xclip', ['-selection', 'clipboard', '-o']];
    case 'android':
      return ['termux-clipboard-get', []];
    default:
      return undefined;
  }
}

/**
 * Reads text from the clipboard.
 */
export function readText(): Promise<string> {
  return new Promise(async (resolve, reject) => {
    const command = await getReadCommand();
    if (!command) {
      return reject(new Error('No clipboard tool found'));
    }

    const proc = spawn(...command, {
      signal: AbortSignal.timeout(TIMEOUT)
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer | Uint8Array | string) => {
      stdout += decodeChunk(stdoutDecoder, chunk);
    });
    proc.stderr.on('data', (chunk: Buffer | Uint8Array | string) => {
      stderr += decodeChunk(stderrDecoder, chunk);
    });
    proc.on('error', (cause) =>
      reject(
        new Error('An error occurred while reading from clipboard', {cause})
      )
    );
    proc.on('close', (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      code === 0
        ? resolve(stdout.trim())
        : reject(createUnknownError(command, code, stderr));
    });
  });
}

// The `.exe` suffix is required by WSL and harmless on Windows itself.
const WINDOWS_WRITE_COMMAND: Command = [
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    // `Set-Clipboard` rejects empty input, so clear the clipboard instead
    // when there is nothing to write (e.g. `writeText('')`).
    '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); $text = [Console]::In.ReadToEnd(); if ($text.Length -gt 0) { $text | Set-Clipboard } else { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear() }'
  ]
];

async function getWriteCommand(): Promise<Command | undefined> {
  switch (process.platform) {
    case 'darwin':
      return ['pbcopy', []];
    case 'win32':
      return WINDOWS_WRITE_COMMAND;
    case 'linux':
    case 'freebsd':
    case 'openbsd':
      if (process.env.WSL_DISTRO_NAME) {
        return WINDOWS_WRITE_COMMAND;
      }
      if (process.env.WAYLAND_DISPLAY) {
        return ['wl-copy', []];
      }
      if (await checkUnixCommandExists('xsel')) {
        return ['xsel', ['--clipboard', '--input']];
      }
      return ['xclip', ['-selection', 'clipboard', '-i']];
    case 'android':
      return ['termux-clipboard-set', []];
    default:
      return undefined;
  }
}

/**
 * Writes text to the clipboard.
 */
export function writeText(text: string): Promise<void> {
  return new Promise(async (resolve, reject) => {
    const command = await getWriteCommand();
    if (!command) {
      return reject(new Error('No clipboard tool found'));
    }

    const proc = spawn(...command, {
      stdio: ['pipe', 'ignore', 'pipe'],
      signal: AbortSignal.timeout(TIMEOUT)
    });

    const stderrDecoder = new StringDecoder('utf8');
    let stderr = '';
    let writeError: Error | undefined;
    proc.stderr.on('data', (chunk: Buffer | Uint8Array | string) => {
      stderr += decodeChunk(stderrDecoder, chunk);
    });
    proc.on('error', (cause) =>
      reject(new Error('An error occurred while copying', {cause}))
    );
    proc.stdin.on('error', (cause) => {
      writeError = new Error('An error occurred while copying', {cause});
    });
    // Use 'exit' rather than 'close': some tools (e.g. xclip) daemonize a child
    // that keeps the stderr pipe open, so 'close' would never fire.
    proc.on('exit', (code) => {
      // The daemonized child inherits the stderr pipe, keeping it (and the event
      // loop) open after the parent exits. Destroy it so callers can exit cleanly.
      proc.stderr?.destroy();
      if (code !== 0) {
        stderr += stderrDecoder.end();
        return reject(createUnknownError(command, code, stderr));
      }
      writeError ? reject(writeError) : resolve();
    });

    proc.stdin.write(text);
    proc.stdin.end();
  });
}
