import net from 'node:net';

const SOCKET_PATH = '/run/vps-mcp-admin.sock';
const MAX_RESPONSE_BYTES = 7_000_000;

export type AdminPrepareInput = {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  requester: { clientId: string; subject?: string };
};

function brokerRequest<T>(request: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(SOCKET_PATH);
    let response = '';
    let settled = false;
    const finish = (error?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (Buffer.byteLength(response, 'utf8') > MAX_RESPONSE_BYTES) finish(new Error('Administrative broker response exceeded the allowed size'));
    });
    socket.on('end', () => {
      try {
        const payload = JSON.parse(response.trim()) as { result?: T; error?: string };
        if (typeof payload.error === 'string') finish(new Error(payload.error));
        else if (!Object.hasOwn(payload, 'result')) finish(new Error('Administrative broker returned an invalid response'));
        else finish(undefined, payload.result);
      } catch {
        finish(new Error('Administrative broker returned invalid JSON'));
      }
    });
    socket.on('timeout', () => finish(new Error('Administrative broker request timed out')));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') finish(new Error(`Administrative broker is not installed at ${SOCKET_PATH}; run scripts/install-vps-mcp-admin.sh as root`));
      else if (error.code === 'ECONNREFUSED') finish(new Error(`Administrative broker socket exists but is not accepting connections at ${SOCKET_PATH}`));
      else if (error.code === 'EACCES') finish(new Error(`MCP cannot access ${SOCKET_PATH}; verify the vps-mcp socket group and mode`));
      else finish(error);
    });
  });
}

export async function getAdminStatus() {
  try {
    return { installed: true, ...await brokerRequest<{ enabled: boolean; broker: string; approvalTtlSeconds: number; maxTimeoutMs: number; maxOutputBytes: number }>({ action: 'status' }) };
  } catch (error) {
    if (error instanceof Error && error.message.includes('not installed at')) return { installed: false, enabled: false, broker: 'not-installed' };
    throw error;
  }
}

export async function prepareAdminCommand(input: AdminPrepareInput) {
  const command = input.command;
  const cwd = input.cwd ?? '/';
  const timeoutMs = input.timeoutMs ?? 30_000;
  const maxOutputBytes = input.maxOutputBytes ?? 1_048_576;
  if (!command.trim()) throw new Error('Command cannot be empty');
  return await brokerRequest<{
    prepared: true;
    approvalToken: string;
    requestSha256: string;
    command: string;
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
    expiresInSeconds: number;
    requiresSeparateUserApproval: true;
  }>({ action: 'prepare', command, cwd, timeoutMs, maxOutputBytes, requester: input.requester });
}

export async function executeApprovedAdminCommand(approvalToken: string, confirm: boolean, requester: { clientId: string; subject?: string }) {
  return await brokerRequest<{
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
    requestSha256: string;
    durationMs: number;
    auditRecorded: boolean;
    auditError?: string;
  }>({ action: 'execute', approvalToken, confirm, requester }, 920_000);
}
