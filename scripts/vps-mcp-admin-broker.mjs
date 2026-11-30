#!/usr/bin/node
import { appendFile, mkdir, realpath, stat } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

export const SOCKET_PATH = '/run/vps-mcp-admin.sock';
export const DISABLED_PATH = '/etc/vps-mcp/admin-execution.disabled';
export const AUDIT_PATH = '/var/log/vps-mcp/admin-execution.jsonl';
export const MAX_COMMAND_BYTES = 20_000;
export const MAX_OUTPUT_BYTES = 1_048_576;
export const MAX_TIMEOUT_MS = 900_000;
export const APPROVAL_TTL_MS = 5 * 60_000;
const MAX_AUDIT_OUTPUT_BYTES = 64 * 1024;
const approvals = new Map();
let commandInProgress = false;

function bounded(value, max) {
  const text = String(value ?? '');
  return Buffer.byteLength(text, 'utf8') <= max ? text : Buffer.from(text).subarray(0, max).toString('utf8');
}

export function validateRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Request must be an object');
  if (typeof value.action !== 'string') throw new Error('Action is required');
  if (value.action === 'status') {
    if (Object.keys(value).length !== 1) throw new Error('Unexpected status request properties');
    return { action: 'status' };
  }
  if (value.action === 'prepare') {
    if (Object.keys(value).sort().join(',') !== 'action,command,cwd,maxOutputBytes,requester,timeoutMs') throw new Error('Prepare request has unexpected or missing properties');
    if (typeof value.command !== 'string' || value.command.trim().length === 0 || Buffer.byteLength(value.command, 'utf8') > MAX_COMMAND_BYTES) throw new Error('Command must contain 1 to 20000 UTF-8 bytes');
    if (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || value.cwd.length > 4096) throw new Error('Working directory must be an absolute path');
    const requester = validateRequester(value.requester);
    if (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > MAX_TIMEOUT_MS) throw new Error(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    if (!Number.isInteger(value.maxOutputBytes) || value.maxOutputBytes < 1 || value.maxOutputBytes > MAX_OUTPUT_BYTES) throw new Error(`maxOutputBytes must be between 1 and ${MAX_OUTPUT_BYTES}`);
    return { action: 'prepare', command: value.command, cwd: value.cwd, requester, timeoutMs: value.timeoutMs, maxOutputBytes: value.maxOutputBytes };
  }
  if (value.action === 'execute') {
    if (Object.keys(value).sort().join(',') !== 'action,approvalToken,confirm,requester') throw new Error('Execute request has unexpected or missing properties');
    if (typeof value.approvalToken !== 'string' || !/^[a-f0-9]{64}$/.test(value.approvalToken)) throw new Error('Invalid approval token');
    if (value.confirm !== true) throw new Error('Explicit confirmation is required');
    const requester = validateRequester(value.requester);
    return { action: 'execute', approvalToken: value.approvalToken, confirm: true, requester };
  }
  throw new Error('Unsupported administrative action');
}

async function isDisabled() {
  try { await stat(DISABLED_PATH); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function audit(entry) {
  await mkdir(path.dirname(AUDIT_PATH), { recursive: true, mode: 0o700 });
  const line = JSON.stringify({ timestamp: new Date().toISOString(), brokerPid: process.pid, ...entry });
  await appendFile(AUDIT_PATH, `${line}\n`, { encoding: 'utf8', mode: 0o600, flag: 'a' });
  console.log(line);
}

function commandDigest(command, cwd, timeoutMs, maxOutputBytes) {
  return createHash('sha256').update(JSON.stringify({ command, cwd, timeoutMs, maxOutputBytes })).digest('hex');
}

function validateRequester(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.clientId !== 'string' || value.clientId.length < 1 || value.clientId.length > 512
    || (value.subject !== undefined && (typeof value.subject !== 'string' || value.subject.length < 1 || value.subject.length > 512))
    || Object.keys(value).some((key) => !['clientId', 'subject'].includes(key))) {
    throw new Error('Requester identity must contain a clientId and optional subject');
  }
  return { clientId: value.clientId, ...(value.subject === undefined ? {} : { subject: value.subject }) };
}

export async function handleRequest(raw, dependencies = {}) {
  const request = validateRequest(JSON.parse(raw));
  const disabled = dependencies.isDisabled ?? isDisabled;
  const writeAudit = dependencies.audit ?? audit;
  const now = dependencies.now ?? Date.now;
  if (request.action === 'status') {
    return { enabled: !(await disabled()), broker: 'vps-mcp-admin-broker', approvalTtlSeconds: APPROVAL_TTL_MS / 1000, maxTimeoutMs: MAX_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES };
  }
  if (await disabled()) throw new Error('Privileged execution is emergency-disabled');
  if (request.action === 'prepare') {
    const cwd = await realpath(request.cwd);
    const cwdStat = await stat(cwd);
    if (!cwdStat.isDirectory()) throw new Error('Working directory is not a directory');
    for (const [token, item] of approvals) if (now() > item.expiresAt) approvals.delete(token);
    if (approvals.size >= 1024) throw new Error('Too many pending approvals; retry after existing approvals expire');
    const approvalToken = randomBytes(32).toString('hex');
    const digest = commandDigest(request.command, cwd, request.timeoutMs, request.maxOutputBytes);
    approvals.set(approvalToken, { command: request.command, cwd, requester: request.requester, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes, digest, expiresAt: now() + APPROVAL_TTL_MS });
    await writeAudit({ event: 'command_prepared', requester: request.requester, command: bounded(request.command, MAX_COMMAND_BYTES), cwd, requestSha256: digest, approvalExpiresAt: new Date(now() + APPROVAL_TTL_MS).toISOString() });
    return { prepared: true, approvalToken, requestSha256: digest, command: request.command, cwd, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes, expiresInSeconds: APPROVAL_TTL_MS / 1000, requiresSeparateUserApproval: true };
  }
  if (commandInProgress) throw new Error('Another privileged command is already running');
  const approval = approvals.get(request.approvalToken);
  if (!approval) throw new Error('Approval token is unknown, expired or already used');
  if (approval.requester.clientId !== request.requester.clientId || approval.requester.subject !== request.requester.subject) throw new Error('Approval token belongs to a different authenticated identity');
  approvals.delete(request.approvalToken);
  if (now() > approval.expiresAt) throw new Error('Approval token has expired; prepare the command again');
  commandInProgress = true;
  const startedAt = Date.now();
  let result;
  try {
    if (await disabled()) throw new Error('Privileged execution was disabled before command execution');
    await writeAudit({ event: 'command_started', requester: approval.requester, uid: process.getuid?.() ?? 0, command: bounded(approval.command, MAX_COMMAND_BYTES), cwd: approval.cwd, requestSha256: approval.digest });
    result = await (dependencies.runCommand ?? runCommand)(approval);
    const durationMs = Date.now() - startedAt;
    let auditRecorded = true;
    let auditError;
    try {
      await writeAudit({ event: 'command_executed', requester: approval.requester, uid: process.getuid?.() ?? 0, command: bounded(approval.command, MAX_COMMAND_BYTES), cwd: approval.cwd, requestSha256: approval.digest, startedAt: new Date(startedAt).toISOString(), durationMs, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, stdout: bounded(result.stdout, MAX_AUDIT_OUTPUT_BYTES), stderr: bounded(result.stderr, MAX_AUDIT_OUTPUT_BYTES) });
    } catch (error) {
      auditRecorded = false;
      auditError = bounded(error.message, 4096);
    }
    return { ...result, requestSha256: approval.digest, durationMs, auditRecorded, ...(auditError ? { auditError } : {}) };
  } catch (error) {
    await writeAudit({ event: 'command_failed', requester: approval.requester, command: bounded(approval.command, MAX_COMMAND_BYTES), cwd: approval.cwd, requestSha256: approval.digest, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, error: bounded(error.message, 4096) }).catch(() => {});
    throw error;
  } finally {
    commandInProgress = false;
  }
}

export async function runCommand(input) {
  return await new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', ['-c', input.command], {
      cwd: input.cwd,
      detached: true,
      env: { HOME: '/root', USER: 'root', LOGNAME: 'root', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', SYSTEMD_COLORS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const collect = (target) => (chunk) => {
      outputBytes += chunk.length;
      const remaining = Math.max(0, input.maxOutputBytes - Buffer.byteLength(stdout) - Buffer.byteLength(stderr));
      if (remaining > 0) {
        const part = chunk.subarray(0, remaining).toString('utf8');
        if (target === 'stdout') stdout += part; else stderr += part;
      }
      if (outputBytes > input.maxOutputBytes) truncated = true;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    let timer;
    let killTimer;
    const killTree = (signal) => { if (child.pid) { try { process.kill(-child.pid, signal); } catch { /* process group already exited */ } } };
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        reject(error);
      }
    });
    timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), 1000);
      killTimer.unref();
    }, input.timeoutMs);
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr, timedOut, truncated });
    });
  });
}

function respond(socket, payload) { if (!socket.destroyed) socket.end(`${JSON.stringify(payload)}\n`); }
function handleConnection(socket) {
  let input = '';
  let handled = false;
  socket.setTimeout(MAX_TIMEOUT_MS + 20_000);
  socket.on('data', async (chunk) => {
    if (handled) { socket.destroy(); return; }
    input += chunk.toString('utf8');
    if (Buffer.byteLength(input, 'utf8') > MAX_COMMAND_BYTES + 16_384) { handled = true; respond(socket, { error: 'Request is too large' }); return; }
    const newline = input.indexOf('\n');
    if (newline < 0) return;
    handled = true;
    if (newline !== input.length - 1) { respond(socket, { error: 'Only one request is allowed per connection' }); return; }
    try { respond(socket, { result: await handleRequest(input.slice(0, newline)) }); }
    catch (error) { respond(socket, { error: bounded(error.message, 4096) }); }
  });
  socket.on('error', () => {});
  socket.on('timeout', () => socket.destroy());
}

function main() {
  if (process.getuid() !== 0) { console.error('Administrative broker must run as root'); process.exit(77); }
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') { console.error('Administrative broker must be started by its systemd socket unit'); process.exit(77); }
  const server = net.createServer(handleConnection);
  server.on('error', (error) => { console.error(error.message); process.exit(1); });
  server.listen({ fd: 3 });
}

if (import.meta.url === `file://${process.argv[1]}`) main();
