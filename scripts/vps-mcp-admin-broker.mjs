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
export const MAX_TASK_GRANT_TTL_MS = 24 * 60 * 60_000;
export const MAX_TASK_COMMANDS = 64;
const MAX_AUDIT_OUTPUT_BYTES = 64 * 1024;
const approvals = new Map();
const taskAuthorizations = new Map();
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
  if (value.action === 'shell') {
    if (Object.keys(value).sort().join(',') !== 'action,command,cwd,maxOutputBytes,requester,timeoutMs') throw new Error('Shell request has unexpected or missing properties');
    if (typeof value.command !== 'string' || !value.command.trim() || Buffer.byteLength(value.command, 'utf8') > MAX_COMMAND_BYTES) throw new Error('Command must contain 1 to 20000 UTF-8 bytes');
    if (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || value.cwd.length > 4096) throw new Error('Working directory must be an absolute path');
    const requester = validateRequester(value.requester);
    if (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > MAX_TIMEOUT_MS) throw new Error(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    if (!Number.isInteger(value.maxOutputBytes) || value.maxOutputBytes < 1 || value.maxOutputBytes > MAX_OUTPUT_BYTES) throw new Error(`maxOutputBytes must be between 1 and ${MAX_OUTPUT_BYTES}`);
    return { action: 'shell', command: value.command, cwd: value.cwd, requester, timeoutMs: value.timeoutMs, maxOutputBytes: value.maxOutputBytes };
  }
  if (value.action === 'authorize-task') {
    if (Object.keys(value).sort().join(',') !== 'action,commands,environment,requester,scope,taskId,ttlSeconds') throw new Error('Task authorization request has unexpected or missing properties');
    const requester = validateRequester(value.requester);
    if (typeof value.taskId !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(value.taskId)) throw new Error('Invalid task ID');
    if (typeof value.scope !== 'string' || value.scope.trim().length < 1 || value.scope.length > 1000) throw new Error('Task scope must contain 1 to 1000 characters');
    if (typeof value.environment !== 'string' || !['development', 'production'].includes(value.environment)) throw new Error('Environment must be development or production');
    if (!Number.isInteger(value.ttlSeconds) || value.ttlSeconds < 60 || value.ttlSeconds * 1000 > MAX_TASK_GRANT_TTL_MS) throw new Error('ttlSeconds must be between 60 and 86400');
    if (!Array.isArray(value.commands) || value.commands.length < 1 || value.commands.length > MAX_TASK_COMMANDS) throw new Error(`Command manifest must contain 1 to ${MAX_TASK_COMMANDS} entries`);
    const commands = value.commands.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'command,cwd,maxExecutions,maxOutputBytes,timeoutMs') throw new Error('Each command manifest entry must contain exactly command, cwd, timeoutMs, maxOutputBytes and maxExecutions');
      if (typeof item.command !== 'string' || !item.command.trim() || Buffer.byteLength(item.command, 'utf8') > MAX_COMMAND_BYTES) throw new Error('Manifest command must contain 1 to 20000 UTF-8 bytes');
      if (typeof item.cwd !== 'string' || !path.isAbsolute(item.cwd) || item.cwd.length > 4096) throw new Error('Manifest working directory must be absolute');
      if (!Number.isInteger(item.timeoutMs) || item.timeoutMs < 1 || item.timeoutMs > MAX_TIMEOUT_MS) throw new Error('Manifest timeoutMs is out of range');
      if (!Number.isInteger(item.maxOutputBytes) || item.maxOutputBytes < 1 || item.maxOutputBytes > MAX_OUTPUT_BYTES) throw new Error('Manifest maxOutputBytes is out of range');
      if (!Number.isInteger(item.maxExecutions) || item.maxExecutions < 1 || item.maxExecutions > 100) throw new Error('Manifest maxExecutions must be between 1 and 100');
      return { command: item.command, cwd: item.cwd, timeoutMs: item.timeoutMs, maxOutputBytes: item.maxOutputBytes, maxExecutions: item.maxExecutions };
    });
    return { action: 'authorize-task', taskId: value.taskId, scope: value.scope, environment: value.environment, ttlSeconds: value.ttlSeconds, commands, requester };
  }
  if (value.action === 'execute-task') {
    if (Object.keys(value).sort().join(',') !== 'action,authorizationToken,commandIndex,requester') throw new Error('Task execution request has unexpected or missing properties');
    if (typeof value.authorizationToken !== 'string' || !/^[a-f0-9]{64}$/.test(value.authorizationToken)) throw new Error('Invalid task authorization token');
    if (!Number.isInteger(value.commandIndex) || value.commandIndex < 0 || value.commandIndex >= MAX_TASK_COMMANDS) throw new Error('Invalid command index');
    return { action: 'execute-task', authorizationToken: value.authorizationToken, commandIndex: value.commandIndex, requester: validateRequester(value.requester) };
  }
  if (value.action === 'revoke-task') {
    if (Object.keys(value).sort().join(',') !== 'action,authorizationToken,requester') throw new Error('Task revocation request has unexpected or missing properties');
    if (typeof value.authorizationToken !== 'string' || !/^[a-f0-9]{64}$/.test(value.authorizationToken)) throw new Error('Invalid task authorization token');
    return { action: 'revoke-task', authorizationToken: value.authorizationToken, requester: validateRequester(value.requester) };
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
    return { enabled: !(await disabled()), broker: 'vps-mcp-admin-broker', approvalTtlSeconds: APPROVAL_TTL_MS / 1000, maxTimeoutMs: MAX_TIMEOUT_MS, maxOutputBytes: MAX_OUTPUT_BYTES, taskAuthorization: true, environment: process.env.VPS_MCP_ENVIRONMENT ?? null };
  }
  if (await disabled()) throw new Error('Privileged execution is emergency-disabled');
  if (request.action === 'shell') {
    if (commandInProgress) throw new Error('Another privileged command is already running');
    const cwd = await realpath(request.cwd);
    const cwdStat = await stat(cwd);
    if (!cwdStat.isDirectory()) throw new Error('Working directory is not a directory');
    commandInProgress = true;
    const startedAt = Date.now();
    const commandInput = { command: request.command, cwd, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes };
    const digest = commandDigest(request.command, cwd, request.timeoutMs, request.maxOutputBytes);
    try {
      if (await disabled()) throw new Error('Privileged execution was emergency-disabled before command execution');
      await writeAudit({ event: 'unrestricted_shell_started', requester: request.requester, uid: process.getuid?.() ?? 0, command: bounded(request.command, MAX_COMMAND_BYTES), cwd, requestSha256: digest });
      const result = await (dependencies.runCommand ?? runCommand)(commandInput);
      const durationMs = Date.now() - startedAt;
      let auditRecorded = true;
      let auditError;
      try {
        await writeAudit({ event: 'unrestricted_shell_executed', requester: request.requester, uid: process.getuid?.() ?? 0, command: bounded(request.command, MAX_COMMAND_BYTES), cwd, requestSha256: digest, durationMs, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, stdout: bounded(result.stdout, MAX_AUDIT_OUTPUT_BYTES), stderr: bounded(result.stderr, MAX_AUDIT_OUTPUT_BYTES) });
      } catch (error) {
        auditRecorded = false;
        auditError = bounded(error.message, 4096);
      }
      return { ...result, requestSha256: digest, durationMs, auditRecorded, ...(auditError ? { auditError } : {}) };
    } catch (error) {
      await writeAudit({ event: 'unrestricted_shell_failed', requester: request.requester, command: bounded(request.command, MAX_COMMAND_BYTES), cwd, requestSha256: digest, durationMs: Date.now() - startedAt, error: bounded(error.message, 4096) }).catch(() => {});
      throw error;
    } finally {
      commandInProgress = false;
    }
  }
  if (request.action === 'authorize-task') {
    const brokerEnvironment = process.env.VPS_MCP_ENVIRONMENT;
    if (!brokerEnvironment || request.environment !== brokerEnvironment) throw new Error(`Task authorization environment mismatch; this broker is configured for ${brokerEnvironment ?? 'unconfigured'}`);
    for (const [token, grant] of taskAuthorizations) if (now() > grant.expiresAt) taskAuthorizations.delete(token);
    if (taskAuthorizations.size >= 1024) throw new Error('Too many active task authorizations; revoke or wait for an existing grant to expire');
    const commands = [];
    for (const item of request.commands) {
      const cwd = await realpath(item.cwd);
      const cwdStat = await stat(cwd);
      if (!cwdStat.isDirectory()) throw new Error('Manifest working directory is not a directory');
      commands.push({ ...item, cwd, executions: 0 });
    }
    const authorizationToken = randomBytes(32).toString('hex');
    const expiresAt = now() + request.ttlSeconds * 1000;
    taskAuthorizations.set(authorizationToken, { taskId: request.taskId, scope: request.scope, environment: request.environment, requester: request.requester, commands, expiresAt });
    try { await writeAudit({ event: 'task_authorization_granted', taskId: request.taskId, scope: request.scope, environment: request.environment, requester: request.requester, commandCount: commands.length, manifestSha256: createHash('sha256').update(JSON.stringify(commands.map(({ command, cwd, timeoutMs, maxOutputBytes, maxExecutions }) => ({ command, cwd, timeoutMs, maxOutputBytes, maxExecutions })))).digest('hex'), expiresAt: new Date(expiresAt).toISOString() }); }
    catch (error) { taskAuthorizations.delete(authorizationToken); throw error; }
    return { authorized: true, authorizationToken, taskId: request.taskId, scope: request.scope, environment: request.environment, commands: commands.map(({ command, cwd, timeoutMs, maxOutputBytes, maxExecutions }) => ({ command, cwd, timeoutMs, maxOutputBytes, maxExecutions })), expiresAt: new Date(expiresAt).toISOString(), requiresExplicitUserApproval: true };
  }
  if (request.action === 'execute-task') {
    const grant = taskAuthorizations.get(request.authorizationToken);
    if (!grant) throw new Error('Task authorization is unknown, expired, revoked or already consumed');
    if (grant.requester.clientId !== request.requester.clientId || grant.requester.subject !== request.requester.subject) throw new Error('Task authorization belongs to a different authenticated identity');
    if (now() > grant.expiresAt) { taskAuthorizations.delete(request.authorizationToken); throw new Error('Task authorization has expired'); }
    if (grant.environment !== process.env.VPS_MCP_ENVIRONMENT) throw new Error('Task authorization environment no longer matches this broker');
    const command = grant.commands[request.commandIndex];
    if (!command) throw new Error('Command index is not present in the approved task manifest');
    if (command.executions >= command.maxExecutions) throw new Error('Approved manifest command execution limit has been reached');
    if (commandInProgress) throw new Error('Another privileged command is already running');
    command.executions += 1;
    commandInProgress = true;
    const startedAt = Date.now();
    try {
      if (await disabled()) throw new Error('Privileged execution was disabled before command execution');
      await writeAudit({ event: 'task_command_started', taskId: grant.taskId, scope: grant.scope, environment: grant.environment, commandIndex: request.commandIndex, requester: grant.requester, uid: process.getuid?.() ?? 0, command: bounded(command.command, MAX_COMMAND_BYTES), cwd: command.cwd });
      const result = await (dependencies.runCommand ?? runCommand)(command);
      const durationMs = Date.now() - startedAt;
      let auditRecorded = true; let auditError;
      try { await writeAudit({ event: 'task_command_executed', taskId: grant.taskId, scope: grant.scope, environment: grant.environment, commandIndex: request.commandIndex, requester: grant.requester, uid: process.getuid?.() ?? 0, command: bounded(command.command, MAX_COMMAND_BYTES), cwd: command.cwd, durationMs, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, stdout: bounded(result.stdout, MAX_AUDIT_OUTPUT_BYTES), stderr: bounded(result.stderr, MAX_AUDIT_OUTPUT_BYTES) }); }
      catch (error) { auditRecorded = false; auditError = bounded(error.message, 4096); }
      if (grant.commands.every((item) => item.executions >= item.maxExecutions)) taskAuthorizations.delete(request.authorizationToken);
      return { ...result, taskId: grant.taskId, commandIndex: request.commandIndex, durationMs, auditRecorded, ...(auditError ? { auditError } : {}) };
    } catch (error) {
      command.executions -= 1;
      await writeAudit({ event: 'task_command_failed', taskId: grant.taskId, commandIndex: request.commandIndex, requester: grant.requester, error: bounded(error.message, 4096) }).catch(() => {});
      throw error;
    } finally { commandInProgress = false; }
  }
  if (request.action === 'revoke-task') {
    const grant = taskAuthorizations.get(request.authorizationToken);
    if (!grant) return { revoked: false, reason: 'unknown-or-expired' };
    if (grant.requester.clientId !== request.requester.clientId || grant.requester.subject !== request.requester.subject) throw new Error('Task authorization belongs to a different authenticated identity');
    taskAuthorizations.delete(request.authorizationToken);
    await writeAudit({ event: 'task_authorization_revoked', taskId: grant.taskId, requester: grant.requester });
    return { revoked: true, taskId: grant.taskId };
  }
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
