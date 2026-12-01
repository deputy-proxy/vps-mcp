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
import { buildProjectPodCreateArgs, buildProjectPodMemberArgs, projectPodName, projectWorkloadCgroupParent, validateProjectPodInspection, validateProjectPodRemovalInspection, validateProjectPodMigrationInspection, validateProjectPodInfraInspection, validateProjectPodMemberInspection, summarizeProjectPodInspection, summarizeProjectPodInfraInspection } from './project-pod.mjs';
import { APPROVED_PROJECT_DEPENDENCY_IMAGES, APPROVED_PROJECT_SERVICE_IMAGES, DEPENDENCIES, PROJECT_DEPENDENCY_RESOURCES, assertProjectDependencyContainerCreationAllowed, buildProjectDependencyCreateArgs, dependencyHealthCommand, dependencyStagingPaths, projectDependencyInspectionExpectation, projectDependencyWorkloadId, validateProjectDependencyDeclaration, validateProjectDependencyInspection } from './project-dependency.mjs';
import { SHARED_MYSQL_SERVICE, buildSharedMySqlCreateArgs, sharedProjectDatabaseIdentity, sharedProjectDatabaseProvisionSql, sharedProjectDatabaseRevokeSql, sharedProjectDatabaseRetireSql, assertSharedProjectDatabaseDump, sharedMySqlBootRecoveryAction, sharedMySqlEntrypointRecoveryAction, validateSharedMySqlInspection } from './shared-project-services.mjs';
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
const CGROUP_PARENT = projectWorkloadCgroupParent();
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
const OPERATIONS = new Set(['shared-mysql.ensure','shared-mysql.inspect','shared-mysql.stop','shared-mysql.recover','shared-mysql.project.prepare','shared-mysql.project.inspect','shared-mysql.project.provision','shared-mysql.project.revoke','shared-mysql.project.retire','image.inspect', 'image.pull', 'container.create', 'container.start', 'container.inspect', 'container.list', 'container.stop', 'container.remove', 'container.exec', 'container.logs', 'project-service.recover', 'project-dependency.prepare-secrets', 'project-dependency.create', 'project-dependency.inspect', 'project-dependency.start', 'project-dependency.stop', 'project-dependency.remove', 'project-dependency.recover', 'project-backup.create', 'project-backup.restore', 'project-service.create', 'project-service.inspect', 'project-service.start', 'project-service.stop', 'project-service.remove', 'project-environment.workloads.cleanup', 'dashboard.inventory', 'sandbox.exec', 'sandbox.fs.list', 'sandbox.fs.read', 'sandbox.fs.write', 'sandbox.execution.start', 'sandbox.execution.status', 'sandbox.execution.logs', 'sandbox.execution.cancel', 'sandbox.execution.list', 'resource.inspect', 'resource.reserve', 'resource.release', 'sandbox.retention.set', 'cleanup.preview', 'cleanup.run', 'cleanup.pause', 'workspace.write.begin', 'workspace.write.finish', 'audit.list']);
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
  assert(root === '/srv/vps-mcp-workspaces' || root === '/var/lib/vps-mcp/task-workspaces/worktrees' || root === '/var/lib/vps-mcp-development/task-workspaces/worktrees', 'Workspace root is not approved');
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
    'project-dependency.create': ['operation', 'workloadId', 'environmentId', 'profileVersion', 'repositoryId', 'dependency', 'image', 'resources', 'reservationResources', 'restartPolicy', 'podName'],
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
    'project-environment.workloads.cleanup': ['operation', 'repositoryId'],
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
    const dependencyProfileVersion = request.profileVersion ?? 2;
    assert(Number.isInteger(dependencyProfileVersion) && dependencyProfileVersion >= 1 && dependencyProfileVersion <= 1000, 'Project dependency profile version is invalid');
    assert(projectDependencyWorkloadId(request.environmentId, request.dependency, dependencyProfileVersion) === request.workloadId, 'Project dependency workload ID does not match its environment and dependency identity');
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
      && request.dependencies.every((item) => isValidNewProjectServiceDependency(item, request.environmentId, request.profileVersion)), 'New project-service workloads must use shared MySQL and project-scoped Redis only');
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
  if (request.operation === 'project-environment.workloads.cleanup') safeRepositoryId(request.repositoryId);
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
        if (stat.isFile() && !stat.isSymbolicLink()) total +=