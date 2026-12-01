import net from 'node:net';
import { randomUUID } from 'node:crypto';

export type WorkloadType = 'task' | 'project-service' | 'project-dependency' | 'shared-service';
export type RuntimeResources = { cpuMilli?: number; memoryMiB?: number; pids?: number; diskMiB?: number };
export type SandboxRuntimeRequest =
  | { operation: 'image.inspect' | 'image.pull'; image: string }
  | {
      operation: 'container.create';
      workloadId: string;
      workloadType: 'task';
      repositoryId: string;
      worktreeId?: string;
      image: string;
      resources?: RuntimeResources;
      network?: 'none';
      readOnlyRootfs?: true;
      workspacePath?: string;
      workspaceAccess?: 'read-only' | 'read-write';
      command?: string[];
    }
  | { operation: 'shared-mysql.ensure' | 'shared-mysql.inspect' | 'shared-mysql.stop' | 'shared-mysql.recover' }
  | { operation: 'shared-mysql.project.prepare'; repositoryId: string; environmentId: string; redisEnabled: boolean }
  | { operation: 'shared-mysql.project.inspect' | 'shared-mysql.project.provision' | 'shared-mysql.project.revoke'; repositoryId: string; environmentId: string }
  | { operation: 'shared-mysql.project.retire'; repositoryId: string; environmentId: string; confirm: true }
  | { operation: 'project-dependency.prepare-secrets'; repositoryId: string; environmentId: string; mysqlEnabled: boolean; redisEnabled: boolean }
  | { operation: 'project-dependency.create'; workloadId: string; environmentId: string; repositoryId: string; dependency: 'mysql' | 'redis'; image: string; resources: RuntimeResources & { diskMiB: number }; reservationResources: RuntimeResources & { diskMiB: number }; restartPolicy: 'no' | 'always' | 'unless-stopped'; podName: string }
  | { operation: 'project-dependency.inspect' | 'project-dependency.start' | 'project-dependency.stop'; workloadId: string }
  | { operation: 'project-dependency.remove'; workloadId: string; repositoryId: string; dependency: 'mysql' | 'redis' }
  | { operation: 'project-dependency.recover' }
  | { operation: 'project-backup.create'; repositoryId: string; environmentId: string; profileId: string; profileVersion: number; applicationWorkloadId: string; enabledDependencies: Array<'mysql' | 'redis'>; backupId: string }
  | { operation: 'project-backup.restore'; repositoryId: string; environmentId: string; profileId: string; profileVersion: number; applicationWorkloadId: string; enabledDependencies: Array<'mysql' | 'redis'>; backupId: string; confirm: true }
  | { operation: 'project-service.create'; workloadId: string; environmentId: string; profileId: string; profileVersion: number; dependencies: Array<{ name: 'mysql' | 'redis'; workloadId?: string; serviceId?: string; image: string; resources: RuntimeResources & { diskMiB: number }; scope: 'shared' | 'project'; credentialMode: string; isolation: string; restartPolicy?: 'no' | 'always' | 'unless-stopped'; databaseQuotaMiB?: number; maxConnections?: number }>; repositoryId: string; releaseId: string; image: string; resources: RuntimeResources & { diskMiB: number }; reservationResources: RuntimeResources & { diskMiB: number }; restartPolicy: 'no' | 'always' | 'unless-stopped'; command?: string[] }
  | { operation: 'project-service.inspect' | 'project-service.start' | 'project-service.stop'; workloadId: string }
  | { operation: 'project-service.remove'; workloadId: string; repositoryId: string; releaseId: string; sharedMysqlEnabled?: boolean }
  | { operation: 'project-environment.workloads.cleanup'; repositoryId: string }
  | { operation: 'container.inspect' | 'container.logs'; workloadId: string }
  | { operation: 'container.start' | 'container.stop' | 'container.remove'; workloadId: string; expectedWorkloadType: 'task' }
  | { operation: 'container.list' }
  | { operation: 'dashboard.inventory' }
  | { operation: 'container.exec'; workloadId: string; command: string[]; timeoutMs?: number }
  | { operation: 'sandbox.exec'; sandboxId: string; operationId?: string; command: string[]; cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string> }
  | { operation: 'sandbox.fs.list' | 'sandbox.fs.read'; sandboxId: string; path: string }
  | { operation: 'sandbox.fs.write'; sandboxId: string; path: string; content: string }
  | { operation: 'sandbox.execution.start'; sandboxId: string; executionId?: string; command: string[]; cwd?: string; timeoutMs?: number }
  | { operation: 'sandbox.execution.status' | 'sandbox.execution.cancel'; sandboxId: string; executionId: string }
  | { operation: 'sandbox.execution.logs'; sandboxId: string; executionId: string; offset?: number; maxBytes?: number }
  | { operation: 'sandbox.execution.list'; sandboxId: string }
  | { operation: 'resource.inspect' | 'cleanup.preview' }
  | { operation: 'resource.reserve'; repositoryId: string; resources: RuntimeResources & { diskMiB?: number } }
  | { operation: 'resource.release'; repositoryId: string }
  | { operation: 'sandbox.retention.set'; sandboxId: string; retained: boolean }
  | { operation: 'cleanup.run'; dryRun?: boolean; confirm?: boolean }
  | { operation: 'cleanup.pause'; paused: boolean }
  | { operation: 'workspace.write.begin'; repositoryId: string; worktreeId: string }
  | { operation: 'workspace.write.finish'; leaseId: string }
  | { operation: 'audit.list'; limit?: number };

const SOCKET_PATH = process.env.VPS_SANDBOX_RUNTIME_SOCKET ?? '/run/vps-sandbox-runtime.sock';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 150_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMAGE_DIGEST = /^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/i;
const REPOSITORY_ID = /^[a-z0-9][a-z0-9._-]{1,199}$/i;

export function validateSandboxRuntimeRequest(request: SandboxRuntimeRequest): void {
  if (request.operation === 'image.inspect' || request.operation === 'image.pull') {
    if (!IMAGE_DIGEST.test(request.image)) throw new Error('Image must be pinned by sha256 digest');
    return;
  }
  if (request.operation === 'container.list' || request.operation === 'dashboard.inventory' || request.operation === 'resource.inspect' || request.operation === 'cleanup.preview') return;
  if (request.operation === 'cleanup.run') {
    if (request.dryRun !== undefined && typeof request.dryRun !== 'boolean') throw new Error('dryRun must be a boolean');
    if (request.confirm !== undefined && typeof request.confirm !== 'boolean') throw new Error('confirm must be a boolean');
    return;
  }
  if (request.operation === 'cleanup.pause') {
    if (typeof request.paused !== 'boolean') throw new Error('paused must be a boolean');
    return;
  }
  if (request.operation === 'workspace.write.begin') {
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid repository ID');
    if (!UUID.test(request.worktreeId)) throw new Error('Invalid worktree ID');
    return;
  }
  if (request.operation === 'workspace.write.finish') {
    if (!UUID.test(request.leaseId)) throw new Error('Invalid workspace write lease ID');
    return;
  }
  if (['shared-mysql.ensure','shared-mysql.inspect','shared-mysql.stop','shared-mysql.recover'].includes(request.operation)) return;
  if (request.operation === 'shared-mysql.project.prepare' || request.operation === 'shared-mysql.project.inspect'
    || request.operation === 'shared-mysql.project.provision' || request.operation === 'shared-mysql.project.revoke'
    || request.operation === 'shared-mysql.project.retire') {
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid repository ID for shared MySQL project operation');
    if (!UUID.test(request.environmentId)) throw new Error('Invalid environment ID for shared MySQL project operation');
    if (request.operation === 'shared-mysql.project.prepare' && typeof request.redisEnabled !== 'boolean') throw new Error('redisEnabled must be a boolean');
    if (request.operation === 'shared-mysql.project.retire' && request.confirm !== true) throw new Error('Shared MySQL database retirement requires confirm=true');
    return;
  }
  if (request.operation === 'project-dependency.prepare-secrets') {
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid project dependency repository ID');
    if (!UUID.test(request.environmentId)) throw new Error('Invalid project dependency environment ID');
    if (typeof request.mysqlEnabled !== 'boolean' || typeof request.redisEnabled !== 'boolean') {
      throw new Error('Dependency enabled flags must be booleans');
    }
    if (request.mysqlEnabled) throw new Error('Per-project MySQL secret preparation is deprecated; use shared MySQL project preparation');
    return;
  }
  if (request.operation === 'audit.list') {
    if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 500)) throw new Error('limit must be between 1 and 500');
    return;
  }
  if (request.operation === 'project-dependency.create' && request.dependency !== 'redis') throw new Error('Per-project MySQL dependency containers are deprecated; use the centrally managed shared MySQL service');
  if (request.operation === 'project-service.create') {
    if (!UUID.test(request.workloadId)) throw new Error('Invalid project-service workload ID');
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid project-service repository ID');
    if (!UUID.test(request.releaseId) || !UUID.test(request.environmentId)) throw new Error('Invalid project release or environment ID');
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(request.profileId) || !Number.isInteger(request.profileVersion) || request.profileVersion < 1 || request.profileVersion > 1000) throw new Error('Invalid project-service profile identity');
    if (!Array.isArray(request.dependencies) || new Set(request.dependencies.map((item) => item.name)).size !== request.dependencies.length
      || request.dependencies.some((item) => !item || !['mysql','redis'].includes(item.name) || !IMAGE_DIGEST.test(item.image)
        || !['shared','project'].includes(item.scope) || typeof item.credentialMode !== 'string' || typeof item.isolation !== 'string'
        || !item.resources || (['cpuMilli','memoryMiB','pids','diskMiB'] as const).some((key) => !Number.isInteger(item.resources[key]) || Number(item.resources[key]) < 0))) throw new Error('Invalid project-service dependency manifest');
    if (request.dependencies.some((item) => item.name === 'mysql' && (item.scope !== 'shared' || item.serviceId !== 'shared-mysql-v1' || item.workloadId !== undefined
      || item.credentialMode !== 'project-database-user' || item.isolation !== 'shared-service-unix-socket' || item.databaseQuotaMiB !== 1536 || item.maxConnections !== 12
      || (['cpuMilli','memoryMiB','pids','diskMiB'] as const).some((key) => item.resources[key] !== 0)))) throw new Error('New MySQL project dependencies must use the shared service and per-project database grants');
    if (request.dependencies.some((item) => item.name === 'redis' && (item.scope !== 'project' || item.serviceId !== undefined || !item.workloadId || !UUID.test(item.workloadId)
      || item.credentialMode !== 'mounted-secret-file' || item.isolation !== 'project-private-network-and-instance' || item.restartPolicy !== 'no'))) throw new Error('Redis must remain a project-scoped optional dependency');
    if (request.dependencies.some((item) => item.name === 'redis' && (item.resources.cpuMilli !== 200 || item.resources.memoryMiB !== 256 || item.resources.pids !== 64 || item.resources.diskMiB !== 1024))) throw new Error('Redis resource reservation does not match the approved project dependency profile');
    if (request.profileId === 'laravel-php' && (request.profileVersion < 5 || !request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === 'shared-mysql-v1'))) throw new Error('New Laravel workloads require laravel-php@5 or later and shared MySQL');
    if (request.profileId === 'project-dependency-acceptance' && (request.profileVersion < 2 || !request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === 'shared-mysql-v1'))) throw new Error('The legacy per-project MySQL acceptance profile is retired; use version 2');
    if (!IMAGE_DIGEST.test(request.image)) throw new Error('Image must be pinned by sha256 digest');
    validateResources(request.resources);
    validateResources(request.reservationResources);
    if (request.resources.diskMiB === undefined || request.reservationResources.diskMiB === undefined) throw new Error('Project-service and aggregate disk reservations are required');
    for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'] as const) {
      if ((request.resources[key] ?? 0) > (request.reservationResources[key] ?? 0)) throw new Error('Application resources exceed the aggregate project reservation');
    }
    if (request.restartPolicy !== 'no' && request.restartPolicy !== 'always' && request.restartPolicy !== 'unless-stopped') throw new Error('Unsupported project-service restart policy');
    if (request.command !== undefined) {
      validateArgv(request.command);
      if (JSON.stringify(request.command) !== JSON.stringify(['--nodaemonize'])) throw new Error('Project-service command must match the pinned PHP-FPM entrypoint');
    }
    return;
  }
  if (request.operation === 'project-service.inspect' || request.operation === 'project-service.start'
    || request.operation === 'project-service.stop') {
    if (!UUID.test(request.workloadId)) throw new Error('Invalid project-service workload ID');
    return;
  }
  if (request.operation === 'project-environment.workloads.cleanup') {
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid repository ID');
    return;
  }
  if (request.operation === 'project-service.remove') {
    if (!UUID.test(request.workloadId) || !REPOSITORY_ID.test(request.repositoryId) || !UUID.test(request.releaseId)) {
      throw new Error('Invalid project-service removal identity');
    }
    return;
  }
  if (request.operation === 'resource.reserve' || request.operation === 'resource.release') {
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid repository ID');
    if (request.operation === 'resource.reserve') validateResources(request.resources);
    return;
  }
  if ('sandboxId' in request) {
    if (!UUID.test(request.sandboxId)) throw new Error('Invalid sandbox ID');
    if (request.operation === 'sandbox.exec') {
      if (request.operationId !== undefined && !UUID.test(request.operationId)) throw new Error('Invalid operation ID');
      validateArgv(request.command);
      if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1000 || request.timeoutMs > 120_000)) throw new Error('timeoutMs must be between 1000 and 120000');
      if (request.maxOutputBytes !== undefined && (!Number.isInteger(request.maxOutputBytes) || request.maxOutputBytes < 1024 || request.maxOutputBytes > 1_048_576)) throw new Error('maxOutputBytes must be between 1024 and 1048576');
      if (request.env !== undefined) {
        const allowed = new Set(['LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_ENV', 'TERM']);
        if (!request.env || typeof request.env !== 'object' || Array.isArray(request.env) || Object.entries(request.env).some(([key, value]) => !allowed.has(key) || typeof value !== 'string' || value.length > 256 || value.includes('\0'))) throw new Error('Environment contains unsupported or invalid variables');
      }
      if (request.cwd !== undefined) validateWorkspaceRelativePath(request.cwd, true);
    } else if (request.operation === 'sandbox.fs.list' || request.operation === 'sandbox.fs.read' || request.operation === 'sandbox.fs.write') {
      validateWorkspaceRelativePath(request.path, request.operation === 'sandbox.fs.list');
      if (request.operation === 'sandbox.fs.write' && (typeof request.content !== 'string' || Buffer.byteLength(request.content, 'utf8') > 1024 * 1024)) throw new Error('File content exceeds the 1 MiB write limit');
    } else if (request.operation === 'sandbox.execution.start') {
      if (request.executionId !== undefined && !UUID.test(request.executionId)) throw new Error('Invalid execution ID');
      validateArgv(request.command);
      if (request.cwd !== undefined) validateWorkspaceRelativePath(request.cwd, true);
      if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1000 || request.timeoutMs > 86_400_000)) throw new Error('timeoutMs must be between 1000 and 86400000');
    } else if (request.operation === 'sandbox.execution.status' || request.operation === 'sandbox.execution.cancel' || request.operation === 'sandbox.execution.logs') {
      if (!UUID.test(request.executionId)) throw new Error('Invalid execution ID');
      if (request.operation === 'sandbox.execution.logs') {
        if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0)) throw new Error('offset must be a non-negative safe integer');
        if (request.maxBytes !== undefined && (!Number.isInteger(request.maxBytes) || request.maxBytes < 1024 || request.maxBytes > 262_144)) throw new Error('maxBytes must be between 1024 and 262144');
      }
    }
    return;
  }
  if (!('workloadId' in request)) throw new Error('Workload ID is required');
  if (!UUID.test(request.workloadId)) throw new Error('Invalid workload ID');
  if (request.operation === 'container.create') {
    if (request.workloadType !== 'task') throw new Error('Generic container.create is reserved for task workloads');
    if (!REPOSITORY_ID.test(request.repositoryId)) throw new Error('Invalid repository ID');
    if (!IMAGE_DIGEST.test(request.image)) throw new Error('Image must be pinned by sha256 digest');
    if (request.worktreeId && !UUID.test(request.worktreeId)) throw new Error('Invalid worktree ID');
    if (request.workloadType === 'task' && (!request.worktreeId || !request.workspacePath)) throw new Error('Task workloads require an authorized managed worktree');
    if (request.command) validateArgv(request.command);
    if (request.workspacePath !== undefined && (!request.workspacePath.startsWith('/') || request.workspacePath.includes('\0'))) throw new Error('Workspace path must be an absolute path');
    if (request.workspaceAccess !== undefined && request.workspaceAccess !== 'read-only' && request.workspaceAccess !== 'read-write') throw new Error('Invalid workspace access mode');
    if (request.network !== undefined && request.network !== 'none') throw new Error('Only network=none is supported');
    if (request.readOnlyRootfs !== undefined && request.readOnlyRootfs !== true) throw new Error('Read-only root filesystem is mandatory');
    validateResources(request.resources);
    return;
  }
  if (request.operation === 'container.start' || request.operation === 'container.stop' || request.operation === 'container.remove') {
    if (request.expectedWorkloadType !== 'task') throw new Error('Generic container lifecycle is reserved for task workloads');
  }
  if (request.operation === 'container.exec') {
    validateArgv(request.command);
    if (request.timeoutMs !== undefined && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1000 || request.timeoutMs > 120_000)) {
      throw new Error('timeoutMs must be between 1000 and 120000');
    }
  }
}

export function formatSandboxRuntimeError(error: unknown): { ok: false; error: { code: string; message: string } } {
  const rawMessage = error instanceof Error ? error.message : 'Unknown sandbox runtime error';
  const message = rawMessage
    .replace(/AKIA[0-9A-Z]{16}/g, '[REDACTED_AWS_KEY]')
    .replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]{16,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  const explicit = message.match(/\b(SANDBOX_[A-Z_]+)\b/)?.[1];
  const code = explicit ?? (/read-only/i.test(message) ? 'SANDBOX_READ_ONLY'
    : /exceeds the .* limit|too large/i.test(message) ? 'SANDBOX_FILE_LIMIT_EXCEEDED'
      : /valid UTF-8|encoding/i.test(message) ? 'SANDBOX_INVALID_ENCODING'
        : /workspace|symbolic link|unsafe component|path escapes/i.test(message) ? 'SANDBOX_PATH_REJECTED'
          : /only for task workloads|workload type/i.test(message) ? 'SANDBOX_TYPE_MISMATCH'
            : /not running|runtime container is missing|no managed workspace/i.test(message) ? 'SANDBOX_UNAVAILABLE'
              : 'SANDBOX_OPERATION_FAILED');
  return { ok: false, error: { code, message } };
}

function validateWorkspaceRelativePath(value: string, allowEmpty = false): void {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || value.startsWith('/') || value.includes('\\')) throw new Error('Path must be workspace-relative');
  if (!value && allowEmpty) return;
  const parts = value.split('/');
  if (!value || parts.some((part) => !part || part === '.' || part === '..')) throw new Error('Path contains an unsafe component');
}

function validateArgv(argv: string[]): void {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64 || argv.some((arg) => typeof arg !== 'string' || !arg.length || arg.length > 4096 || arg.includes('\0'))) {
    throw new Error('Command must be a non-empty argument array of bounded strings');
  }
}
function validateResources(resources?: RuntimeResources): void {
  if (!resources) return;
  const { cpuMilli = 1000, memoryMiB = 1024, pids = 128 } = resources;
  if (!Number.isInteger(cpuMilli) || cpuMilli < 100 || cpuMilli > 2000) throw new Error('cpuMilli must be between 100 and 2000');
  if (!Number.isInteger(memoryMiB) || memoryMiB < 128 || memoryMiB > 4096) throw new Error('memoryMiB must be between 128 and 4096');
  if (!Number.isInteger(pids) || pids < 32 || pids > 512) throw new Error('pids must be between 32 and 512');
  if (resources.diskMiB !== undefined && (!Number.isInteger(resources.diskMiB) || resources.diskMiB < 128 || resources.diskMiB > 102400)) throw new Error('diskMiB must be between 128 and 102400');
}

export async function requestSandboxRuntime<T = Record<string, unknown>>(
  request: SandboxRuntimeRequest,
  socketPath = SOCKET_PATH,
): Promise<T> {
  validateSandboxRuntimeRequest(request);
  return await new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = '';
    let settled = false;
    const finish = (error?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value!);
    };
    socket.setTimeout(TIMEOUT_MS);
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
      if (Buffer.byteLength(response, 'utf8') > MAX_RESPONSE_BYTES) finish(new Error('Runtime response exceeded the allowed size'));
    });
    socket.on('end', () => {
      try {
        const payload = JSON.parse(response.trim()) as { result?: T; error?: string };
        if (typeof payload.error === 'string') finish(new Error(payload.error));
        else if (!Object.hasOwn(payload, 'result')) finish(new Error('Runtime returned an invalid response'));
        else finish(undefined, payload.result);
      } catch {
        finish(new Error('Runtime returned invalid JSON'));
      }
    });
    socket.on('timeout', () => finish(new Error('Runtime operation timed out')));
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') finish(new Error(`Sandbox runtime is not installed or active at ${socketPath}`));
      else if (error.code === 'EACCES') finish(new Error(`MCP cannot access ${socketPath}; verify socket group and mode`));
      else finish(error);
    });
  });
}


export type RuntimeWorkloadStatus = 'creating' | 'created' | 'starting' | 'running' | 'stopping' | 'stopped' | 'removing' | 'removed' | 'unknown' | 'error';
export type RuntimeWorkloadRecord = {
  id: string;
  workloadType: WorkloadType;
  repositoryId: string;
  worktreeId?: string;
  podName?: string;
  reservationResources?: { cpuMilli: number; memoryMiB: number; pids: number; diskMiB: number };
  image: string;
  imageDigest: string;
  restartPolicy?: 'no' | 'always' | 'unless-stopped';
  runtimeId: string | null;
  workspaceMount: { path: string; access: 'read-only' | 'read-write'; destination: '/workspace' } | null;
  executionMount?: { path: string; destination: '/run/vps-mcp-executions' } | null;
  projectMounts?: { releaseId: string; release: string; storage: string; cache: string; logs: string; runtimeConfig: string; runtimeEnv: string };
  dependency?: 'mysql' | 'redis';
  dependencyMounts?: { data: string; secrets: string };
  releaseId?: string;
  resources: { cpuMilli: number; memoryMiB: number; pids: number; diskMiB?: number };
  network: 'none';
  status: RuntimeWorkloadStatus;
  createdAt: string;
  updatedAt: string;
};
export type DashboardRuntimeInventory = {
  collectedAt: string;
  workloads: Array<{
    id: string; repositoryId: string; worktreeId: string | null; imageDigest: string;
    resources: RuntimeResources; networkPolicy: string | null; retained: boolean;
    lifecycleStatus: RuntimeWorkloadStatus; runtimeState: string; runtimeId: string | null;
    createdAt: string; updatedAt: string; runtimeCreatedAt: string | null; runtimeStartedAt: string | null;
    networkRxBytes: number | null; networkTxBytes: number | null; networkStatus: 'available' | 'unavailable';
    cgroup: Record<string, string | null> | null; metricsStatus: 'available' | 'unavailable';
  }>;
  unmatchedContainers: Array<{ containerId: string; runtimeState: string; createdAt: string; associationStatus: 'unmatched' }>;
  sources: { workloadRegistry: string; podmanInventory: string };
};

export interface SandboxRuntimeAdapter {
  inspectImage(image: string): Promise<{ image: string; imageId: string }>;
  pullImage(image: string): Promise<{ image: string; pulled: true; output: string }>;
  createWorkload(input: Omit<Extract<SandboxRuntimeRequest, { operation: 'container.create' }>, 'operation' | 'workspacePath'>): Promise<RuntimeWorkloadRecord>;
  prepareProjectDependencySecrets(input: { repositoryId: string; environmentId: string; mysqlEnabled: boolean; redisEnabled: boolean }): Promise<Record<string, unknown>>;
  prepareSharedMysqlProject(input: { repositoryId: string; environmentId: string; redisEnabled: boolean }): Promise<Record<string, unknown>>;
  ensureSharedMysqlService(): Promise<Record<string, unknown>>;
  inspectSharedMysqlService(): Promise<Record<string, unknown>>;
  stopSharedMysqlService(): Promise<Record<string, unknown>>;
  inspectSharedMysqlProjectDatabase(input: { repositoryId: string; environmentId: string }): Promise<Record<string, unknown>>;
  revokeSharedMysqlProjectDatabase(input: { repositoryId: string; environmentId: string }): Promise<Record<string, unknown>>;
  retireSharedMysqlProjectDatabase(input: { repositoryId: string; environmentId: string; confirm: true }): Promise<Record<string, unknown>>;
  createProjectDependencyWorkload(input: { workloadId: string; environmentId: string; profileVersion: number; repositoryId: string; dependency: 'mysql' | 'redis'; image: string; resources: RuntimeResources & { diskMiB: number }; reservationResources: RuntimeResources & { diskMiB: number }; restartPolicy: 'no' | 'always' | 'unless-stopped'; podName: string }): Promise<{ workload: RuntimeWorkloadRecord }>;
  inspectProjectDependencyWorkload(workloadId: string): Promise<Record<string, unknown>>;
  startProjectDependencyWorkload(workloadId: string): Promise<Record<string, unknown>>;
  stopProjectDependencyWorkload(workloadId: string): Promise<Record<string, unknown>>;
  removeProjectDependencyWorkload(input: { workloadId: string; repositoryId: string; dependency: 'mysql' | 'redis' }): Promise<Record<string, unknown>>;
  recoverProjectDependencyWorkloads(): Promise<Record<string, unknown>>;
  createProjectEnvironmentBackup(input: { repositoryId: string; environmentId: string; profileId: string; profileVersion: number; applicationWorkloadId: string; enabledDependencies: Array<'mysql' | 'redis'>; backupId: string }): Promise<Record<string, unknown>>;
  restoreProjectEnvironmentBackup(input: { repositoryId: string; environmentId: string; profileId: string; profileVersion: number; applicationWorkloadId: string; enabledDependencies: Array<'mysql' | 'redis'>; backupId: string; confirm: true }): Promise<Record<string, unknown>>;
  createProjectServiceWorkload(input: { workloadId: string; environmentId: string; profileId: string; profileVersion: number; dependencies: Array<{ name: 'mysql' | 'redis'; workloadId?: string; serviceId?: string; image: string; resources: RuntimeResources & { diskMiB: number }; scope: 'shared' | 'project'; credentialMode: string; isolation: string; restartPolicy?: 'no' | 'always' | 'unless-stopped'; databaseQuotaMiB?: number; maxConnections?: number }>; repositoryId: string; releaseId: string; image: string; resources: RuntimeResources & { diskMiB: number }; reservationResources: RuntimeResources & { diskMiB: number }; restartPolicy: 'no' | 'always' | 'unless-stopped'; command?: string[] }): Promise<{ workload: RuntimeWorkloadRecord }>;
  inspectProjectServiceWorkload(workloadId: string): Promise<{ workload: RuntimeWorkloadRecord; runtime: Record<string, unknown> | null; reconciliation?: string; health?: { status: "unknown" | "healthy" | "unhealthy"; checkedAt: string; checks: string[] } }>;
  startProjectServiceWorkload(workloadId: string): Promise<unknown>;
  stopProjectServiceWorkload(workloadId: string): Promise<unknown>;
  removeProjectServiceWorkload(input: { workloadId: string; repositoryId: string; releaseId: string; sharedMysqlEnabled?: boolean }): Promise<unknown>;
  cleanupProjectEnvironmentWorkloads(repositoryId: string): Promise<Record<string, unknown>>;
  startWorkload(id: string, expectedType: 'task'): Promise<unknown>;
  inspectWorkload(id: string): Promise<unknown>;
  listWorkloads(): Promise<{ workloads: RuntimeWorkloadRecord[] }>;
  stopWorkload(id: string, expectedType: 'task'): Promise<unknown>;
  removeWorkload(id: string, expectedType: 'task'): Promise<unknown>;
  executeInWorkload(id: string, command: string[], timeoutMs?: number): Promise<{ workloadId: string; exitCode: number; stdout: string; stderr: string }>;
  readWorkloadLogs(id: string): Promise<{ workloadId: string; logs: string }>;
  executeTaskSandbox(input: { sandboxId: string; operationId?: string; command: string[]; cwd?: string; timeoutMs?: number; maxOutputBytes?: number; env?: Record<string, string> }): Promise<{ sandboxId: string; cwd: string; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }>;
  listTaskSandboxFiles(input: { sandboxId: string; path?: string }): Promise<{ sandboxId: string; path: string; entries: Array<{ name: string; type: 'file' | 'directory'; sizeBytes: number }> }>;
  readTaskSandboxFile(input: { sandboxId: string; path: string }): Promise<{ sandboxId: string; path: string; content: string; sizeBytes: number }>;
  writeTaskSandboxFile(input: { sandboxId: string; path: string; content: string }): Promise<{ sandboxId: string; path: string; sizeBytes: number; written: boolean }>;
  createTaskSandbox(input: { repositoryId: string; worktreeId: string; image: string; resources?: RuntimeResources; workspaceAccess?: 'read-only' | 'read-write'; command?: string[] }): Promise<RuntimeWorkloadRecord>;
  startTaskSandbox(workloadId: string): Promise<unknown>;
  inspectTaskSandbox(workloadId: string): Promise<unknown>;
  listTaskSandboxes(): Promise<{ workloads: RuntimeWorkloadRecord[] }>;
  getDashboardInventory(): Promise<DashboardRuntimeInventory>;
  stopTaskSandbox(workloadId: string): Promise<unknown>;
  removeTaskSandbox(workloadId: string): Promise<unknown>;
  readTaskSandboxLogs(workloadId: string): Promise<{ workloadId: string; logs: string }>;
  startTaskSandboxExecution(input: { sandboxId: string; executionId?: string; command: string[]; cwd?: string; timeoutMs?: number }): Promise<Record<string, unknown>>;
  getTaskSandboxExecutionStatus(input: { sandboxId: string; executionId: string }): Promise<Record<string, unknown>>;
  listTaskSandboxExecutions(sandboxId: string): Promise<{ sandboxId: string; executions: Record<string, unknown>[] }>;
  getTaskSandboxExecutionLogs(input: { sandboxId: string; executionId: string; offset?: number; maxBytes?: number }): Promise<Record<string, unknown>>;
  cancelTaskSandboxExecution(input: { sandboxId: string; executionId: string }): Promise<Record<string, unknown>>;
  inspectResourceCapacity(): Promise<Record<string, unknown>>;
  reserveProjectResources(input: { repositoryId: string; resources: RuntimeResources & { diskMiB?: number } }): Promise<Record<string, unknown>>;
  releaseProjectResources(repositoryId: string): Promise<Record<string, unknown>>;
  setTaskSandboxRetention(input: { sandboxId: string; retained: boolean }): Promise<Record<string, unknown>>;
  previewSandboxCleanup(): Promise<Record<string, unknown>>;
  runSandboxCleanup(input: { dryRun?: boolean; confirm?: boolean }): Promise<Record<string, unknown>>;
  setMaintenancePause(paused: boolean): Promise<Record<string, unknown>>;
  beginWorkspaceWrite(input: { repositoryId: string; worktreeId: string }): Promise<{ leaseId: string; expiresAt: string }>;
  finishWorkspaceWrite(leaseId: string): Promise<{ released: boolean }>;
  listRuntimeAudit(limit?: number): Promise<Record<string, unknown>>;
}
function assertTaskWorkload(workload: RuntimeWorkloadRecord): void {
  if (!workload || workload.workloadType !== 'task') throw new Error('SANDBOX_TYPE_MISMATCH: operation is available only for task workloads');
}

export function createSandboxRuntimeAdapter(socketPath = SOCKET_PATH): SandboxRuntimeAdapter {
  return {
    inspectImage: (image) => requestSandboxRuntime({ operation: 'image.inspect', image }, socketPath),
    pullImage: (image) => requestSandboxRuntime({ operation: 'image.pull', image }, socketPath),
    createWorkload: async (input) => {
      if (input.workloadType === 'task') {
        if (!input.worktreeId) throw new Error('Task workloads require a managed worktree ID');
        const { prepareTaskWorkspaceForRuntime } = await import('./task-workspaces.js');
        const workspace = await prepareTaskWorkspaceForRuntime(input.worktreeId);
        if (workspace.repositoryId !== input.repositoryId) throw new Error('Worktree does not belong to the requested repository');
        return requestSandboxRuntime({
          ...input,
          operation: 'container.create',
          workspacePath: workspace.workspacePath,
          workspaceAccess: input.workspaceAccess ?? 'read-write',
        }, socketPath);
      }
      throw new Error('Generic workload creation is reserved for task sandboxes');
    },
    prepareSharedMysqlProject: (input) => requestSandboxRuntime({ operation: 'shared-mysql.project.prepare', ...input }, socketPath),
    ensureSharedMysqlService: () => requestSandboxRuntime({ operation: 'shared-mysql.ensure' }, socketPath),
    inspectSharedMysqlService: () => requestSandboxRuntime({ operation: 'shared-mysql.inspect' }, socketPath),
    stopSharedMysqlService: () => requestSandboxRuntime({ operation: 'shared-mysql.stop' }, socketPath),
    inspectSharedMysqlProjectDatabase: (input) => requestSandboxRuntime({ operation: 'shared-mysql.project.inspect', ...input }, socketPath),
    revokeSharedMysqlProjectDatabase: (input) => requestSandboxRuntime({ operation: 'shared-mysql.project.revoke', ...input }, socketPath),
    retireSharedMysqlProjectDatabase: (input) => requestSandboxRuntime({ operation: 'shared-mysql.project.retire', ...input }, socketPath),
    prepareProjectDependencySecrets: (input) => requestSandboxRuntime({ operation: 'project-dependency.prepare-secrets', ...input }, socketPath),
    createProjectDependencyWorkload: (input) => requestSandboxRuntime({ operation: 'project-dependency.create', ...input }, socketPath),
    inspectProjectDependencyWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-dependency.inspect', workloadId }, socketPath),
    startProjectDependencyWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-dependency.start', workloadId }, socketPath),
    stopProjectDependencyWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-dependency.stop', workloadId }, socketPath),
    removeProjectDependencyWorkload: (input) => requestSandboxRuntime({ operation: 'project-dependency.remove', ...input }, socketPath),
    recoverProjectDependencyWorkloads: () => requestSandboxRuntime({ operation: 'project-dependency.recover' }, socketPath),
    createProjectEnvironmentBackup: (input) => requestSandboxRuntime({ operation: 'project-backup.create', ...input }, socketPath),
    restoreProjectEnvironmentBackup: (input) => requestSandboxRuntime({ operation: 'project-backup.restore', ...input }, socketPath),
    createProjectServiceWorkload: (input) => requestSandboxRuntime({ operation: 'project-service.create', ...input }, socketPath),
    inspectProjectServiceWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-service.inspect', workloadId }, socketPath),
    startProjectServiceWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-service.start', workloadId }, socketPath),
    stopProjectServiceWorkload: (workloadId) => requestSandboxRuntime({ operation: 'project-service.stop', workloadId }, socketPath),
    removeProjectServiceWorkload: (input) => requestSandboxRuntime({ operation: 'project-service.remove', ...input }, socketPath),
    cleanupProjectEnvironmentWorkloads: (repositoryId) => requestSandboxRuntime({ operation: 'project-environment.workloads.cleanup', repositoryId }, socketPath),
    startWorkload: (workloadId, expectedWorkloadType) => requestSandboxRuntime({ operation: 'container.start', workloadId, expectedWorkloadType }, socketPath),
    inspectWorkload: (workloadId) => requestSandboxRuntime({ operation: 'container.inspect', workloadId }, socketPath),
    listWorkloads: () => requestSandboxRuntime({ operation: 'container.list' }, socketPath),
    stopWorkload: (workloadId, expectedWorkloadType) => requestSandboxRuntime({ operation: 'container.stop', workloadId, expectedWorkloadType }, socketPath),
    removeWorkload: (workloadId, expectedWorkloadType) => requestSandboxRuntime({ operation: 'container.remove', workloadId, expectedWorkloadType }, socketPath),
    executeInWorkload: (workloadId, command, timeoutMs) => requestSandboxRuntime({ operation: 'container.exec', workloadId, command, ...(timeoutMs ? { timeoutMs } : {}) }, socketPath),
    readWorkloadLogs: (workloadId) => requestSandboxRuntime({ operation: 'container.logs', workloadId }, socketPath),
    executeTaskSandbox: (input) => requestSandboxRuntime({ operation: 'sandbox.exec', ...input }, socketPath),
    listTaskSandboxFiles: (input) => requestSandboxRuntime({ operation: 'sandbox.fs.list', sandboxId: input.sandboxId, path: input.path ?? '' }, socketPath),
    readTaskSandboxFile: (input) => requestSandboxRuntime({ operation: 'sandbox.fs.read', ...input }, socketPath),
    writeTaskSandboxFile: (input) => requestSandboxRuntime({ operation: 'sandbox.fs.write', ...input }, socketPath),
    createTaskSandbox: async (input) => {
      await requestSandboxRuntime({ operation: 'image.inspect', image: input.image }, socketPath);
      const { prepareTaskWorkspaceForRuntime } = await import('./task-workspaces.js');
      const workspace = await prepareTaskWorkspaceForRuntime(input.worktreeId);
      if (workspace.repositoryId !== input.repositoryId) throw new Error('Worktree does not belong to the requested repository');
      return requestSandboxRuntime({
        operation: 'container.create',
        workloadId: randomUUID(),
        workloadType: 'task',
        repositoryId: input.repositoryId,
        worktreeId: input.worktreeId,
        image: input.image,
        resources: input.resources ?? { cpuMilli: 500, memoryMiB: 512, pids: 64 },
        network: 'none',
        readOnlyRootfs: true,
        workspacePath: workspace.workspacePath,
        workspaceAccess: input.workspaceAccess ?? 'read-write',
        command: input.command ?? ['sleep', '86400'],
      }, socketPath);
    },
    startTaskSandbox: async (workloadId) => {
      const inspected = await requestSandboxRuntime<{ workload: RuntimeWorkloadRecord }>({ operation: 'container.inspect', workloadId }, socketPath);
      assertTaskWorkload(inspected.workload);
      return requestSandboxRuntime({ operation: 'container.start', workloadId, expectedWorkloadType: 'task' }, socketPath);
    },
    inspectTaskSandbox: async (workloadId) => {
      const inspected = await requestSandboxRuntime<{ workload: RuntimeWorkloadRecord }>({ operation: 'container.inspect', workloadId }, socketPath);
      assertTaskWorkload(inspected.workload);
      return inspected;
    },
    listTaskSandboxes: async () => {
      const result = await requestSandboxRuntime<{ workloads: RuntimeWorkloadRecord[] }>({ operation: 'container.list' }, socketPath);
      return { workloads: result.workloads.filter((workload) => workload.workloadType === 'task' && workload.status !== 'removed') };
    },
    getDashboardInventory: () => requestSandboxRuntime<DashboardRuntimeInventory>({ operation: 'dashboard.inventory' }, socketPath),
    stopTaskSandbox: async (workloadId) => {
      const inspected = await requestSandboxRuntime<{ workload: RuntimeWorkloadRecord }>({ operation: 'container.inspect', workloadId }, socketPath);
      assertTaskWorkload(inspected.workload);
      return requestSandboxRuntime({ operation: 'container.stop', workloadId, expectedWorkloadType: 'task' }, socketPath);
    },
    removeTaskSandbox: async (workloadId) => {
      const inspected = await requestSandboxRuntime<{ workload: RuntimeWorkloadRecord }>({ operation: 'container.inspect', workloadId }, socketPath);
      assertTaskWorkload(inspected.workload);
      return requestSandboxRuntime({ operation: 'container.remove', workloadId, expectedWorkloadType: 'task' }, socketPath);
    },
    readTaskSandboxLogs: async (workloadId) => {
      const inspected = await requestSandboxRuntime<{ workload: RuntimeWorkloadRecord }>({ operation: 'container.inspect', workloadId }, socketPath);
      assertTaskWorkload(inspected.workload);
      return requestSandboxRuntime({ operation: 'container.logs', workloadId }, socketPath);
    },
    startTaskSandboxExecution: (input) => requestSandboxRuntime({ operation: 'sandbox.execution.start', ...input }, socketPath),
    getTaskSandboxExecutionStatus: (input) => requestSandboxRuntime({ operation: 'sandbox.execution.status', ...input }, socketPath),
    listTaskSandboxExecutions: (sandboxId) => requestSandboxRuntime({ operation: 'sandbox.execution.list', sandboxId }, socketPath),
    getTaskSandboxExecutionLogs: (input) => requestSandboxRuntime({ operation: 'sandbox.execution.logs', ...input }, socketPath),
    cancelTaskSandboxExecution: (input) => requestSandboxRuntime({ operation: 'sandbox.execution.cancel', ...input }, socketPath),
    inspectResourceCapacity: () => requestSandboxRuntime({ operation: 'resource.inspect' }, socketPath),
    reserveProjectResources: (input) => requestSandboxRuntime({ operation: 'resource.reserve', ...input }, socketPath),
    releaseProjectResources: (repositoryId) => requestSandboxRuntime({ operation: 'resource.release', repositoryId }, socketPath),
    setTaskSandboxRetention: (input) => requestSandboxRuntime({ operation: 'sandbox.retention.set', ...input }, socketPath),
    previewSandboxCleanup: () => requestSandboxRuntime({ operation: 'cleanup.preview' }, socketPath),
    runSandboxCleanup: (input) => requestSandboxRuntime({ operation: 'cleanup.run', ...input }, socketPath),
    setMaintenancePause: (paused) => requestSandboxRuntime({ operation: 'cleanup.pause', paused }, socketPath),
    beginWorkspaceWrite: (input) => requestSandboxRuntime({ operation: 'workspace.write.begin', ...input }, socketPath),
    finishWorkspaceWrite: (leaseId) => requestSandboxRuntime({ operation: 'workspace.write.finish', leaseId }, socketPath),
    listRuntimeAudit: (limit) => requestSandboxRuntime({ operation: 'audit.list', ...(limit !== undefined ? { limit } : {}) }, socketPath),
  };
}
