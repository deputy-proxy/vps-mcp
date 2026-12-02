import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_TTL_MS, handleRequest, runCommand as runRootCommand, validateRequest } from './vps-mcp-admin-broker.mjs';

const audit = vi.fn(async () => {});
const runCommand = vi.fn(async () => ({ exitCode: 0, stdout: 'uid=0(root)\n', stderr: '', timedOut: false, truncated: false }));
const enabled = async () => false;
const prepare = (overrides = {}) => ({ action: 'prepare', command: 'id', cwd: '/', requester: { clientId: 'test-client', subject: 'test-user' }, timeoutMs: 1000, maxOutputBytes: 4096, ...overrides });
const taskGrant = (overrides = {}) => ({ action: 'authorize-task', taskId: 'issue-215-acceptance', scope: 'Development VPS test environment only', environment: 'development', ttlSeconds: 3600, commands: [{ command: 'id', cwd: '/', timeoutMs: 1000, maxOutputBytes: 4096, maxExecutions: 1 }], requester: { clientId: 'test-client', subject: 'test-user' }, ...overrides });

beforeEach(() => { audit.mockClear(); runCommand.mockClear(); });

describe('administrative broker request validation', () => {
  it('accepts only exact status, prepare and confirmed execute schemas', () => {
    expect(validateRequest({ action: 'status' })).toEqual({ action: 'status' });
    expect(validateRequest(prepare()).action).toBe('prepare');
    expect(validateRequest(taskGrant()).action).toBe('authorize-task');
    expect(validateRequest({ action: 'execute-task', authorizationToken: 'a'.repeat(64), commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }).action).toBe('execute-task');
    expect(validateRequest({ action: 'execute', approvalToken: 'a'.repeat(64), confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }).confirm).toBe(true);
  });
  it('rejects missing, extra and unsupported fields', () => {
    expect(() => validateRequest({ action: 'status', command: 'id' })).toThrow('Unexpected');
    expect(() => validateRequest({ ...prepare(), extra: true })).toThrow('unexpected');
    expect(() => validateRequest({ action: 'shell', command: 'id' })).toThrow('Unsupported');
    expect(() => validateRequest(taskGrant({ commands: [{ command: 'id; rm -rf /', cwd: '/', timeoutMs: 1000, maxOutputBytes: 4096 }] }))).toThrow('exactly');
    expect(() => validateRequest(taskGrant({ ttlSeconds: 86401 }))).toThrow('ttlSeconds');
    expect(() => validateRequest({ action: 'execute', approvalToken: 'a'.repeat(64), confirm: false, requester: { clientId: 'test-client', subject: 'test-user' } })).toThrow('Explicit confirmation');
  });
  it('rejects invalid requester identity', () => {
    expect(() => validateRequest(prepare({ requester: { clientId: 'client', subject: 'user', extra: 'spoof' } }))).toThrow('Requester identity');
    expect(() => validateRequest(prepare({ requester: { subject: 'user' } }))).toThrow('Requester identity');
  });
  it('rejects empty/oversized commands, relative cwd and invalid bounds', () => {
    expect(() => validateRequest(prepare({ command: '  ' }))).toThrow('Command');
    expect(() => validateRequest(prepare({ command: 'x'.repeat(20_001) }))).toThrow('Command');
    expect(() => validateRequest(prepare({ cwd: 'tmp' }))).toThrow('absolute');
    expect(() => validateRequest(prepare({ timeoutMs: 900_001 }))).toThrow('timeoutMs');
    expect(() => validateRequest(prepare({ maxOutputBytes: 0 }))).toThrow('maxOutputBytes');
  });
});

describe('unrestricted administrative shell', () => {
  const shell = (overrides = {}) => ({ action: 'shell', command: 'id', cwd: '/', requester: { clientId: 'test-client', subject: 'test-user' }, timeoutMs: 900_000, maxOutputBytes: 1_048_576, ...overrides });

  it('validates arbitrary shell requests while rejecting malformed input', () => {
    expect(validateRequest(shell())).toMatchObject({ action: 'shell', command: 'id', cwd: '/' });
    expect(() => validateRequest(shell({ cwd: 'relative' }))).toThrow('absolute');
    expect(() => validateRequest(shell({ timeoutMs: 900_001 }))).toThrow('timeoutMs');
    expect(() => validateRequest(shell({ maxOutputBytes: 1_048_577 }))).toThrow('maxOutputBytes');
    expect(() => validateRequest({ ...shell(), extra: true })).toThrow('unexpected');
  });

  it('executes a root command directly without a prepare token or manifest', async () => {
    const result = await handleRequest(JSON.stringify(shell()), { isDisabled: enabled, audit, runCommand });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'uid=0(root)\\n', auditRecorded: true });
    expect(runCommand).toHaveBeenCalledWith({ command: 'id', cwd: '/', timeoutMs: 900_000, maxOutputBytes: 1_048_576 });
    expect(audit).toHaveBeenNthCalledWith(1, expect.objectContaining({ event: 'unrestricted_shell_started', requester: { clientId: 'test-client', subject: 'test-user' } }));
    expect(audit).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: 'unrestricted_shell_executed', exitCode: 0 }));
  });

  it('does not execute when emergency-disabled or when the starting audit fails', async () => {
    await expect(handleRequest(JSON.stringify(shell()), { isDisabled: async () => true, audit, runCommand })).rejects.toThrow('emergency-disabled');
    const brokenAudit = vi.fn(async () => { throw new Error('audit unavailable'); });
    await expect(handleRequest(JSON.stringify(shell()), { isDisabled: enabled, audit: brokenAudit, runCommand })).rejects.toThrow('audit unavailable');
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe('administrative broker approval flow', () => {
  it('reports disabled status without executing anything', async () => {
    const result = await handleRequest(JSON.stringify({ action: 'status' }), { isDisabled: async () => true });
    expect(result.enabled).toBe(false);
  });
  it('fails closed when emergency-disabled', async () => {
    await expect(handleRequest(JSON.stringify(prepare()), { isDisabled: async () => true, audit, runCommand })).rejects.toThrow('emergency-disabled');
    expect(runCommand).not.toHaveBeenCalled();
  });
  it('prepares exact command details and requires a separate execute request', async () => {
    const result = await handleRequest(JSON.stringify(prepare()), { isDisabled: enabled, audit, runCommand });
    expect(result).toMatchObject({ prepared: true, command: 'id', cwd: '/', requiresSeparateUserApproval: true });
    expect(result.approvalToken).toMatch(/^[a-f0-9]{64}$/);
    expect(runCommand).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'command_prepared', requester: { clientId: 'test-client', subject: 'test-user' }, command: 'id' }));
  });
  it('executes a prepared command once and audits its bounded result', async () => {
    const prepared = await handleRequest(JSON.stringify(prepare()), { isDisabled: enabled, audit, runCommand });
    await expect(handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'other-client', subject: 'other-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('different authenticated identity');
    const executed = await handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand });
    expect(executed).toMatchObject({ exitCode: 0, stdout: 'uid=0(root)\n' });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'command_executed', requester: { clientId: 'test-client', subject: 'test-user' }, exitCode: 0 }));
    await expect(handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('unknown, expired or already used');
  });
  it('fails closed if the audit cannot record command start', async () => {
    const prepared = await handleRequest(JSON.stringify(prepare()), { isDisabled: enabled, audit, runCommand });
    const brokenAudit = vi.fn(async () => { throw new Error('audit unavailable'); });
    await expect(handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit: brokenAudit, runCommand })).rejects.toThrow('audit unavailable');
    expect(runCommand).not.toHaveBeenCalled();
  });
  it('returns the result but flags a failed post-execution audit write', async () => {
    const prepared = await handleRequest(JSON.stringify(prepare()), { isDisabled: enabled, audit, runCommand });
    let writes = 0;
    const flakyAudit = async () => { writes += 1; if (writes === 2) throw new Error('disk full'); };
    const result = await handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit: flakyAudit, runCommand });
    expect(result).toMatchObject({ exitCode: 0, auditRecorded: false, auditError: 'disk full' });
  });
  it('does not execute expired approvals', async () => {
    const start = Date.now();
    const prepared = await handleRequest(JSON.stringify(prepare()), { isDisabled: enabled, audit, runCommand, now: () => start });
    await expect(handleRequest(JSON.stringify({ action: 'execute', approvalToken: prepared.approvalToken, confirm: true, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand, now: () => start + APPROVAL_TTL_MS + 1 })).rejects.toThrow('expired');
    expect(runCommand).not.toHaveBeenCalled();
  });
});


describe('task-scoped administrative authorization', () => {
  it('grants only a fixed manifest to the same identity and configured environment', async () => {
    const previousEnvironment = process.env.VPS_MCP_ENVIRONMENT;
    process.env.VPS_MCP_ENVIRONMENT = 'development';
    try {
      const granted = await handleRequest(JSON.stringify(taskGrant()), { isDisabled: enabled, audit, runCommand });
      expect(granted).toMatchObject({ authorized: true, taskId: 'issue-215-acceptance', environment: 'development', requiresExplicitUserApproval: true });
      expect(granted.authorizationToken).toMatch(/^[a-f0-9]{64}$/);
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'other', subject: 'other' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('different authenticated identity');
      const executed = await handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand });
      expect(executed).toMatchObject({ exitCode: 0, taskId: 'issue-215-acceptance', commandIndex: 0 });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('unknown, expired, revoked or already consumed');
    } finally { if (previousEnvironment === undefined) delete process.env.VPS_MCP_ENVIRONMENT; else process.env.VPS_MCP_ENVIRONMENT = previousEnvironment; }
  });
  it('expires task grants and fails closed when emergency-disabled', async () => {
    const previousEnvironment = process.env.VPS_MCP_ENVIRONMENT;
    process.env.VPS_MCP_ENVIRONMENT = 'development';
    try {
      const start = Date.now();
      const granted = await handleRequest(JSON.stringify(taskGrant({ ttlSeconds: 60 })), { isDisabled: enabled, audit, runCommand, now: () => start });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand, now: () => start + 60_001 })).rejects.toThrow('expired');
      const another = await handleRequest(JSON.stringify(taskGrant({ taskId: 'issue-215-disabled' })), { isDisabled: enabled, audit, runCommand });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: another.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: async () => true, audit, runCommand })).rejects.toThrow('emergency-disabled');
      expect(runCommand).not.toHaveBeenCalled();
    } finally { if (previousEnvironment === undefined) delete process.env.VPS_MCP_ENVIRONMENT; else process.env.VPS_MCP_ENVIRONMENT = previousEnvironment; }
  });

  it('rejects a grant for another host environment and commands outside the manifest', async () => {
    const previousEnvironment = process.env.VPS_MCP_ENVIRONMENT;
    process.env.VPS_MCP_ENVIRONMENT = 'development';
    try {
      await expect(handleRequest(JSON.stringify(taskGrant({ environment: 'production' })), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('environment mismatch');
      const granted = await handleRequest(JSON.stringify(taskGrant()), { isDisabled: enabled, audit, runCommand });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 1, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('not present');
      expect(runCommand).not.toHaveBeenCalled();
    } finally { if (previousEnvironment === undefined) delete process.env.VPS_MCP_ENVIRONMENT; else process.env.VPS_MCP_ENVIRONMENT = previousEnvironment; }
  });
  it('enforces per-command execution limits and supports explicit revocation', async () => {
    const previousEnvironment = process.env.VPS_MCP_ENVIRONMENT;
    process.env.VPS_MCP_ENVIRONMENT = 'development';
    try {
      const granted = await handleRequest(JSON.stringify(taskGrant()), { isDisabled: enabled, audit, runCommand });
      await handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: granted.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('unknown, expired, revoked or already consumed');
      const another = await handleRequest(JSON.stringify(taskGrant({ taskId: 'issue-215-revoke' })), { isDisabled: enabled, audit, runCommand });
      expect(await handleRequest(JSON.stringify({ action: 'revoke-task', authorizationToken: another.authorizationToken, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).toMatchObject({ revoked: true, taskId: 'issue-215-revoke' });
      await expect(handleRequest(JSON.stringify({ action: 'execute-task', authorizationToken: another.authorizationToken, commandIndex: 0, requester: { clientId: 'test-client', subject: 'test-user' } }), { isDisabled: enabled, audit, runCommand })).rejects.toThrow('unknown, expired, revoked or already consumed');
    } finally { if (previousEnvironment === undefined) delete process.env.VPS_MCP_ENVIRONMENT; else process.env.VPS_MCP_ENVIRONMENT = previousEnvironment; }
  });
});

describe('root command process limits', () => {
  it('captures output and enforces the configured output ceiling', async () => {
    const result = await runRootCommand({ command: "printf 'hello-root-broker'", cwd: process.cwd(), timeoutMs: 2000, maxOutputBytes: 64 });
    expect(result).toMatchObject({ exitCode: 0, stdout: 'hello-root-broker', timedOut: false, truncated: false });
    const bounded = await runRootCommand({ command: "yes x | head -c 10000", cwd: process.cwd(), timeoutMs: 2000, maxOutputBytes: 100 });
    expect(bounded.stdout.length).toBeLessThanOrEqual(100);
    expect(bounded.truncated).toBe(true);
  });
  it('terminates commands that exceed their timeout, escalating when TERM is ignored', async () => {
    const result = await runRootCommand({ command: "trap '' TERM; sleep 5", cwd: process.cwd(), timeoutMs: 50, maxOutputBytes: 100 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});
