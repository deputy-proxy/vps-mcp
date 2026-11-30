#!/usr/bin/node
import { execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EXECUTION_POLICY, safeExecutionId, executionCommandMetadata, buildExecutionStartArgs, buildExecutionIdentityCheckScript, buildExecutionCancelScript, createExecutionRecord, executionRetentionActions, assertExecutionLogQuota, executionLogReadWindow } from './executions.mjs';
import { promisify } from 'node:util';
import { redactSensitiveText } from './secret-redaction.mjs';
import { buildProjectPodCreateArgs, buildProjectPodMemberArgs, projectPodName, validateProjectPodInspection, validateProjectPodRemovalInspection, validateProjectPodInfraInspection, validateProjectPodMemberInspection, summarizeProjectPodInspection, summarizeProjectPodInfraInspection } from './project-pod.mjs';
import { APPROVED_PROJECT_DEPENDENCY_IMAGES, APPROVED_PROJECT_SERVICE_IMAGES, DEPENDENCIES, PROJECT_DEPENDENCY_RESOURCES, assertProjectDependencyContainerCreationAllowed, buildProjectDependencyCreateArgs, dependencyHealthCommand, dependencyStagingPaths, projectDependencyWorkloadId, validateProjectDependencyInspection } from './project-dependency.mjs';
import { SHARED_MYSQL_SERVICE, buildSharedMySqlCreateArgs, sharedProjectDatabaseIdentity, sharedProjectDatabaseProvisionSql, sharedProjectDatabaseRevokeSql, assertSharedProjectDatabaseDump, sharedMySqlBootRecoveryAction, sharedMySqlEntrypointRecoveryAction, validateSharedMySqlInspection } from './shared-project-services.mjs';
import { MAX_BACKUP_ARTIFACT_BYTES, createProjectBackupManifest, decodeProjectBackupKey, decryptProjectBackupArtifact, encryptProjectBackupArtifact, validateProjectBackupManifest, replaceProjectStorageContents } from './project-backup.mjs';
import { resourceBudget, calculateResourceUsage, evaluateResourceRequest, cleanupEligibility, withDurableLocks, auditSafeValue, diskPressureLevel, operationReplayDecision, orphanContainerEligibility, staleLockIsReapable, staleTemporaryFile, createWorkloadReplayDecision, resourceReservationMatches } from './resource-governance.mjs';

const execFileAsync = promisify(execFile);
const SOCKET = '/run/vps-sandbox-runtime.sock';
const QUOTA_SOCKET = '/run/vps-sandbox-quota.sock';
const EGRESS_PROXY_HOST = 'http://127.0.0.1:3128';
const EGRESS_PROXY_CONTAINER = 'http://10.0.2.2:3128';
function restrictedTaskEgressEnabled() {
  return process.env.VPS_SANDBOX_EGRESS_ENABLED === 'true' &&
    process.env.VPS_SANDBOX_EGRESS_PROXY_URL === EGRESS_PROXY_HOST &&
    process.env.VPS_SANDBOX_EGRESS_CONTAINER_PROXY_URL === EGRESS_PROXY_CONTAINER;
}
const DATA_DIR = '/var/lib/vps-sandbox/workloads';
const EXECUTION_RECORDS_DIR = '/var/lib/vps-sandbox/executions';
const EXECUTION_LOG_ROOT = '/var/lib/vps-sandbox/execution-logs';
const OPERATION_RECORDS_DIR = '/var/lib/vps-sandbox/operations';
const RESERVATION_ROOT = '/var/lib/vps-sandbox/reservations';
const AUDIT_ROOT = '/var/lib/vps-sandbox/audit';
const LOCK_ROOT = '/var/lib/vps-sandbox/locks';
const MAINTENANCE_FILE = '/var/lib/vps-sandbox/maintenance.json';
const WORKSPACE_WRITE_LEASE_ROOT = '/var/lib/vps-sandbox/operations/workspace-write-leases';
const WORKSPACE_WRITE_LEASE_TTL_MS = 30_000;
const PODMAN = '/usr/bin/podman';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
const CGROUP_PARENT = 'vps.slice';
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_SANDBOX_CONCURRENCY = 4;
const MAX_SANDBOX_FILE_BYTES = 2 * 1024 * 1024;
let activeSandboxOperations = 0;
const activeSandboxWorkloads = new Map();
const mutatingWorkloads = new Set();
const activeExecutionStarts = new Set();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMAGE_DIGEST = /^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/i;
const REPOSITORY_ID = /^[a-z0-9][a-z0-9._-]{1,199}$/i;
const OPERATIONS = new Set(['shared-mysql.ensure','shared-mysql.inspect','shared-mysql.stop','shared-mysql.recover','shared-mysql.project.prepare','shared-mysql.project.inspect','shared-mysql.project.provision','shared-mysql.project.revoke','shared-mysql.project.retire','image.inspect', 'image.pull', 'container.create', 'container.start', 'container.inspect', 'container.list', 'container.stop', 'container.remove', 'container.exec', 'container.logs', 'project-service.recover', 'project-dependency.prepare-secrets', 'project-dependency.create', 'project-dependency.inspect', 'project-dependency.start', 'project-dependency.stop', 'project-dependency.remove', 'project-dependency.recover', 'project-backup.create', 'project-backup.restore', 'project-service.create', 'project-service.inspect', 'project-service.start', 'project-service.stop', 'project-service.remove', 'dashboard.inventory', 'sandbox.exec', 'sandbox.fs.list', 'sandbox.fs.read', 'sandbox.fs.write', 'sandbox.execution.start', 'sandbox.execution.status', 'sandbox.execution.logs', 'sandbox.execution.cancel', 'sandbox.execution.list', 'resource.inspect', 'resource.reserve', 'resource.release', 'sandbox.retention.set', 'cleanup.preview', 'cleanup.run', 'cleanup.pause', 'workspace.write.begin', 'workspace.write.finish', 'audit.list']);
let operationQueue = Promise.resolve();
const ACTIVE_STATES = new Set(['creating', 'created', 'starting', 'running', 'stopping', 'stopped', 'removing', 'error']);
const KNOWN_WORKLOAD_STATES = new Set([...ACTIVE_STATES, 'removed', 'unknown']);

function assert(condition, message) { if (!condition) throw new Error(message); }
function safeId(value) { assert(typeof value === 'string' && UUID.test(value), 'Invalid workload ID'); return value.toLowerCase(); }
export function safeImage(value) {
  assert(typeof value === 'string' && IMAGE_DIGEST.test(value), 'Image must be pinned by sha256 digest');
  const approved = (process.env.VPS_SANDBOX_ALLOWED_IMAGES ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  assert(approved.includes(value) || APPROVED_PROJECT_DEPENDENCY_IMAGES.includes(value) || APPROVED_PROJECT_SERVICE_IMAGES.includes(value), 'Image digest is not present in the administrator-approved runtime image allowlist');
  return value;
}
function safeRepositoryId(value) { assert(typeof value === 'string' && REPOSITORY_ID.test(value), 'Invalid repository ID'); return value; }
function safeReleaseId(value) { assert(typeof value === 'string' && UUID.test(value), 'Invalid project release ID'); return value.toLowerCase(); }

export function configuredProjectEnvironmentRoots(env = process.env) {
  let entries;
  if (env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON !== undefined) {
    try { entries = JSON.parse(env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON); }
    catch { throw new Error('Project environment roots configuration must be valid JSON'); }
  } else {
    entries = [{
      root: env.VPS_SANDBOX_PROJECT_ENV_ROOT ?? '/var/lib/vps-mcp/project-environments',
      owner: env.VPS_SANDBOX_PROJECT_ENV_OWNER ?? 'vps-mcp',
    }];
  }
  assert(Array.isArray(entries) && entries.length >= 1 && entries.length <= 8,
    'Project environment roots configuration must contain between 1 and 8 roots');
  const roots = entries.map((entry) => {
    assert(entry && typeof entry === 'object' && !Array.isArray(entry)
      && typeof entry.root === 'string' && path.isAbsolute(entry.root)
      && !entry.root.includes(',') && /^\/[A-Za-z0-9._/-]+$/.test(entry.root)
      && typeof entry.owner === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(entry.owner),
    'Project environment roots configuration is invalid');
    return { root: path.resolve(entry.root), owner: entry.owner };
  });
  assert(new Set(roots.map((entry) => entry.root)).size === roots.length,
    'Project environment roots must be unique');
  return roots;
}

export function expectedProjectServiceMountSources(repositoryId, releaseId, roots = configuredProjectEnvironmentRoots()) {
  safeRepositoryId(repositoryId);
  safeReleaseId(releaseId);
  assert(Array.isArray(roots) && roots.length > 0, 'At least one approved project environment root is required');
  return roots.map(({ root }) => {
    assert(typeof root === 'string' && path.isAbsolute(root), 'Project environment root must be absolute');
    const environment = path.join(path.resolve(root), repositoryId);
    return {
      release: path.join(environment, 'releases', releaseId),
      storage: path.join(environment, 'storage'),
      cache: path.join(environment, 'cache'),
      logs: path.join(environment, 'logs'),
      runtimeConfig: path.join(environment, 'secrets', 'application'),
      mysqlSocket: SHARED_MYSQL_SERVICE.hostSocketRoot,
    };
  });
}
export function hasExactlyOneCanonicalProjectServiceMountSource(expectedSources, key, mountedSource) {
  const matches = new Set(expectedSources
    .map((sources) => sources[key])
    .filter((source) => source === mountedSource));
  return matches.size === 1;
}
export function isLegacyProjectServiceMountLayout(projectMounts) {
  return Boolean(projectMounts && typeof projectMounts === 'object' && !Array.isArray(projectMounts)
    && projectMounts.runtimeConfig === undefined && projectMounts.runtimeEnv === undefined);
}
export function projectServiceMountLayout(projectMounts, repositoryId, workloadId) {
  safeRepositoryId(repositoryId);
  safeId(workloadId);
  assert(projectMounts && typeof projectMounts === 'object' && !Array.isArray(projectMounts), 'Project-service mounts are missing');
  const base = '/var/lib/vps-sandbox-mounts/projects/' + repositoryId + '/' + workloadId;
  const legacy = isLegacyProjectServiceMountLayout(projectMounts);
  const expected = legacy
    ? { release: base + '/release', storage: base + '/storage', cache: base + '/cache', logs: base + '/logs' }
    : { release: base + '/release', storage: base + '/storage', cache: base + '/cache', logs: base + '/logs', runtimeConfig: base + '/runtime-config', ...(projectMounts.mysqlSocket ? { mysqlSocket: base + '/mysql-socket' } : {}) };
  for (const [key, target] of Object.entries(expected)) {
    assert(projectMounts[key] === target, 'Project-service mount path is not canonical');
  }
  if (!legacy) assert(projectMounts.runtimeEnv === base + '/runtime-config/runtime.env', 'Project runtime environment path is not canonical');
  if (projectMounts.mysqlSocket !== undefined) assert(projectMounts.mysqlSocket === base + '/mysql-socket', 'Shared MySQL socket mount path is not canonical');
  return { legacy, expected };
}
export function assertProjectServiceStartable(record) {
  assert(record?.workloadType === 'project-service', 'Project-service operation cannot target a task workload');
  assert(!isLegacyProjectServiceMountLayout(record.projectMounts),
    'Project-service uses legacy mounts without an isolated runtime environment; reprovision with the current profile before starting');
  assert(!(record.dependencies ?? []).some((item) => item.name === 'mysql' && item.workloadId)
    && !(record.profileId === 'project-dependency-acceptance' && record.profileVersion < 2),
  'Legacy per-project MySQL environments cannot be started; migrate to the centrally managed shared MySQL service');
}
function safeRestartPolicy(value = 'no') { assert(value === 'no' || value === 'unless-stopped', 'Unsupported project-service restart policy'); return value; }
function safeArgv(value) {
  assert(Array.isArray(value) && value.length > 0 && value.length <= 64, 'Command must be a non-empty argument array');
  for (const arg of value) assert(typeof arg === 'string' && arg.length > 0 && arg.length <= 4096 && !arg.includes('\0'), 'Invalid command argument');
  return value;
}
function safeResources(value = {}) {
  const cpuMilli = value.cpuMilli ?? 1000;
  const memoryMiB = value.memoryMiB ?? 1024;
  const pids = value.pids ?? 128;
  const diskMiB = value.diskMiB ?? 2048;
  assert(Number.isInteger(cpuMilli) && cpuMilli >= 100 && cpuMilli <= 2000, 'cpuMilli must be between 100 and 2000');
  assert(Number.isInteger(memoryMiB) && memoryMiB >= 128 && memoryMiB <= 4096, 'memoryMiB must be between 128 and 4096');
  assert(Number.isInteger(pids) && pids >= 32 && pids <= 512, 'pids must be between 32 and 512');
  assert(Number.isInteger(diskMiB) && diskMiB >= 128 && diskMiB <= 102400, 'diskMiB must be between 128 and 102400');
  return { cpuMilli, memoryMiB, pids, diskMiB };
}
export function expectedTaskWorkspacePath(root, repositoryId, worktreeId) {
  safeRepositoryId(repositoryId);
  safeId(worktreeId);
  assert(root === '/srv/vps-mcp-workspaces' || root === '/var/lib/vps-mcp/task-workspaces/worktrees', 'Workspace root is not approved');
  return path.join(root, repositoryId, worktreeId);
}
export function parseRuntimeRequest(raw) {
  assert(Buffer.byteLength(raw, 'utf8') <= MAX_REQUEST_BYTES, 'Request is too large');
  let request;
  try { request = JSON.parse(raw); } catch { throw new Error('Request must be valid JSON'); }
  assert(request && typeof request === 'object' && !Array.isArray(request), 'Request must be an object');
  assert(typeof request.operation === 'string' && OPERATIONS.has(request.operation), 'Unsupported runtime operation');
  const allowed = {
    'image.inspect': ['operation', 'image'],
    'image.pull': ['operation', 'image'],
    'container.create': ['operation', 'workloadId', 'workloadType', 'repositoryId', 'worktreeId', 'image', 'resources', 'network', 'readOnlyRootfs', 'workspacePath', 'workspaceAccess', 'command'],
    'container.start': ['operation', 'workloadId', 'expectedWorkloadType'],
    'container.inspect': ['operation', 'workloadId'],
    'container.list': ['operation'],
    'dashboard.inventory': ['operation'],
    'container.stop': ['operation', 'workloadId', 'expectedWorkloadType'],
    'container.remove': ['operation', 'workloadId', 'expectedWorkloadType'],
    'container.exec': ['operation', 'workloadId', 'command', 'timeoutMs'],
    'container.logs': ['operation', 'workloadId'],
    'project-service.recover': ['operation'],
    'shared-mysql.ensure': ['operation'],
    'shared-mysql.inspect': ['operation'],
    'shared-mysql.stop': ['operation'],
    'shared-mysql.recover': ['operation'],
    'shared-mysql.project.prepare': ['operation', 'repositoryId', 'environmentId', 'redisEnabled'],
    'shared-mysql.project.inspect': ['operation', 'repositoryId', 'environmentId'],
    'shared-mysql.project.provision': ['operation', 'repositoryId', 'environmentId'],
    'shared-mysql.project.revoke': ['operation', 'repositoryId', 'environmentId'],
    'shared-mysql.project.retire': ['operation', 'repositoryId', 'environmentId', 'confirm'],
    'project-dependency.prepare-secrets': ['operation', 'repositoryId', 'environmentId', 'mysqlEnabled', 'redisEnabled'],
    'project-dependency.create': ['operation', 'workloadId', 'environmentId', 'repositoryId', 'dependency', 'image', 'resources', 'reservationResources', 'restartPolicy', 'podName'],
    'project-dependency.inspect': ['operation', 'workloadId'],
    'project-dependency.start': ['operation', 'workloadId'],
    'project-dependency.stop': ['operation', 'workloadId'],
    'project-dependency.remove': ['operation', 'workloadId', 'repositoryId', 'dependency'],
    'project-dependency.recover': ['operation'],
    'project-backup.create': ['operation', 'repositoryId', 'environmentId', 'profileId', 'profileVersion', 'applicationWorkloadId', 'enabledDependencies', 'backupId'],
    'project-backup.restore': ['operation', 'repositoryId', 'environmentId', 'profileId', 'profileVersion', 'applicationWorkloadId', 'enabledDependencies', 'backupId', 'confirm'],
    'project-service.create': ['operation', 'workloadId', 'environmentId', 'profileId', 'profileVersion', 'dependencies', 'repositoryId', 'releaseId', 'image', 'resources', 'reservationResources', 'restartPolicy', 'command'],
    'project-service.inspect': ['operation', 'workloadId'],
    'project-service.start': ['operation', 'workloadId'],
    'project-service.stop': ['operation', 'workloadId'],
    'project-service.remove': ['operation', 'workloadId', 'repositoryId', 'releaseId', 'sharedMysqlEnabled'],
    'sandbox.exec': ['operation', 'sandboxId', 'operationId', 'command', 'cwd', 'timeoutMs', 'maxOutputBytes', 'env'],
    'sandbox.fs.list': ['operation', 'sandboxId', 'path'],
    'sandbox.fs.read': ['operation', 'sandboxId', 'path'],
    'sandbox.fs.write': ['operation', 'sandboxId', 'path', 'content'],
    'sandbox.execution.start': ['operation', 'sandboxId', 'executionId', 'command', 'cwd', 'timeoutMs'],
    'sandbox.execution.status': ['operation', 'sandboxId', 'executionId'],
    'sandbox.execution.logs': ['operation', 'sandboxId', 'executionId', 'offset', 'maxBytes'],
    'sandbox.execution.cancel': ['operation', 'sandboxId', 'executionId'],
    'sandbox.execution.list': ['operation', 'sandboxId'],
    'sandbox.retention.set': ['operation', 'sandboxId', 'retained'],
    'resource.inspect': ['operation'],
    'resource.reserve': ['operation', 'repositoryId', 'resources'],
    'resource.release': ['operation', 'repositoryId'],
    'cleanup.preview': ['operation'],
    'cleanup.run': ['operation', 'dryRun', 'confirm'],
    'cleanup.pause': ['operation', 'paused'],
    'workspace.write.begin': ['operation', 'repositoryId', 'worktreeId'],
    'workspace.write.finish': ['operation', 'leaseId'],
    'audit.list': ['operation', 'limit'],
  }[request.operation];
  assert(Object.keys(request).every((key) => allowed.includes(key)), 'Request contains unsupported properties');
  if (request.operation === 'dashboard.inventory') return request;
  if (request.operation === 'project-dependency.prepare-secrets') {
    safeRepositoryId(request.repositoryId); safeId(request.environmentId);
    assert(typeof request.mysqlEnabled === 'boolean' && typeof request.redisEnabled === 'boolean', 'Dependency enabled flags must be booleans');
    assert(request.mysqlEnabled === false, 'Per-project MySQL secret preparation is deprecated; use shared MySQL project preparation');
  }
  if (['shared-mysql.project.prepare','shared-mysql.project.inspect','shared-mysql.project.provision','shared-mysql.project.revoke','shared-mysql.project.retire'].includes(request.operation)) {
    safeRepositoryId(request.repositoryId); safeId(request.environmentId);
    if (request.operation === 'shared-mysql.project.prepare') assert(typeof request.redisEnabled === 'boolean', 'redisEnabled must be a boolean');
    if (request.operation === 'shared-mysql.project.retire') assert(request.confirm === true, 'Shared MySQL database retirement requires confirm=true');
  }

  if (request.operation === 'project-dependency.create') {
    safeId(request.workloadId); safeId(request.environmentId); safeRepositoryId(request.repositoryId);
    assertProjectDependencyContainerCreationAllowed(request.dependency);
    assert(request.restartPolicy === 'no', 'Project dependencies must use restart=no so ordered recovery controls startup');
    assert(projectDependencyWorkloadId(request.environmentId, request.dependency) === request.workloadId, 'Project dependency workload ID does not match its environment and dependency identity');
    safeImage(request.image);
    for (const [label, value] of [['resources', request.resources], ['reservationResources', request.reservationResources]]) {
      assert(value && typeof value === 'object' && !Array.isArray(value), `Dependency ${label} are required`);
      assert(Object.keys(value).every((key) => ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'].includes(key)), `Dependency ${label} contain unsupported properties`);
      assert(['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'].every((key) => Number.isSafeInteger(value[key])), `Dependency ${label} must define all four dimensions`);
      safeResources(value);
    }
    for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB']) assert(request.resources[key] <= request.reservationResources[key], `Dependency ${key} exceeds aggregate project reservation`);
    request.restartPolicy = safeRestartPolicy(request.restartPolicy);
    assert(request.podName === projectPodName(request.repositoryId), 'Project dependency must join its repository-private pod');
  }
  if (['project-dependency.inspect','project-dependency.start','project-dependency.stop'].includes(request.operation)) safeId(request.workloadId);
  if (request.operation === 'project-dependency.remove') {
    safeId(request.workloadId); safeRepositoryId(request.repositoryId);
    assert(request.dependency === 'mysql' || request.dependency === 'redis', 'Unsupported project dependency');
  }
  if (['project-backup.create', 'project-backup.restore'].includes(request.operation)) {
    safeRepositoryId(request.repositoryId); safeId(request.environmentId); safeId(request.applicationWorkloadId); safeId(request.backupId);
    assert(typeof request.profileId === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(request.profileId), 'Project backup profile identity is invalid');
    assert(Number.isSafeInteger(request.profileVersion) && request.profileVersion >= 1 && request.profileVersion <= 1000, 'Project backup profile version is invalid');
    assert(Array.isArray(request.enabledDependencies) && request.enabledDependencies.includes('mysql')
      && new Set(request.enabledDependencies).size === request.enabledDependencies.length
      && request.enabledDependencies.every((item) => ['mysql', 'redis'].includes(item)), 'Project backup requires MySQL and a valid enabled dependency selection');
    if (request.operation === 'project-backup.restore') assert(request.confirm === true, 'Project backup restore requires confirm=true');
  }
  if (request.operation === 'project-service.create') {
    safeId(request.workloadId); safeRepositoryId(request.repositoryId); safeId(request.releaseId); safeId(request.environmentId);
    assert(typeof request.profileId === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(request.profileId)
      && Number.isInteger(request.profileVersion) && request.profileVersion >= 1 && request.profileVersion <= 1000, 'Project-service profile identity is invalid');
    assert(Array.isArray(request.dependencies) && new Set(request.dependencies.map((item) => item.name)).size === request.dependencies.length
      && request.dependencies.every((item) => isValidNewProjectServiceDependency(item, request.environmentId)), 'New project-service workloads must use shared MySQL and project-scoped Redis only');
    if (request.profileId === 'laravel-php') assert(request.profileVersion >= 5 && request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'New Laravel workloads require laravel-php@5 or later and the shared MySQL service');
    if (request.profileId === 'project-dependency-acceptance') assert(request.profileVersion >= 2 && request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'The legacy per-project MySQL acceptance profile is retired; use version 2 with shared MySQL');
    safeImage(request.image);
    assert(request.resources && typeof request.resources === 'object' && !Array.isArray(request.resources), 'Project-service resource reservation is required');
    const resourceKeys = ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'];
    assert(Object.keys(request.resources).every((key) => resourceKeys.includes(key)), 'Project-service resources contain unsupported properties');
    assert(resourceKeys.every((key) => Number.isSafeInteger(request.resources[key])), 'Project-service resources must define all four resource dimensions');
    safeResources(request.resources);
    assert(request.reservationResources && typeof request.reservationResources === 'object' && !Array.isArray(request.reservationResources), 'Aggregate project reservation is required');
    assert(Object.keys(request.reservationResources).every((key) => resourceKeys.includes(key)), 'Aggregate project reservation contains unsupported properties');
    assert(resourceKeys.every((key) => Number.isSafeInteger(request.reservationResources[key])), 'Aggregate project reservation must define all four resource dimensions');
    safeResources(request.reservationResources);
    for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB']) assert(request.resources[key] <= request.reservationResources[key], 'Application resources exceed the aggregate project reservation');
    request.restartPolicy = safeRestartPolicy(request.restartPolicy);
    if (request.command !== undefined) {
      safeArgv(request.command);
      assert(JSON.stringify(request.command) === JSON.stringify(['--nodaemonize']), 'Project-service command must match the pinned PHP-FPM entrypoint');
    }
  }
  if (['project-service.inspect','project-service.start','project-service.stop'].includes(request.operation)) safeId(request.workloadId);
  if (request.operation === 'project-service.remove') {
    safeId(request.workloadId);
    safeRepositoryId(request.repositoryId);
    safeReleaseId(request.releaseId);
    if (request.sharedMysqlEnabled !== undefined) assert(typeof request.sharedMysqlEnabled === 'boolean', 'sharedMysqlEnabled must be a boolean');
  }
  if (request.operation === 'container.create') {
    assert(request.workloadType === 'task', 'Generic container.create is reserved for task workloads');
    assert(request.network === undefined || request.network === 'none', 'Only network=none is supported by this runtime adapter');
  }
  if (request.operation === 'sandbox.retention.set') assert(typeof request.retained === 'boolean', 'retained must be a boolean');
  if (request.operation === 'resource.reserve') {
    safeRepositoryId(request.repositoryId);
    assert(request.resources && typeof request.resources === 'object' && !Array.isArray(request.resources), 'Resource reservation is required');
    assert(Object.keys(request.resources).every((key) => ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'].includes(key)), 'Resource reservation contains unsupported properties');
    safeResources({ ...request.resources, diskMiB: request.resources.diskMiB ?? 10240 });
  }
  if (request.operation === 'resource.release') safeRepositoryId(request.repositoryId);
  if (request.operation === 'cleanup.run') {
    if (request.dryRun !== undefined) assert(typeof request.dryRun === 'boolean', 'dryRun must be a boolean');
    if (request.confirm !== undefined) assert(typeof request.confirm === 'boolean', 'confirm must be a boolean');
  }
  if (request.operation === 'cleanup.pause') assert(typeof request.paused === 'boolean', 'paused must be a boolean');
  if (request.operation === 'workspace.write.begin') { safeRepositoryId(request.repositoryId); safeId(request.worktreeId); }
  if (request.operation === 'workspace.write.finish') safeId(request.leaseId);
  if (request.operation === 'audit.list' && request.limit !== undefined) assert(Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= 500, 'limit must be between 1 and 500');
  if (request.operation.startsWith('sandbox.')) {
    safeId(request.sandboxId);
    if (request.operation === 'sandbox.exec') {
      safeArgv(request.command);
      if (request.operationId !== undefined) safeExecutionId(request.operationId);
      if (request.timeoutMs !== undefined) assert(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 1000 && request.timeoutMs <= MAX_TIMEOUT_MS, 'timeoutMs must be between 1000 and 120000');
      if (request.maxOutputBytes !== undefined) assert(Number.isInteger(request.maxOutputBytes) && request.maxOutputBytes >= 1024 && request.maxOutputBytes <= 1_048_576, 'maxOutputBytes must be between 1024 and 1048576');
      if (request.cwd !== undefined) validateWorkspaceRelativePath(request.cwd, true);
      const allowedEnv = new Set(['LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_ENV', 'TERM']);
      assert(request.env === undefined || (request.env && typeof request.env === 'object' && !Array.isArray(request.env) && Object.entries(request.env).every(([key, value]) => allowedEnv.has(key) && typeof value === 'string' && value.length <= 256 && !value.includes('\0'))), 'Environment contains unsupported or invalid variables');
    } else if (request.operation.startsWith('sandbox.fs.')) {
      validateWorkspaceRelativePath(request.path, request.operation === 'sandbox.fs.list');
      if (request.operation === 'sandbox.fs.write') assert(typeof request.content === 'string' && Buffer.byteLength(request.content, 'utf8') <= 1024 * 1024, 'File content exceeds the 1 MiB write limit');
    } else if (request.operation === 'sandbox.execution.start') {
      safeArgv(request.command);
      if (request.executionId !== undefined) safeExecutionId(request.executionId);
      if (request.cwd !== undefined) validateWorkspaceRelativePath(request.cwd, true);
      if (request.timeoutMs !== undefined) assert(Number.isInteger(request.timeoutMs) && request.timeoutMs >= 1000 && request.timeoutMs <= EXECUTION_POLICY.maxTimeoutMs, 'timeoutMs is outside the allowed range');
    } else if (request.operation === 'sandbox.execution.status' || request.operation === 'sandbox.execution.logs' || request.operation === 'sandbox.execution.cancel') {
      safeExecutionId(request.executionId);
      if (request.operation === 'sandbox.execution.logs') {
        if (request.offset !== undefined) assert(Number.isSafeInteger(request.offset) && request.offset >= 0, 'offset must be a non-negative safe integer');
        if (request.maxBytes !== undefined) assert(Number.isInteger(request.maxBytes) && request.maxBytes >= 1024 && request.maxBytes <= 262144, 'maxBytes must be between 1024 and 262144');
      }
    }
  }
  return request;
}
function validateWorkspaceRelativePath(value, allowEmpty = false) {
  assert(typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && !value.startsWith('/') && !value.includes('\\'), 'Path must be workspace-relative and no longer than 4096 characters');
  if (!value && allowEmpty) return;
  const parts = value.split('/');
  assert(value && parts.every((part) => part && part !== '.' && part !== '..'), 'Path contains an unsafe component');
}
async function quotaBrokerRequest(payload, timeoutMs = 60000) {
  const request = JSON.stringify(payload) + String.fromCharCode(10);
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(QUOTA_SOCKET); let response = ''; let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; socket.destroy(); if (error) reject(error); else resolve(value); };
    socket.setTimeout(timeoutMs); socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk) => { response += chunk.toString('utf8'); if (Buffer.byteLength(response) > 8192) finish(new Error('Quota broker response exceeded the allowed size.')); });
    socket.on('end', () => { try { const result = JSON.parse(response.trim()); if (result.error) finish(new Error('SANDBOX_DISK_QUOTA_UNAVAILABLE: ' + result.error)); else finish(undefined, result); } catch { finish(new Error('SANDBOX_DISK_QUOTA_UNAVAILABLE: quota broker returned invalid JSON')); } });
    socket.on('timeout', () => finish(new Error('SANDBOX_DISK_QUOTA_UNAVAILABLE: quota broker timed out')));
    socket.on('error', (error) => finish(new Error('SANDBOX_DISK_QUOTA_UNAVAILABLE: ' + (error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'quota broker is not installed or active' : error.code === 'EACCES' ? 'runtime identity cannot access the quota broker socket' : error.message))));
  });
}
async function applyWorkspaceDiskQuota(repositoryId, worktreeId, diskMiB) {
  const result = await quotaBrokerRequest({ operation: 'apply', repositoryId, worktreeId, diskMiB });
  assert(result.ok === true && result.enforcement === 'ext4-project-quota' && result.repositoryId === repositoryId && result.worktreeId === worktreeId && result.diskMiB === diskMiB, 'SANDBOX_DISK_QUOTA_UNAVAILABLE: quota broker returned an invalid result');
  return result;
}
async function stageWorkspaceMount(repositoryId, worktreeId, workloadId) {
  const result = await quotaBrokerRequest({ operation: 'stage', repositoryId, worktreeId, workloadId });
  assert(result.ok === true && result.repositoryId === repositoryId && result.worktreeId === worktreeId && result.workloadId === workloadId && result.stagedPath === `/var/lib/vps-sandbox-mounts/${repositoryId}/${worktreeId}/${workloadId}`, 'SANDBOX_WORKSPACE_MOUNT_FAILED: quota broker returned an invalid staging result');
  return result.stagedPath;
}
async function unstageWorkspaceMount(repositoryId, worktreeId, workloadId) {
  const result = await quotaBrokerRequest({ operation: 'unstage', repositoryId, worktreeId, workloadId });
  assert(result.ok === true && result.unstaged === true && result.repositoryId === repositoryId && result.worktreeId === worktreeId && result.workloadId === workloadId, 'SANDBOX_WORKSPACE_MOUNT_FAILED: quota broker returned an invalid unmount result');
  return result;
}
async function releaseWorkspaceMount(record) {
  if (record.workloadType === 'task' && record.workspaceMount?.path && record.worktreeId) await unstageWorkspaceMount(record.repositoryId, record.worktreeId, record.id);
}
async function applyProjectEnvironmentDiskQuota(repositoryId, workloadId, diskMiB) {
  const result = await quotaBrokerRequest({ operation: 'apply-project', repositoryId, workloadId, diskMiB }, 150000);
  assert(result.ok === true && result.repositoryId === repositoryId && result.environmentId === workloadId
    && result.diskMiB === diskMiB && result.enforcement === 'ext4-project-quota',
    'SANDBOX_PROJECT_QUOTA_FAILED: quota broker did not confirm the requested project disk limit');
  return result;
}
async function stageProjectServiceMounts(repositoryId, workloadId, releaseId, sharedMysqlEnabled = false) {
  const result = await quotaBrokerRequest({ operation: 'stage-project', repositoryId, workloadId, releaseId, sharedMysqlEnabled });
  const base = '/var/lib/vps-sandbox-mounts/projects/' + repositoryId + '/' + workloadId;
  const expected = { release: base + '/release', storage: base + '/storage', cache: base + '/cache', logs: base + '/logs', runtimeConfig: base + '/runtime-config', ...(sharedMysqlEnabled ? { mysqlSocket: base + '/mysql-socket' } : {}), runtimeEnv: base + '/runtime-config/runtime.env' };
  assert(result.ok === true && result.repositoryId === repositoryId && result.workloadId === workloadId && result.releaseId === releaseId
    && JSON.stringify({ ...result.stagedPaths, runtimeEnv: result.stagedPaths?.runtimeEnv }) === JSON.stringify(expected), 'SANDBOX_PROJECT_MOUNT_FAILED: quota broker returned invalid project mount paths');
  return { releaseId, ...expected };
}
async function unstageProjectServiceMounts(repositoryId, workloadId, releaseId, sharedMysqlEnabled = false) {
  const result = await quotaBrokerRequest({ operation: 'unstage-project', repositoryId, workloadId, releaseId, sharedMysqlEnabled });
  assert(result.ok === true && result.unstaged === true && result.repositoryId === repositoryId && result.workloadId === workloadId && result.releaseId === releaseId,
    'SANDBOX_PROJECT_MOUNT_FAILED: quota broker returned an invalid project unmount result');
  return result;
}
async function releaseProjectServiceMounts(record) {
  if (record.workloadType === 'project-service' && record.projectMounts?.releaseId) {
    await unstageProjectServiceMounts(record.repositoryId, record.id, record.projectMounts.releaseId, Boolean(record.projectMounts.mysqlSocket));
  }
}

async function ensureDataDir() { await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 }); }
function recordPath(id) { return path.join(DATA_DIR, safeId(id), 'record.json'); }
function executionLogDirectory(sandboxId) { return path.join(EXECUTION_LOG_ROOT, safeId(sandboxId)); }
function executionRecordDirectory(sandboxId, executionId) { return path.join(EXECUTION_RECORDS_DIR, safeId(sandboxId), safeExecutionId(executionId)); }
function executionRecordPath(sandboxId, executionId) { return path.join(executionRecordDirectory(sandboxId, executionId), 'record.json'); }
async function ensureExecutionLogDirectory(sandboxId) {
  const directory = executionLogDirectory(sandboxId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const stat = await fs.lstat(directory);
  assert(stat.isDirectory() && !stat.isSymbolicLink(), 'Execution log directory must be a real directory');
  assert(await fs.realpath(directory) === directory, 'Execution log directory must be canonical');
  return { path: directory, destination: '/run/vps-mcp-executions' };
}
async function writeExecutionRecord(record) {
  const directory = executionRecordDirectory(record.sandboxId, record.id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, '.record-' + randomUUID() + '.tmp');
  await fs.writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(temporary, executionRecordPath(record.sandboxId, record.id));
}
async function readExecutionRecord(sandboxId, executionId) {
  const file = executionRecordPath(sandboxId, executionId);
  const stat = await fs.lstat(file);
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Execution record is not a regular file');
  const raw = await readRegularText(file, 1024 * 1024);
  assert(raw !== null, 'Execution record is unreadable or oversized');
  const record = JSON.parse(raw);
  assert(record.id === safeExecutionId(executionId) && record.sandboxId === safeId(sandboxId), 'Execution record identity mismatch');
  return record;
}
async function listExecutionRecords(sandboxId) {
  const directory = path.join(EXECUTION_RECORDS_DIR, safeId(sandboxId));
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const records = [];
  for (const entry of entries) {
    if (!UUID.test(entry.name)) continue;
    assert(entry.isDirectory() && !entry.isSymbolicLink(), 'Execution record directory is not a real directory');
    records.push(await readExecutionRecord(sandboxId, entry.name));
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
async function sumRegularFileBytes(directory) {
  const rootStat = await fs.lstat(directory);
  assert(rootStat.isDirectory() && !rootStat.isSymbolicLink() && await fs.realpath(directory) === directory, 'Disk usage root must be a canonical real directory');
  let total = 0;
  let visited = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    const entries = await fs.readdir(current, { withFileTypes: true }).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
    for (const entry of entries) {
      visited += 1;
      assert(visited <= 100_000, 'SANDBOX_EXECUTION_LOG_QUOTA: execution log directory contains too many entries');
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile()) {
        const stat = await fs.lstat(file);
        if (stat.isFile() && !stat.isSymbolicLink()) total += stat.size;
      }
    }
  }
  return total;
}

async function pruneExecutionRetention(sandboxId) {
  const now = Date.now();
  for (const record of await listExecutionRecords(sandboxId)) {
    const retention = executionRetentionActions(record, now);
    if (!retention.expireLogs && !retention.deleteRecord) continue;
    const logPath = path.join(executionLogDirectory(sandboxId), record.logFile);
    if (retention.expireLogs && !record.logsExpired) {
      await fs.rm(logPath, { force: true });
      await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.fifo'), { force: true });
      await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.cancel'), { force: true });
      record.logsExpired = true;
      record.updatedAt = new Date().toISOString();
      await writeExecutionRecord(record);
    }
    if (retention.deleteRecord) {
      const paths = executionLogPaths(sandboxId, record.id);
      for (const file of Object.values(paths)) await fs.rm(file, { force: true });
      await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.fifo'), { force: true });
      await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.cancel'), { force: true });
      await fs.rm(executionRecordDirectory(sandboxId, record.id), { recursive: true, force: true });
    }
  }
}
async function writeRecord(record) {
  const destination = recordPath(record.id);
  const directory = path.dirname(destination);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.record-${randomUUID()}.tmp`);
  await fs.writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(temporary, destination);
}
async function readRecord(id) {
  const file = recordPath(id);
  const stat = await fs.lstat(file);
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Workload record is not a regular file');
  const raw = await readRegularText(file, 1024 * 1024);
  assert(raw !== null, 'Workload record is unreadable or oversized');
  const record = JSON.parse(raw);
  assert(record.id === safeId(id), 'Workload record identity mismatch');
  return record;
}
function isValidProjectServiceDependency(item, environmentId, allowLegacyMysql = true) {
  if (!item || !['mysql', 'redis'].includes(item.name)) return false;
  if (item.name === 'mysql' && item.serviceId !== undefined) return item.serviceId === SHARED_MYSQL_SERVICE.id && item.workloadId === undefined;
  if (item.name === 'mysql' && !allowLegacyMysql) return false;
  return item.serviceId === undefined && item.workloadId === projectDependencyWorkloadId(environmentId, item.name);
}
function isValidNewProjectServiceDependency(item, environmentId) {
  if (!isValidProjectServiceDependency(item, environmentId, false)) return false;
  const keys = ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'];
  if (item.name === 'mysql') return item.serviceId === SHARED_MYSQL_SERVICE.id && item.image === SHARED_MYSQL_SERVICE.image
    && item.scope === 'shared' && item.credentialMode === 'project-database-user'
    && item.isolation === 'shared-service-unix-socket' && item.databaseQuotaMiB === SHARED_MYSQL_SERVICE.projectDatabaseQuotaMiB
    && item.maxConnections === SHARED_MYSQL_SERVICE.projectMaxConnections && item.restartPolicy === undefined
    && keys.every((key) => item.resources?.[key] === 0);
  return item.name === 'redis' && item.scope === 'project' && item.image === APPROVED_PROJECT_DEPENDENCY_IMAGES[1]
    && item.credentialMode === 'mounted-secret-file' && item.isolation === 'project-private-network-and-instance'
    && item.restartPolicy === 'no' && keys.every((key) => item.resources?.[key] === PROJECT_DEPENDENCY_RESOURCES.redis[key]);
}

async function readWorkloadRecords(options = {}) {
  if (options.ensureDirectory !== false) await ensureDataDir();
  const entries = await fs.readdir(DATA_DIR, { withFileTypes: true }).catch((error) => {
    if (options.ensureDirectory === false && error.code === 'ENOENT') return [];
    throw error;
  });
  const records = [];
  for (const entry of entries) {
    if (!UUID.test(entry.name)) continue;
    try {
      assert(entry.isDirectory() && !entry.isSymbolicLink(), 'Workload record path is not a real directory');
      const record = await readRecord(entry.name);
      assert(['task', 'project-service', 'project-dependency', 'shared-service'].includes(record.workloadType), 'Workload record has an invalid workload type');
      safeRepositoryId(record.repositoryId);
      assert(KNOWN_WORKLOAD_STATES.has(record.status), 'Workload record has an invalid lifecycle state');
      assert(record.network === 'none' || (record.workloadType === 'task' && record.network === 'slirp4netns:allow_host_loopback=true'), 'Workload record has an unsupported network boundary');
      assert(record.runtimeId === null || record.runtimeId === undefined || /^[a-f0-9]{12,64}$/i.test(record.runtimeId), 'Workload record runtime ID is invalid');
      const validNetworkPolicy = record.workloadType === 'task'
        ? (record.network === 'none' ? ['task-no-egress', undefined] : ['task-restricted-egress'])
        : record.workloadType === 'shared-service' ? ['shared-service-no-network'] : ['project-private-no-egress', undefined];
      assert(validNetworkPolicy.includes(record.networkPolicy), 'Workload record has an invalid network policy');
      if (record.worktreeId !== undefined) safeId(record.worktreeId);
      if (record.workloadType === 'task') {
        assert(record.worktreeId && record.workspaceMount?.destination === '/workspace', 'Task workload is missing its managed workspace mount');
        assert(['read-only', 'read-write'].includes(record.workspaceMount.access), 'Task workspace access mode is invalid');
        const roots = (process.env.VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
        const approvedRoots = roots.filter((root) => root === '/srv/vps-mcp-workspaces' || root === '/var/lib/vps-mcp/task-workspaces/worktrees');
        assert(approvedRoots.length === roots.length && approvedRoots.length > 0, 'Task workspace roots are not configured or approved');
        const expected = approvedRoots.map((root) => expectedTaskWorkspacePath(root, record.repositoryId, record.worktreeId));
        assert(expected.includes(path.resolve(record.workspaceMount.path)), 'Task workload workspace path does not match its registered identity');
      }
      if (record.workloadType === 'project-service') {
        if (record.podName !== undefined) assert(record.podName === projectPodName(record.repositoryId), 'Project-service workload has an invalid repository-private pod identity');
        if (record.environmentId !== undefined) {
          assert(UUID.test(record.environmentId) && typeof record.profileId === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(record.profileId)
            && Number.isInteger(record.profileVersion) && record.profileVersion >= 1 && Array.isArray(record.dependencies), 'Project-service environment dependency identity is invalid');
          assert(new Set(record.dependencies.map((item) => item.name)).size === record.dependencies.length
            && record.dependencies.every((item) => isValidProjectServiceDependency(item, record.environmentId, true)), 'Project-service dependency workload identities are invalid');
          assert(Boolean(record.projectMounts?.mysqlSocket) === record.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'Project-service shared MySQL dependency and socket mount do not match');
          if ((record.profileId === 'laravel-php' && record.profileVersion >= 5) || (record.profileId === 'project-dependency-acceptance' && record.profileVersion >= 2)) {
            assert(record.dependencies.every((item) => isValidNewProjectServiceDependency(item, record.environmentId))
              && record.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'Shared-service project dependency manifest is invalid');
          }
        }
        assert(record.projectMounts && UUID.test(record.projectMounts.releaseId), 'Project-service workload is missing its release identity');
        assert(record.releaseId === record.projectMounts.releaseId, 'Project-service release identity does not match its mounts');
        const mountRoot = '/var/lib/vps-sandbox-mounts/projects/' + record.repositoryId + '/' + record.id;
        const legacyMountLayout = record.projectMounts.runtimeConfig === undefined && record.projectMounts.runtimeEnv === undefined;
        const expectedMounts = legacyMountLayout
          ? { release: 'release', storage: 'storage', cache: 'cache', logs: 'logs' }
          : { release: 'release', storage: 'storage', cache: 'cache', logs: 'logs', runtimeConfig: 'runtime-config', ...(record.projectMounts.mysqlSocket ? { mysqlSocket: 'mysql-socket' } : {}) };
        for (const [key, suffix] of Object.entries(expectedMounts)) {
          const target = mountRoot + '/' + suffix;
          assert(record.projectMounts[key] === target, 'Project-service mount path is not canonical');
        }
        if (!legacyMountLayout) {
          assert(record.projectMounts.runtimeEnv === mountRoot + '/runtime-config/runtime.env', 'Project-service runtime environment path is not canonical');
        }
      }
      if (record.workloadType === 'shared-service') {
        assert(record.serviceId === SHARED_MYSQL_SERVICE.id && record.id === SHARED_MYSQL_SERVICE.workloadId
          && record.repositoryId === 'vps-shared-services' && record.network === 'none'
          && record.restartPolicy === 'no', 'Shared infrastructure workload identity is invalid');
        assert(record.image === SHARED_MYSQL_SERVICE.image && record.imageDigest === SHARED_MYSQL_SERVICE.image.slice(SHARED_MYSQL_SERVICE.image.lastIndexOf('@') + 1), 'Shared infrastructure image digest is invalid');
        assert(record.quotaInfo && Number.isInteger(record.quotaInfo.projectId) && record.quotaInfo.diskMiB === SHARED_MYSQL_SERVICE.serviceDataQuotaMiB && typeof record.quotaInfo.mountpoint === 'string'
          && record.quotaInfo.filesystem === 'ext4' && record.quotaInfo.enforcement === 'ext4-project-quota', 'Shared infrastructure hard disk quota is missing or invalid');
        assert(['running','stopped'].includes(record.desiredState), 'Shared infrastructure desired state is invalid');
      }
      if (record.workloadType === 'project-dependency') {
        assert(UUID.test(record.environmentId) && ['mysql', 'redis'].includes(record.dependency), 'Project dependency record identity is invalid');
        assert(projectDependencyWorkloadId(record.environmentId, record.dependency) === record.id, 'Project dependency record ID does not match its environment');
        assert(record.podName === projectPodName(record.repositoryId), 'Project dependency record pod identity is invalid');
        const expectedMounts = dependencyStagingPaths(record.repositoryId, record.id);
        assert(record.dependencyMounts?.data === expectedMounts.data && record.dependencyMounts?.secrets === expectedMounts.secrets, 'Project dependency record mounts are not canonical');
        assert(['running', 'stopped'].includes(record.desiredState), 'Project dependency desired state is invalid');
        assert(record.reservationResources && typeof record.reservationResources === 'object', 'Project dependency aggregate reservation is missing');
        safeResources(record.reservationResources);
      }
      assert(record.retained === undefined || typeof record.retained === 'boolean', 'Workload retention state is invalid');
      assert(record.resources && typeof record.resources === 'object' && !Array.isArray(record.resources), 'Workload resource vector is missing');
      assert(Object.keys(record.resources).every((key) => ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'].includes(key)), 'Workload resource vector contains unsupported properties');
      assert(Number.isInteger(record.resources.cpuMilli) && Number.isInteger(record.resources.memoryMiB) && Number.isInteger(record.resources.pids), 'Workload resource vector is incomplete');
      record.resources = safeResources({ ...record.resources, diskMiB: record.resources.diskMiB ?? (record.workloadType === 'task' ? 2048 : 10240) });
      records.push(record);
    } catch { throw new Error(`SANDBOX_CAPACITY_UNKNOWN: workload record ${entry.name} is corrupt; resource admission is blocked`); }
  }
  return records;
}

function reservationPath(repositoryId) { return path.join(RESERVATION_ROOT, `${safeRepositoryId(repositoryId)}.json`); }
async function readReservations() {
  await fs.mkdir(RESERVATION_ROOT, { recursive: true, mode: 0o700 });
  const entries = await fs.readdir(RESERVATION_ROOT, { withFileTypes: true });
  const reservations = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    try {
      assert(entry.isFile() && !entry.isSymbolicLink(), 'Reservation record is not a regular file');
      const raw = await readRegularText(path.join(RESERVATION_ROOT, entry.name), 1024 * 1024);
      assert(raw !== null, 'Reservation record is unreadable or oversized');
      const reservation = JSON.parse(raw);
      safeRepositoryId(reservation.repositoryId);
      assert(entry.name === `${reservation.repositoryId}.json`, 'Reservation filename and repository identity do not match');
      assert(['reserved', 'released'].includes(reservation.status), 'Reservation has an invalid lifecycle status');
      assert(reservation.resources && typeof reservation.resources === 'object' && !Array.isArray(reservation.resources), 'Reservation resource vector is missing');
      assert(Object.keys(reservation.resources).every((key) => ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB'].includes(key)), 'Reservation resource vector contains unsupported properties');
      assert(Number.isInteger(reservation.resources.cpuMilli) && Number.isInteger(reservation.resources.memoryMiB) && Number.isInteger(reservation.resources.pids), 'Reservation resource vector is incomplete');
      reservation.resources = safeResources({ ...reservation.resources, diskMiB: reservation.resources.diskMiB ?? 10240 });
      reservations.push(reservation);
    } catch { throw new Error(`SANDBOX_CAPACITY_UNKNOWN: reservation record ${entry.name} is corrupt; resource admission is blocked`); }
  }
  return reservations;
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.tmp-${randomUUID()}`);
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await fs.rename(temporary, file);
}

function operationDirectory(sandboxId) { return path.join(OPERATION_RECORDS_DIR, safeId(sandboxId)); }
function operationRecordPath(sandboxId, operationId) { return path.join(operationDirectory(sandboxId), `${safeExecutionId(operationId)}.json`); }
async function readSandboxOperation(sandboxId, operationId) {
  const file = operationRecordPath(sandboxId, operationId);
  try { await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const raw = await readRegularText(file, 2 * 1024 * 1024);
    assert(raw !== null, 'Operation record is unreadable or oversized');
    const record = JSON.parse(raw);
    assert(record.sandboxId === sandboxId && record.operationId === operationId, 'Operation record identity does not match its path');
    assert(['running', 'unknown', 'completed', 'failed'].includes(record.status), 'Operation record has an invalid status');
    assert(typeof record.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.fingerprint), 'Operation record fingerprint is invalid');
    return record;
  } catch { throw new Error('SANDBOX_CAPACITY_UNKNOWN: idempotent operation record is corrupt or unreadable'); }
}

async function writeSandboxOperation(record) {
  const directory = operationDirectory(record.sandboxId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  let stored = record;
  if (Buffer.byteLength(JSON.stringify(stored), 'utf8') > 2 * 1024 * 1024 && record.result) {
    stored = { ...record, result: { ...record.result, ...boundedSandboxOutput(record.result.stdout ?? '', record.result.stderr ?? '', 256 * 1024), replayOutputTruncated: true } };
  }
  if (Buffer.byteLength(JSON.stringify(stored), 'utf8') > 2 * 1024 * 1024 && stored.result) {
    stored = { ...stored, result: { ...stored.result, stdout: '', stderr: '', replayOutputTruncated: true } };
  }
  assert(Buffer.byteLength(JSON.stringify(stored), 'utf8') <= 2 * 1024 * 1024, 'SANDBOX_CAPACITY_EXCEEDED: idempotent operation result exceeds its storage limit');
  const temporary = path.join(directory, `.operation-${randomUUID()}.tmp`);
  await fs.writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await fs.rename(temporary, operationRecordPath(record.sandboxId, record.operationId));
}
async function pruneSandboxOperations(sandboxId) {
  const directory = operationDirectory(sandboxId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    try {
      assert(entry.isFile() && !entry.isSymbolicLink(), 'Operation record is not a regular file');
      const raw = await readRegularText(path.join(directory, entry.name), 2 * 1024 * 1024);
      assert(raw !== null, 'Operation record is unreadable or oversized');
      const record = JSON.parse(raw);
      const operationId = safeExecutionId(entry.name.slice(0, -5));
      assert(record.sandboxId === sandboxId && record.operationId === operationId, 'Operation record identity mismatch');
      assert(['running', 'unknown', 'completed', 'failed'].includes(record.status) && /^[a-f0-9]{64}$/.test(record.fingerprint ?? ''), 'Operation record metadata is invalid');
      records.push({ path: path.join(directory, entry.name), record, mtimeMs: (await fs.stat(path.join(directory, entry.name))).mtimeMs });
    } catch { throw new Error('SANDBOX_CAPACITY_UNKNOWN: operation record is corrupt; execution retry is blocked'); }
  }
  if (records.length < 50) return;
  const workload = await readRecord(sandboxId).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  const sandboxRemoved = workload?.status === 'removed';
  const removable = records.filter((item) => ['completed', 'failed'].includes(item.record.status) || (sandboxRemoved && ['running', 'unknown'].includes(item.record.status))).sort((a, b) => a.mtimeMs - b.mtimeMs);
  while (records.length >= 50 && removable.length) {
    const item = removable.shift();
    await fs.rm(item.path, { force: true });
    records.splice(records.indexOf(item), 1);
  }
  assert(records.length < 50, 'SANDBOX_CAPACITY_EXCEEDED: operation history is full; resolve unknown/running operations before retrying');
}
export function reconcileSandboxOperationRecord(record, finishedAt = new Date().toISOString()) {
  if (record.status !== 'running') return record;
  return { ...record, status: 'unknown', finishedAt, recoveryReason: 'runtime_agent_restarted' };
}

export function workspacePathsForStorageScan(records) {
  return [...new Set(records
    .filter((record) => record.status !== 'removed')
    .map((record) => record.workspaceMount?.path)
    .filter(Boolean))];
}

export function workspaceMountRecoveryCandidates(records) {
  return records.filter((record) => record.workloadType === 'task'
    && record.workspaceMount?.path
    && record.status === 'creating');
}

async function recoverSandboxOperations() {
  await fs.mkdir(OPERATION_RECORDS_DIR, { recursive: true, mode: 0o700 });
  const sandboxes = await fs.readdir(OPERATION_RECORDS_DIR, { withFileTypes: true });
  for (const sandbox of sandboxes) {
    if (!sandbox.isDirectory() || !UUID.test(sandbox.name)) continue;
    const directory = operationDirectory(sandbox.name);
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      const file = path.join(directory, entry.name);
      let record;
      try {
        assert(entry.isFile() && !entry.isSymbolicLink(), 'Operation record is not a regular file');
        const raw = await readRegularText(file, 2 * 1024 * 1024);
        assert(raw !== null, 'Operation record is unreadable or oversized');
        record = JSON.parse(raw);
        const operationId = safeExecutionId(entry.name.slice(0, -5));
        assert(record.sandboxId === sandbox.name && record.operationId === operationId, 'Operation record identity mismatch');
        assert(['running', 'unknown', 'completed', 'failed'].includes(record.status) && /^[a-f0-9]{64}$/.test(record.fingerprint ?? ''), 'Operation record metadata is invalid');
      } catch { await appendAudit('sandbox.operation.recovery_failed', { sandboxId: sandbox.name, operationId: entry.name.slice(0, -5) }).catch(() => {}); continue; }
      const recoveredRecord = reconcileSandboxOperationRecord(record);
      if (recoveredRecord !== record) await writeSandboxOperation(recoveredRecord);
    }
  }
}

async function diskStatus() {
  const stats = await fs.statfs(DATA_DIR);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const budget = resourceBudget();
  return { path: DATA_DIR, totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes), level: diskPressureLevel(freeBytes, budget) };
}

async function resourceStatus() {
  const budget = resourceBudget();
  const [records, reservations, disk, sharedDatabaseRecords] = await Promise.all([readWorkloadRecords(), readReservations(), diskStatus(), listSharedProjectDatabaseRecords({ createIfMissing: false })]);
  const usage = calculateResourceUsage(records, reservations);
  const storage = await runPodman(['system', 'df', '--format', 'json'], 15_000, 256 * 1024)
    .then((result) => { try { return JSON.parse(result.stdout); } catch { return { unavailable: true }; } })
    .catch(() => ({ unavailable: true }));
  const storageScanWarnings = [];
  const measure = async (directory) => sumRegularFileBytes(directory).catch((error) => { storageScanWarnings.push({ path: directory, reason: error instanceof Error ? error.message.slice(0, 160) : 'scan_failed' }); return 0; });
  const workspaces = workspacePathsForStorageScan(records);
  const [executionLogsBytes, executionRecordsBytes, operationRecordsBytes, workloadMetadataBytes, reservationBytes, auditBytes, workspaceSizes] = await Promise.all([
    measure(EXECUTION_LOG_ROOT), measure(EXECUTION_RECORDS_DIR), measure(OPERATION_RECORDS_DIR), measure(DATA_DIR), measure(RESERVATION_ROOT), measure(AUDIT_ROOT),
    Promise.all(workspaces.map(async (workspace) => ({ path: workspace, bytes: await measure(workspace) }))),
  ]);
  return {
    budget,
    usage,
    sharedMysqlDatabaseQuotas: {
      allocatedMiB: sharedDatabaseRecords.filter((record) => record.status !== 'retired').reduce((total, record) => total + record.quotaMiB, 0),
      capacityMiB: SHARED_MYSQL_SERVICE.projectDatabaseCapacityMiB,
      availableMiB: Math.max(0, SHARED_MYSQL_SERVICE.projectDatabaseCapacityMiB - sharedDatabaseRecords.filter((record) => record.status !== 'retired').reduce((total, record) => total + record.quotaMiB, 0)),
      databases: sharedDatabaseRecords.filter((record) => record.status !== 'retired').map((record) => ({ repositoryId: record.repositoryId, status: record.status, quotaMiB: record.quotaMiB, quotaEnforced: record.quotaEnforced, maxConnections: record.maxConnections })),
    },
    disk: { ...disk, reserveBytes: budget.diskReserveBytes, warningBytes: budget.diskWarningBytes, pressure: disk.freeBytes < budget.diskReserveBytes },
    containerStorage: storage,
    storageBreakdown: { executionLogsBytes, executionRecordsBytes, operationRecordsBytes, workloadMetadataBytes, reservationBytes, auditBytes,
      taskWorkspaces: { totalBytes: workspaceSizes.reduce((total, item) => total + item.bytes, 0), workspaces: workspaceSizes }, scanWarnings: storageScanWarnings },
    reservations: reservations.filter((item) => item.status !== 'released'),
    workloads: { total: records.length,
      activeTasks: records.filter((item) => item.workloadType === 'task' && ['creating', 'created', 'starting', 'running', 'stopping', 'removing', 'error', 'unknown'].includes(item.status)).length,
      activeProjectServices: records.filter((item) => item.workloadType === 'project-service' && ['creating', 'created', 'starting', 'running', 'stopping', 'removing', 'error', 'unknown'].includes(item.status)).length,
      removed: records.filter((item) => item.status === 'removed').length },
  };
}

async function appendAudit(action, details = {}) {
  await fs.mkdir(AUDIT_ROOT, { recursive: true, mode: 0o700 });
  const file = path.join(AUDIT_ROOT, `${new Date().toISOString().slice(0, 7)}.jsonl`);
  const entry = { at: new Date().toISOString(), action: auditSafeValue(action), pid: process.pid,
    details: Object.fromEntries(Object.entries(details).slice(0, 20).map(([key, value]) => [key, auditSafeValue(typeof value === 'string' ? value : JSON.stringify(value))])) };
  await withDurableLocks(LOCK_ROOT, ['audit-log'], async () => {
    const stat = await fs.stat(file).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (stat && stat.size > 10 * 1024 * 1024) {
      const rotated = `${file}.${Date.now()}`;
      await fs.rename(file, rotated);
      const old = (await fs.readdir(AUDIT_ROOT)).filter((name) => name.includes('.jsonl') && name !== path.basename(file)).sort();
      for (const name of old.slice(0, Math.max(0, old.length - 5))) await fs.rm(path.join(AUDIT_ROOT, name), { force: true });
    }
    await fs.appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  });
}

async function readAudit(limit = 100) {
  await fs.mkdir(AUDIT_ROOT, { recursive: true, mode: 0o700 });
  const names = (await fs.readdir(AUDIT_ROOT)).filter((name) => name.includes('.jsonl'));
  const files = await Promise.all(names.map(async (name) => ({ name, mtimeMs: (await fs.stat(path.join(AUDIT_ROOT, name)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const entries = [];
  for (const { name } of files) {
    const lines = (await fs.readFile(path.join(AUDIT_ROOT, name), 'utf8').catch(() => '')).split('\n').filter(Boolean).reverse();
    for (const line of lines) {
      try { entries.push(JSON.parse(line)); } catch { /* ignore malformed individual audit lines */ }
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}

async function maintenanceState() {
  try {
    const state = JSON.parse(await fs.readFile(MAINTENANCE_FILE, 'utf8'));
    return { paused: state.paused === true, updatedAt: state.updatedAt ?? null, reason: state.reason ?? null };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { paused: false, updatedAt: null, reason: null };
  }
}

async function assertWorkloadsNotPaused(operation) {
  const state = await maintenanceState();
  assert(!state.paused, `SANDBOX_MAINTENANCE_PAUSED: ${operation} is disabled while the emergency pause is active`);
}

async function setTaskSandboxRetention(request) {
  const record = await readRecord(request.sandboxId);
  assertWorkloadTypeMatch(record, 'task');
  assert(record.status !== 'removed', 'Cannot change retention on a removed task sandbox');
  const updated = { ...record, retained: request.retained, retentionUpdatedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await writeRecord(updated);
  await appendAudit(request.retained ? 'sandbox.retained' : 'sandbox.retention_released', { sandboxId: record.id, repositoryId: record.repositoryId, worktreeId: record.worktreeId });
  return { sandboxId: record.id, retained: request.retained, workload: updated };
}

async function reserveProjectResources(request) {
  const resources = safeResources({ ...request.resources, diskMiB: request.resources.diskMiB ?? 10240 });
  const diskMiB = resources.diskMiB;
  const records = await readWorkloadRecords();
  await assertManagedContainerAccounting(records);
  await assertProjectContainersAccounted(request.repositoryId, records);
  const projectWorkloads = records.filter((item) => ['project-service', 'project-dependency'].includes(item.workloadType) && item.repositoryId === request.repositoryId && item.status !== 'removed');
  const allReservations = await readReservations();
  const currentReservation = allReservations.find((item) => item.repositoryId === request.repositoryId && item.status !== 'released');
  // A repeated reservation request is a no-op even while its project service is
  // running. This is required for safe retries of project-environment.register.
  if (resourceReservationMatches(currentReservation, resources)) {
    return { reservation: currentReservation, unchanged: true, capacity: await resourceStatus() };
  }
  assert(!projectWorkloads.some((item) => ['creating', 'created', 'starting', 'running', 'stopping', 'removing', 'error', 'unknown'].includes(item.status)), 'Project resource reservation is already consumed by an active project-service workload');
  for (const workload of projectWorkloads) {
    const runtimeId = await resolveRuntimeId(workload);
    if (!runtimeId) continue;
    const state = await inspectContainerState(runtimeId);
    assert(['missing', 'exited', 'created', 'configured', 'stopped'].includes(state), 'Cannot resize project reservation while a project-service container is running or in an unknown state');
  }
  const reservations = allReservations.filter((item) => item.repositoryId !== request.repositoryId);
  const disk = await diskStatus();
  const candidate = { workloadType: 'project-reservation', repositoryId: request.repositoryId, resources: { ...resources, diskMiB } };
  const decision = evaluateResourceRequest({ records, reservations, requested: candidate, budget: resourceBudget(), freeDiskBytes: disk.freeBytes });
  assert(decision.allowed, decision.reasons.join('; '));
  const reservation = { ...candidate, status: 'reserved', reservedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await writeJsonAtomic(reservationPath(request.repositoryId), reservation);
  await appendAudit('resource.reserved', { repositoryId: request.repositoryId, resources: reservation.resources });
  return { reservation, capacity: await resourceStatus() };
}

async function releaseProjectResources(repositoryId) {
  safeRepositoryId(repositoryId);
  const records = await readWorkloadRecords();
  await assertManagedContainerAccounting(records);
  await assertProjectContainersAccounted(repositoryId, records);
  assert(!records.some((item) => ['project-service', 'project-dependency'].includes(item.workloadType) && item.repositoryId === repositoryId && item.status !== 'removed'), 'Cannot release project capacity while a project-service workload record still exists');
  const reservation = (await readReservations()).find((item) => item.repositoryId === repositoryId);
  if (!reservation || reservation.status === 'released') return { repositoryId, released: false, reason: 'no_active_reservation' };
  reservation.status = 'released';
  reservation.releasedAt = new Date().toISOString();
  reservation.updatedAt = reservation.releasedAt;
  await writeJsonAtomic(reservationPath(repositoryId), reservation);
  await appendAudit('resource.released', { repositoryId });
  return { repositoryId, released: true, reservation };
}

function parseContainerLabels(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  const labels = {};
  if (typeof value === 'string') {
    for (const item of value.split(',')) {
      const separator = item.indexOf('=');
      if (separator > 0) labels[item.slice(0, separator)] = item.slice(separator + 1);
    }
  }
  return labels;
}

export function normalizePodmanTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const goTimestamp = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))? ([+-]\d{2})(\d{2}) \S+$/.exec(raw);
  const candidate = goTimestamp
    ? goTimestamp[1] + 'T' + goTimestamp[2] + '.' + (goTimestamp[3] ?? '0').padEnd(3, '0').slice(0, 9) + goTimestamp[4] + ':' + goTimestamp[5]
    : raw;
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function parsePodmanInspectResult(parsed) {
  const container = Array.isArray(parsed) ? parsed[0] : parsed;
  const state = container && typeof container === 'object' && !Array.isArray(container) ? (container.State ?? container.state ?? null) : null;
  if (!state || typeof state !== 'object') return { startedAt: null, networkPid: null };
  const pid = Number(state.Pid ?? state.pid);
  return { startedAt: state.Running === true || state.running === true ? normalizePodmanTimestamp(state.StartedAt ?? state.startedAt) : null, networkPid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
}

export function parseNetworkNamespaceCounters(contents) {
  if (typeof contents !== 'string' || contents.length > 64 * 1024) return null;
  let rx = 0;
  let tx = 0;
  let interfaces = 0;
  for (const line of contents.split(/\r?\n/).slice(2)) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    if (!name || name === 'lo') continue;
    const counters = line.slice(separator + 1).trim().split(/\s+/);
    if (counters.length < 9 || !/^\d+$/.test(counters[0]) || !/^\d+$/.test(counters[8])) continue;
    const received = Number(counters[0]);
    const transmitted = Number(counters[8]);
    if (!Number.isSafeInteger(received) || !Number.isSafeInteger(transmitted)) return null;
    rx += received;
    tx += transmitted;
    interfaces += 1;
  }
  return interfaces > 0 && Number.isSafeInteger(rx) && Number.isSafeInteger(tx) ? { rxBytes: rx, txBytes: tx } : null;
}

async function inspectContainerRuntime(containerId) {
  try {
    const result = await runPodman(['inspect', '--format', 'json', containerId], 10_000, 256 * 1024);
    const parsed = JSON.parse(result.stdout || '[]');
    const inspected = parsePodmanInspectResult(parsed);
    let network = null;
    if (inspected.networkPid !== null) {
      try { network = parseNetworkNamespaceCounters(await fs.readFile('/proc/' + inspected.networkPid + '/net/dev', 'utf8')); }
      catch { /* network namespace counters are optional when procfs denies access */ }
    }
    return { startedAt: inspected.startedAt, network };
  } catch {
    return { startedAt: null, network: null };
  }
}

async function listManagedContainers({ includeMetrics = false } = {}) {
  const result = await runPodman(['ps', '--all', '--filter', 'label=io.cr8or.vps-mcp.workload', '--format', 'json'], 15_000, 1024 * 1024);
  const parsed = JSON.parse(result.stdout || '[]');
  assert(Array.isArray(parsed), 'Podman container inventory returned an invalid response');
  const containers = parsed.map((item) => {
    const labels = parseContainerLabels(item.Labels ?? item.Label ?? {});
    const state = String(item.State ?? item.Status ?? 'unknown').toLowerCase();
    return {
      containerId: String(item.Id ?? item.ID ?? '').toLowerCase(),
      workloadId: typeof labels['io.cr8or.vps-mcp.workload'] === 'string' && UUID.test(labels['io.cr8or.vps-mcp.