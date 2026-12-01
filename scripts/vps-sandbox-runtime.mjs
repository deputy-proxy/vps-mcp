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
async function configureRedisAcl(record, runtimeId) {
  assert(record.dependency === 'redis' && typeof record.dependencyMounts?.secrets === 'string', 'Redis secret mount identity is missing');
  const password = (await fs.readFile(path.join(record.dependencyMounts.secrets, 'redis-app-password'), 'utf8')).trim();
  assert(/^[A-Za-z0-9_-]{32,128}$/.test(password), 'Redis application credential file is invalid');
  // The DHI image ships only its bundled immutable config. Configure the
  // project-local ACL through Redis' protocol, keeping credentials on stdin.
  const input = `ACL SETUSER default off\nACL SETUSER app reset on >${password} ~* &* +@all\n`;
  const result = await runPodmanWithInput(['exec', '-i', runtimeId, 'redis-cli'], input, 10_000, 8192);
  const output = result.stdout.trim().split('\n');
  assert(output.length === 2 && output.every((line) => line === 'OK'), 'Redis project ACL configuration did not return OK');
  return true;
}

async function projectDependencyHealth(record, runtimeId) {
  const command = dependencyHealthCommand(record.dependency);
  try {
    if (record.dependency === 'redis') { await configureRedisAcl(record, runtimeId); await runAuthenticatedRedisCommand(record, runtimeId, 'PING', 'PONG'); }
    else await runPodman(['exec', runtimeId, ...command], 5000, 8192);
    return { status: 'healthy', checks: [record.dependency === 'mysql' ? 'mysql-authenticated-ping' : 'redis-authenticated-ping'] };
  } catch (error) {
    return { status: 'unhealthy', checks: [error instanceof Error ? error.message.slice(0, 160) : 'health probe failed'] };
  }
}

async function createProjectDependencyWorkload(request) {
  const id = safeId(request.workloadId);
  const repositoryId = safeRepositoryId(request.repositoryId);
  const environmentId = safeId(request.environmentId);
  const dependency = request.dependency;
  assertProjectDependencyContainerCreationAllowed(dependency);
  const image = safeImage(request.image);
  const resources = safeResources(request.resources);
  const reservationResources = safeResources(request.reservationResources);
  const restartPolicy = safeRestartPolicy(request.restartPolicy);
  assert(restartPolicy === 'no', 'Project dependencies must use restart=no so ordered recovery controls startup');
  const parent = await readRecord(environmentId);
  assert(projectDependencyWorkloadId(environmentId, dependency, parent.profileVersion ?? 2) === id, 'Project dependency workload identity does not match its environment and profile version');
  validateProjectDependencyDeclaration(parent, { repositoryId, environmentId, dependency, image, resources, reservationResources });
  assert(request.podName === projectPodName(repositoryId), 'Project dependency must join its repository-private pod');
  const reservation = (await readReservations()).find((item) => item.repositoryId === repositoryId && item.status !== 'released');
  assert(resourceReservationMatches(reservation, reservationResources), 'SANDBOX_PROJECT_RESERVATION_MISMATCH: dependency aggregate reservation is missing or changed');
  for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB']) assert(resources[key] <= reservationResources[key], `SANDBOX_PROJECT_RESERVATION_EXCEEDED: dependency ${key} exceeds its aggregate reservation`);
  const existing = await readRecord(id).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (existing) {
    assert(existing.workloadType === 'project-dependency' && existing.repositoryId === repositoryId
      && existing.environmentId === environmentId && existing.dependency === dependency
      && existing.image === image && existing.restartPolicy === restartPolicy
      && JSON.stringify(existing.resources) === JSON.stringify(resources)
      && JSON.stringify(existing.reservationResources) === JSON.stringify(reservationResources),
    'Project dependency workload ID is already bound to different immutable attributes');
    assert(existing.status !== 'removed', 'Removed project dependency workload IDs are terminal; register a new environment before provisioning again');
    const runtimeId = await resolveRuntimeId(existing);
    if (runtimeId) {
      await verifyProjectDependency(existing, runtimeId);
      const runtimeState = await inspectContainerState(runtimeId);
      const status = runtimeState === 'running' ? 'running' : ['exited', 'stopped'].includes(runtimeState) ? 'stopped' : 'created';
      const reconciled = { ...existing, runtimeId, status, updatedAt: new Date().toISOString() };
      await writeRecord(reconciled);
      return { workload: reconciled, reused: true };
    }
    assert(['error', 'creating', 'created', 'stopped'].includes(existing.status), 'Unknown dependency runtime identity requires operator review');
    const named = await runPodman(['inspect', '--format', '{{.Id}}', 'vps-wl-' + id]).then((result) => result.stdout.trim()).catch((error) => {
      if (isContainerNotFound(error)) return null;
      throw error;
    });
    assert(!named, 'Dependency container exists without a verifiable runtime identity; operator review is required');
  }
  const currentRecords = await readWorkloadRecords();
  await assertManagedContainerAccounting(currentRecords);
  await assertProjectContainersAccounted(repositoryId, currentRecords);
  const reservations = await readReservations();
  const disk = await diskStatus();
  const admission = evaluateResourceRequest({
    // A retry that must recreate a missing container replaces the same durable
    // dependency record. Do not count that record and the requested replacement twice.
    records: currentRecords.filter((record) => record.id !== id), reservations,
    requested: { workloadType: 'project-dependency', repositoryId, resources },
    budget: resourceBudget(), freeDiskBytes: disk.freeBytes,
  });
  assert(admission.allowed, admission.reasons.join('; '));
  const projectPod = await ensureProjectPod(repositoryId);
  const mounts = await stageProjectDependencyMounts(repositoryId, id, dependency);
  const parentProfile = await readRecord(environmentId);
  const record = {
    id, workloadType: 'project-dependency', repositoryId, environmentId, profileVersion: parentProfile.profileVersion ?? 2, dependency,
    podName: projectPod.name, image, imageDigest: image.slice(image.lastIndexOf('@') + 1),
    restartPolicy, runtimeId: null, workspaceMount: null, dependencyMounts: mounts,
    resources, reservationResources, network: 'none', networkPolicy: 'project-private-no-egress',
    commandFingerprint: commandFingerprint(dependency === 'mysql' ? ['mysqld'] : ['redis-server', '/run/secrets/redis.conf']),
    desiredState: 'stopped', status: 'creating', createdAt: new Date().toISOString(), expiresAt: null, updatedAt: new Date().toISOString(),
  };
  await writeRecord(record);
  try {
    const args = buildProjectDependencyCreateArgs({
      workloadId: id, repositoryId, environmentId, dependency, image, resources, reservationResources,
      mounts, podName: projectPod.name, restartPolicy,
    });
    const result = await runPodman(args, 120_000);
    const runtimeId = result.stdout.trim().split(/\s+/)[0];
    assert(/^[a-f0-9]{12,64}$/i.test(runtimeId ?? ''), 'Podman returned an invalid dependency container ID');
    const created = { ...record, runtimeId, status: 'created', updatedAt: new Date().toISOString() };
    await writeRecord(created);
    await verifyProjectDependency(created, runtimeId);
    await appendAudit('project-dependency.created', { workloadId: id, repositoryId, environmentId, dependency, imageDigest: created.imageDigest, resources });
    return { workload: created };
  } catch (error) {
    const latest = await readRecord(id).catch(() => record);
    await writeRecord({ ...latest, status: 'error', error: error instanceof Error ? error.message.slice(0, 500) : 'Dependency creation failed', updatedAt: new Date().toISOString() });
    throw error;
  }
}

async function inspectProjectDependencyWorkload(workloadId) {
  const record = await readRecord(workloadId);
  assert(record.workloadType === 'project-dependency', 'Project dependency operation cannot target another workload type');
  const runtimeId = record.runtimeId ?? await resolveRuntimeId(record);
  if (!runtimeId) return { workload: record, runtime: null, health: { status: 'unknown', checks: ['runtime-container-missing'] } };
  const verified = await verifyProjectDependency(record, runtimeId);
  const state = await inspectContainerState(runtimeId);
  const health = state === 'running' ? await projectDependencyHealth(record, runtimeId) : { status: 'unknown', checks: ['dependency-not-running'] };
  const updated = { ...record, runtimeId, status: state === 'running' ? 'running' : ['exited', 'stopped'].includes(state) ? 'stopped' : record.status, updatedAt: new Date().toISOString() };
  await writeRecord(updated);
  return { workload: updated, runtime: { id: runtimeId, state, podId: verified.pod.id }, health };
}

async function waitForProjectDependency(record, runtimeId) {
  let last = { status: 'unhealthy', checks: ['not-yet-checked'] };
  for (let attempt = 0; attempt < 30; attempt += 1) {
    last = await projectDependencyHealth(record, runtimeId);
    if (last.status === 'healthy') return { ...last, attempts: attempt + 1 };
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Project ${record.dependency} dependency did not become healthy: ${last.checks.join('; ')}`);
}

async function startProjectDependencyWorkload(workloadId) {
  const record = await readRecord(workloadId);
  assert(record.workloadType === 'project-dependency' && record.status !== 'removed', 'Project dependency start cannot target another workload type');
  assert(record.dependency !== 'mysql', 'Legacy per-project MySQL dependency workloads cannot be started; migrate to the shared MySQL service');
  const reservation = (await readReservations()).find((item) => item.repositoryId === record.repositoryId && item.status !== 'released');
  assert(resourceReservationMatches(reservation, record.reservationResources), 'Project dependency aggregate reservation is missing or changed');
  const runtimeId = record.runtimeId ?? await resolveRuntimeId(record);
  assert(runtimeId, 'Project dependency runtime container is missing; operator review is required');
  await verifyProjectDependency(record, runtimeId);
  const pod = await inspectProjectPod(record.repositoryId);
  if (await inspectContainerState(pod.infraContainerId) !== 'running') await runPodman(['start', pod.infraContainerId], 60_000);
  if (await inspectContainerState(runtimeId) !== 'running') await runPodman(['start', runtimeId], 60_000);
  const state = await inspectContainerState(runtimeId);
  assert(state === 'running', 'Project dependency did not start with its private project pod');
  try {
    await verifyProjectServiceCgroupV2Limits(runtimeId, record.resources);
  } catch (error) {
    await runPodman(['stop', '--time', '1', runtimeId], 30_000).catch(() => {});
    await writeRecord({ ...record, runtimeId, status: 'error', desiredState: 'stopped', error: ('Dependency cgroup limits were not enforced: ' + (error instanceof Error ? error.message : 'verification failed')).slice(0, 500), updatedAt: new Date().toISOString() });
    throw new Error('Project dependency start rejected because effective cgroup v2 limits were not enforced');
  }
  const started = { ...record, runtimeId, status: 'running', desiredState: 'running', updatedAt: new Date().toISOString() };
  await writeRecord(started);
  try {
    const health = await waitForProjectDependency(started, runtimeId);
    if (record.dependency === 'mysql') {
      const sql = await fs.readFile(path.join(record.dependencyMounts.secrets, 'initialize.sql'), 'utf8');
      assert(sql.length > 0 && sql.length <= 16_384, 'MySQL initialization script is missing or exceeds its safe size');
      await runPodmanWithInput(['exec', '-i', runtimeId, 'mysql', '--defaults-extra-file=/run/secrets/mysql-root.cnf'], sql, 30_000, 32_768);
      await appendAudit('project-dependency.mysql.initialized', { workloadId, repositoryId: record.repositoryId, environmentId: record.environmentId });
    }
    await appendAudit('project-dependency.started', { workloadId, repositoryId: record.repositoryId, dependency: record.dependency, checks: health.checks });
    return { workload: started, health, output: 'dependency started in verified project pod' };
  } catch (error) {
    await runPodman(['stop', '--time', '1', runtimeId], 30_000).catch(() => {});
    await writeRecord({ ...started, status: 'error', desiredState: 'stopped', error: 'Dependency health or initialization failed; sensitive output was withheld', updatedAt: new Date().toISOString() });
    await appendAudit('project-dependency.start.failed', { workloadId, repositoryId: record.repositoryId, dependency: record.dependency });
    throw new Error(`Project ${record.dependency} dependency failed its health or initialization checks`);
  }
}

async function stopProjectDependencyWorkload(workloadId) {
  const record = await readRecord(workloadId);
  assert(record.workloadType === 'project-dependency', 'Project dependency stop cannot target another workload type');
  const runtimeId = record.runtimeId ?? await resolveRuntimeId(record);
  assert(runtimeId, 'Shared MySQL runtime container is missing; refusing to mark the service stopped');
  await verifySharedMySqlContainer(record, runtimeId);
  if (await inspectContainerState(runtimeId) === 'running') await runPodman(['stop', '--time', '10', runtimeId], 30_000);
  const stopped = { ...record, runtimeId, status: 'stopped', desiredState: 'stopped', updatedAt: new Date().toISOString() };
  await writeRecord(stopped);
  await appendAudit('project-dependency.stopped', { workloadId, repositoryId: record.repositoryId, dependency: record.dependency });
  return { workload: stopped, stopped: true };
}

async function removeProjectDependencyWorkload(request) {
  const record = await readRecord(request.workloadId).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!record) {
    const containers = await listManagedContainers();
    assert(!containers.some((item) => item.workloadId === request.workloadId || item.name === 'vps-wl-' + request.workloadId), 'Dependency record is missing but its container still exists; operator review is required');
    await unstageProjectDependencyMounts(request.repositoryId, request.workloadId, request.dependency);
    return { workload: null, removed: true, notFound: true };
  }
  assert(record.workloadType === 'project-dependency' && record.repositoryId === request.repositoryId && record.dependency === request.dependency,
    'Project dependency removal identity does not match its durable record');
  const runtimeId = record.runtimeId ?? await resolveRuntimeId(record);
  if (runtimeId) {
    const state = await inspectContainerState(runtimeId);
    if (state === 'running') await runPodman(['stop', '--time', '10', runtimeId], 30_000);
    await runPodman(['rm', '--force', runtimeId], 30_000).catch((error) => { if (!isContainerNotFound(error)) throw error; });
  }
  const podRemoval = await removeProjectPodIfEmpty(record.repositoryId);
  await unstageProjectDependencyMounts(record.repositoryId, record.id, record.dependency);
  const removed = { ...record, runtimeId: null, status: 'removed', desiredState: 'stopped', updatedAt: new Date().toISOString() };
  await writeRecord(removed);
  await appendAudit('project-dependency.removed', { workloadId: record.id, repositoryId: record.repositoryId, dependency: record.dependency, podRemoved: podRemoval.removed, persistentDataPreserved: record.dependency === 'mysql' });
  return { workload: removed, removed: true, podRemoved: podRemoval.removed };
}

export function projectDependencyBootRecoveryAction(record, runtimeState, parentDesiredState) {
  if (record.workloadType !== 'project-dependency' || record.status === 'removed') return 'skip';
  if (parentDesiredState === 'stopped') return runtimeState === 'running' ? 'stop' : runtimeState === 'missing' ? 'operator-review' : 'skip';
  if (record.dependency === 'mysql') return 'operator-review';
  if (parentDesiredState !== 'running' || record.desiredState !== 'running') return 'operator-review';
  return runtimeState === 'missing' ? 'operator-review' : runtimeState === 'running' ? 'verify' : 'start';
}

async function recoverProjectDependencyWorkloads() {
  const records = await readWorkloadRecords();
  const dependencies = records.filter((item) => item.workloadType === 'project-dependency' && item.status !== 'removed');
  const results = [];
  for (const record of dependencies) {
    try {
      const parent = records.find((item) => item.workloadType === 'project-service' && item.repositoryId === record.repositoryId && item.environmentId === record.environmentId);
      const runtimeId = record.runtimeId ?? await resolveRuntimeId(record);
      const state = runtimeId ? await inspectContainerState(runtimeId) : 'missing';
      const action = !parent || parent.status === 'removed' ? 'operator-review' : projectDependencyBootRecoveryAction(record, state, parent.desiredState);
      if (action === 'operator-review') {
        await writeRecord({ ...record, status: 'unknown', updatedAt: new Date().toISOString(), error: record.dependency === 'mysql' ? 'Legacy per-project MySQL workload is retired; migrate to the shared service before restarting' : 'Dependency container is missing during recovery' });
        results.push({ workloadId: record.id, status: 'operator-review' });
        continue;
      }
      if (action === 'start') {
        await startProjectDependencyWorkload(record.id);
        results.push({ workloadId: record.id, status: 'restarted' });
      } else if (action === 'stop') {
        await stopProjectDependencyWorkload(record.id);
        results.push({ workloadId: record.id, status: 'stopped' });
      } else if (action === 'verify') {
        const mounts = await stageProjectDependencyMounts(record.repositoryId, record.id, record.environmentId, record.dependency);
        const reconciled = { ...record, runtimeId, dependencyMounts: mounts };
        await writeRecord(reconciled);
        await verifyProjectDependency(reconciled, runtimeId);
        await verifyProjectServiceCgroupV2Limits(runtimeId, record.resources);
        const health = await waitForProjectDependency(reconciled, runtimeId);
        await writeRecord({ ...reconciled, status: 'running', updatedAt: new Date().toISOString() });
        results.push({ workloadId: record.id, status: 'running', checks: health.checks });
      } else {
        await writeRecord({ ...record, runtimeId: runtimeId ?? null, status: 'stopped', updatedAt: new Date().toISOString() });
        results.push({ workloadId: record.id, status: 'stopped' });
      }
    } catch (error) {
      await writeRecord({ ...record, status: 'unknown', error: error instanceof Error ? error.message.slice(0, 500) : 'Dependency recovery failed', updatedAt: new Date().toISOString() });
      results.push({ workloadId: record.id, status: 'operator-review' });
    }
  }
  await appendAudit('project-dependency.recovered', { count: results.length, operatorReview: results.filter((item) => item.status === 'operator-review').length });
  return { count: results.length, results, operatorReview: results.filter((item) => item.status === 'operator-review').length };
}


async function runBinaryCommand(command, args, timeoutMs = 900_000, maxBuffer = MAX_BACKUP_ARTIFACT_BYTES + 1) {
  return await new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'buffer', timeout: timeoutMs, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout ?? Buffer.alloc(0);
        error.stderr = stderr ?? Buffer.alloc(0);
        reject(error);
      } else resolve({ stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''), stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? '') });
    });
  });
}

async function writeAtomicBackupFile(file, data) {
  const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  await fs.rename(temporary, file);
}

async function assertSafeBackupTree(root) {
  const canonical = await fs.realpath(root);
  assert(canonical === root, 'Project storage backup source is not canonical');
  let count = 0;
  const visit = async (directory, depth) => {
    assert(depth <= 64, 'Project storage tree exceeds the safe directory depth');
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      count += 1;
      assert(count <= 100_000, 'Project storage tree exceeds the safe file count');
      assert(!entry.name.startsWith('.restore-storage-'), 'Project storage contains an interrupted restore staging directory; operator review is required');
      const full = path.join(directory, entry.name);
      const stat = await fs.lstat(full);
      assert(!stat.isSymbolicLink() && (stat.isDirectory() || stat.isFile()), 'Project storage backup rejects symbolic links and special files');
      if (stat.isDirectory()) await visit(full, depth + 1);
    }
  };
  await visit(root, 0);
}

async function readProjectBackupArtifacts(request, backupId) {
  const mounts = await stageProjectBackupMounts(request.repositoryId, request.environmentId, backupId);
  try {
    const keyText = await fs.readFile(path.join(mounts.secrets, 'backup.key'), 'utf8');
    const key = decodeProjectBackupKey(keyText.trim());
    const backupDirectory = path.join(mounts.backups, backupId);
    const directoryStat = await fs.lstat(backupDirectory);
    assert(directoryStat.isDirectory() && !directoryStat.isSymbolicLink() && await fs.realpath(backupDirectory) === backupDirectory,
      'Project backup directory is not canonical');
    const manifestPath = path.join(backupDirectory, 'manifest.json');
    const manifestStat = await fs.lstat(manifestPath);
    assert(manifestStat.isFile() && !manifestStat.isSymbolicLink() && await fs.realpath(manifestPath) === manifestPath && manifestStat.size <= 64 * 1024, 'Project backup manifest is not a bounded canonical file');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const expected = {
      backupId, repositoryId: request.repositoryId, environmentId: request.environmentId,
      profileId: request.profileId, profileVersion: request.profileVersion,
      enabledDependencies: request.enabledDependencies,
    };
    validateProjectBackupManifest(manifest, expected, key);
    const readArtifact = async (filename) => {
      const file = path.join(backupDirectory, filename);
      const stat = await fs.lstat(file);
      assert(stat.isFile() && !stat.isSymbolicLink() && await fs.realpath(file) === file && stat.size <= MAX_BACKUP_ARTIFACT_BYTES, 'Project backup artifact is not a bounded canonical file');
      return await fs.readFile(file);
    };
    const databaseCiphertext = await readArtifact(manifest.artifacts.database.file);
    const storageCiphertext = await readArtifact(manifest.artifacts.storage.file);
    const identity = { backupId, repositoryId: request.repositoryId, environmentId: request.environmentId };
    const database = decryptProjectBackupArtifact(databaseCiphertext, manifest.artifacts.database, key, identity, 'database');
    const storage = decryptProjectBackupArtifact(storageCiphertext, manifest.artifacts.storage, key, identity, 'storage');
    return { manifest, database, storage, mounts, backupDirectory };
  } catch (error) {
    await unstageProjectBackupMounts(request.repositoryId, request.environmentId, backupId).catch(() => {});
    throw error;
  }
}

async function createProjectEnvironmentBackup(request) {
  const app = await readRecord(request.applicationWorkloadId);
  assert(app.workloadType === 'project-service' && app.repositoryId === request.repositoryId && app.environmentId === request.environmentId && app.profileId === request.profileId && app.profileVersion === request.profileVersion && app.releaseId,
    'Project backup application workload identity does not match its environment');
  const actualDependencies = (app.dependencies ?? []).map((item) => item.name).sort();
  const expectedDependencies = [...request.enabledDependencies].sort();
  assert(JSON.stringify(actualDependencies) === JSON.stringify(expectedDependencies)
    && (app.dependencies ?? []).every((item) => isValidProjectServiceDependency(item, request.environmentId, true)), 'Project backup application dependency set does not match its environment');
  assert(app.projectMounts?.storage, 'Project backup requires the canonical application storage mount');
  await verifyProjectServiceMounts(app.projectMounts, request.repositoryId, app.id, app.releaseId);
  const mysqlId = projectDependencyWorkloadId(request.environmentId, 'mysql', app.profileVersion);
  const sharedMysql = app.dependencies?.find((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id);
  let mysql = null;
  let mysqlRuntimeId;
  let mysqlWasRunning;
  let databaseName = 'app';
  if (sharedMysql) {
    const database = await readSharedProjectDatabaseRecord(request.repositoryId, request.environmentId);
    assert(database.status === 'ready', 'Project backup requires an active shared MySQL database grant');
    const service = await ensureSharedMySqlService();
    mysqlRuntimeId = service.workload.runtimeId;
    mysqlWasRunning = true;
    databaseName = database.database;
    if (request.allowDatabaseIntegrityFailure === true) {
      assert(await sharedProjectDatabaseExists(request.repositoryId, mysqlRuntimeId, databaseName), 'Cannot create a safety backup because the shared MySQL database is missing');
    } else {
      await verifySharedMySqlProjectDatabase(request.repositoryId, request.environmentId, mysqlRuntimeId, database);
    }
  } else {
    mysql = await readRecord(mysqlId);
    assert(mysql.workloadType === 'project-dependency' && mysql.dependency === 'mysql' && mysql.repositoryId === request.repositoryId
      && mysql.environmentId === request.environmentId, 'Project backup requires the registered MySQL dependency');
    mysqlRuntimeId = mysql.runtimeId ?? await resolveRuntimeId(mysql);
    assert(mysqlRuntimeId, 'Project backup MySQL runtime identity is missing');
    await verifyProjectDependency(mysql, mysqlRuntimeId);
    mysqlWasRunning = await inspectContainerState(mysqlRuntimeId) === 'running';
  }
  const appRuntimeId = app.runtimeId ?? await resolveRuntimeId(app);
  assert(appRuntimeId && mysqlRuntimeId, 'Project backup workload runtime identity is missing');
  const appWasRunning = await inspectContainerState(appRuntimeId) === 'running';
  if (appWasRunning && !mysqlWasRunning) throw new Error('Cannot back up a running application while its MySQL service is stopped');
  if (request.enabledDependencies.includes('redis')) {
    const redisId = projectDependencyWorkloadId(request.environmentId, 'redis', app.profileVersion);
    const redis = await readRecord(redisId);
    assert(redis.workloadType === 'project-dependency' && redis.repositoryId === request.repositoryId && redis.environmentId === request.environmentId && redis.dependency === 'redis', 'Project backup Redis dependency identity does not match its environment');
    const redisRuntimeId = redis.runtimeId ?? await resolveRuntimeId(redis);
    if (appWasRunning && (!redisRuntimeId || await inspectContainerState(redisRuntimeId) !== 'running')) throw new Error('Cannot back up a running application while its enabled Redis dependency is stopped');
  }
  if (appWasRunning) {
    await runPodman(['stop', '--time', '10', appRuntimeId], 30_000);
    await writeRecord({ ...app, runtimeId: appRuntimeId, status: 'stopped', updatedAt: new Date().toISOString() });
  }
  if (!mysqlWasRunning && !sharedMysql) await startProjectDependencyWorkload(mysqlId);
  const mounts = await stageProjectBackupMounts(request.repositoryId, request.environmentId, request.backupId);
  let backupDirectory;
  try {
    const key = decodeProjectBackupKey((await fs.readFile(path.join(mounts.secrets, 'backup.key'), 'utf8')).trim());
    await assertSafeBackupTree(app.projectMounts.storage);
    const dump = await runPodman(['exec', mysqlRuntimeId, 'mysqldump', '--defaults-extra-file=/run/secrets/mysql-root.cnf', '--single-transaction', '--routines', '--triggers', '--events', '--add-drop-database', '--databases', databaseName], 900_000, MAX_BACKUP_ARTIFACT_BYTES + 1);
    const databasePlaintext = Buffer.from(dump.stdout, 'utf8');
    assert(databasePlaintext.length > 0 && databasePlaintext.length <= MAX_BACKUP_ARTIFACT_BYTES, 'MySQL logical backup is empty or exceeds the 256 MiB safety limit');
    if (sharedMysql) assertSharedProjectDatabaseDump(databasePlaintext, request.repositoryId);
    const storageResult = await runBinaryCommand('/usr/bin/tar', ['--numeric-owner', '--create', '--gzip', '--file', '-', '--directory', app.projectMounts.storage, '.']);
    assert(storageResult.stdout.length > 0 && storageResult.stdout.length <= MAX_BACKUP_ARTIFACT_BYTES, 'Project storage backup is empty or exceeds the 256 MiB safety limit');
    const identity = { backupId: request.backupId, repositoryId: request.repositoryId, environmentId: request.environmentId };
    const database = encryptProjectBackupArtifact(databasePlaintext, key, identity, 'database');
    const storage = encryptProjectBackupArtifact(storageResult.stdout, key, identity, 'storage');
    backupDirectory = path.join(mounts.backups, request.backupId);
    await fs.mkdir(backupDirectory, { mode: 0o700 });
    const directoryStat = await fs.lstat(backupDirectory);
    assert(directoryStat.isDirectory() && !directoryStat.isSymbolicLink() && await fs.realpath(backupDirectory) === backupDirectory,
      'New project backup directory is not canonical');
    await writeAtomicBackupFile(path.join(backupDirectory, database.metadata.file), database.ciphertext);
    await writeAtomicBackupFile(path.join(backupDirectory, storage.metadata.file), storage.ciphertext);
    const manifest = createProjectBackupManifest({
      ...request, enabledDependencies: request.enabledDependencies,
      artifacts: { database: database.metadata, storage: storage.metadata },
    }, key);
    await writeAtomicBackupFile(path.join(backupDirectory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const result = {
      backupId: request.backupId, repositoryId: request.repositoryId, environmentId: request.environmentId,
      profileId: request.profileId, profileVersion: request.profileVersion,
      createdAt: manifest.createdAt, encrypted: true,
      artifacts: { databaseBytes: database.metadata.encryptedBytes, storageBytes: storage.metadata.encryptedBytes },
    };
    await appendAudit('project-environment.backup.created', result).catch(() => {});
    return result;
  } finally {
    await unstageProjectBackupMounts(request.repositoryId, request.environmentId, request.backupId).catch(() => {});
    if (!mysqlWasRunning && !sharedMysql) await stopProjectDependencyWorkload(mysqlId).catch(() => {});
    if (appWasRunning) await startProjectServiceWorkload(app.id);
  }
}


async function restoreProjectEnvironmentBackup(request) {
  const app = await readRecord(request.applicationWorkloadId);
  assert(app.workloadType === 'project-service' && app.repositoryId === request.repositoryId && app.environmentId === request.environmentId && app.profileId === request.profileId && app.profileVersion === request.profileVersion && app.releaseId,
    'Project restore application workload identity does not match its environment');
  const actualDependencies = (app.dependencies ?? []).map((item) => item.name).sort();
  const expectedDependencies = [...request.enabledDependencies].sort();
  assert(JSON.stringify(actualDependencies) === JSON.stringify(expectedDependencies)
    && (app.dependencies ?? []).every((item) => isValidProjectServiceDependency(item, request.environmentId, true)), 'Project restore application dependency set does not match its environment');
  assert(app.projectMounts?.storage, 'Project restore requires the canonical application storage mount');
  await verifyProjectServiceMounts(app.projectMounts, request.repositoryId, app.id, app.releaseId);
  const mysqlId = projectDependencyWorkloadId(request.environmentId, 'mysql');
  const sharedMysql = app.dependencies?.find((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id);
  let mysql = null;
  let mysqlRuntimeId;
  let mysqlWasRunning;
  let databaseName = 'app';
  let sharedDatabaseRecord = null;
  if (sharedMysql) {
    const database = await readSharedProjectDatabaseRecord(request.repositoryId, request.environmentId);
    assert(database.status === 'ready', 'Project restore requires an active shared MySQL database grant');
    sharedDatabaseRecord = database;
    const service = await ensureSharedMySqlService();
    mysqlRuntimeId = service.workload.runtimeId;
    mysqlWasRunning = true;
    databaseName = database.database;
  } else {
    mysql = await readRecord(mysqlId);
    assert(mysql.workloadType === 'project-dependency' && mysql.dependency === 'mysql' && mysql.repositoryId === request.repositoryId
      && mysql.environmentId === request.environmentId, 'Project restore requires the registered MySQL dependency');
    mysqlRuntimeId = mysql.runtimeId ?? await resolveRuntimeId(mysql);
    assert(mysqlRuntimeId, 'Project restore MySQL runtime identity is missing');
    await verifyProjectDependency(mysql, mysqlRuntimeId);
    mysqlWasRunning = await inspectContainerState(mysqlRuntimeId) === 'running';
  }
  const redisId = request.enabledDependencies.includes('redis') ? projectDependencyWorkloadId(request.environmentId, 'redis') : null;
  const redis = redisId ? await readRecord(redisId) : null;
  if (redis) assert(redis.workloadType === 'project-dependency' && redis.dependency === 'redis' && redis.repositoryId === request.repositoryId
    && redis.environmentId === request.environmentId, 'Project restore Redis dependency identity does not match its environment');
  const source = await readProjectBackupArtifacts(request, request.backupId);
  if (sharedMysql) assertSharedProjectDatabaseDump(source.database, request.repositoryId);
  await unstageProjectBackupMounts(request.repositoryId, request.environmentId, request.backupId);
  let safetyBackupId = null;
  let safety = null;
  if (!sharedMysql || await sharedProjectDatabaseExists(request.repositoryId, mysqlRuntimeId, databaseName)) {
    safetyBackupId = randomUUID();
    await createProjectEnvironmentBackup({ ...request, backupId: safetyBackupId, ...(sharedMysql ? { allowDatabaseIntegrityFailure: true } : {}) });
    safety = await readProjectBackupArtifacts(request, safetyBackupId);
    await unstageProjectBackupMounts(request.repositoryId, request.environmentId, safetyBackupId);
  } else {
    await appendAudit('shared-mysql.project.restore.safety-backup-skipped', { repositoryId: request.repositoryId, environmentId: request.environmentId, reason: 'database-missing; no existing database contents to preserve' }).catch(() => {});
  }
  const appRuntimeId = app.runtimeId ?? await resolveRuntimeId(app);
  assert(appRuntimeId && mysqlRuntimeId, 'Project restore workload runtime identity is missing');
  const appWasRunning = await inspectContainerState(appRuntimeId) === 'running';
  const redisWasRunning = redis ? await inspectContainerState(redis.runtimeId ?? await resolveRuntimeId(redis)) === 'running' : false;
  if (appWasRunning && !mysqlWasRunning) throw new Error('Cannot restore while a running application has a stopped MySQL dependency');
  if (appWasRunning && redis && !redisWasRunning) throw new Error('Cannot restore while a running application has a stopped Redis dependency');
  let storageSwap = null;
  let databaseChanged = false;
  const restoreMounts = await stageProjectBackupMounts(request.repositoryId, request.environmentId, request.backupId);
  const restoreToken = randomUUID();
  const restoreDirectory = path.join(app.projectMounts.storage, '.restore-storage-' + restoreToken);
  const archivePath = path.join(restoreMounts.backups, '.restore-storage-' + restoreToken + '.tar.gz');
  try {
    if (appWasRunning) {
      await runPodman(['stop', '--time', '10', appRuntimeId], 30_000);
      await writeRecord({ ...app, runtimeId: appRuntimeId, status: 'stopped', updatedAt: new Date().toISOString() });
    }
    await assertSafeBackupTree(app.projectMounts.storage);
    await fs.writeFile(archivePath, source.storage, { mode: 0o600, flag: 'wx' });
    await fs.mkdir(restoreDirectory, { mode: 0o700 });
    await runBinaryCommand('/usr/bin/tar', ['--extract', '--gzip', '--file', archivePath, '--directory', restoreDirectory, '--no-same-owner', '--no-same-permissions']);
    await assertSafeBackupTree(restoreDirectory);
    if (!mysqlWasRunning && !sharedMysql) await startProjectDependencyWorkload(mysqlId);
    if (redis) {
      await startProjectDependencyWorkload(redisId);
      const redisRecord = await readRecord(redisId);
      const redisRuntimeId = redisRecord.runtimeId ?? await resolveRuntimeId(redisRecord);
      assert(redisRuntimeId, 'Redis runtime identity is missing during restore');
      await runAuthenticatedRedisCommand(redisRecord, redisRuntimeId, 'FLUSHDB', 'OK');
    }
    databaseChanged = true;
    await runPodmanWithInput(['exec', '-i', mysqlRuntimeId, 'mysql', '--defaults-extra-file=/run/secrets/mysql-root.cnf'], source.database, 900_000, 32_768);
    if (sharedMysql && sharedDatabaseRecord) await restoreSharedProjectDatabaseAccess(request.repositoryId, request.environmentId, mysqlRuntimeId, sharedDatabaseRecord);
    storageSwap = await replaceProjectStorageContents(app.projectMounts.storage, restoreDirectory, restoreMounts.backups, restoreToken);
    await startProjectServiceWorkload(app.id);
    if (!appWasRunning) {
      await runPodman(['stop', '--time', '10', appRuntimeId], 30_000);
      await writeRecord({ ...app, runtimeId: appRuntimeId, status: 'stopped', desiredState: 'stopped', updatedAt: new Date().toISOString() });
    }
    if (!redisWasRunning && redis) await stopProjectDependencyWorkload(redisId);
    if (!mysqlWasRunning && !sharedMysql) await stopProjectDependencyWorkload(mysqlId);
    const storageCommit = await storageSwap.commit();
    const result = {
      backupId: request.backupId, safetyBackupId, repositoryId: request.repositoryId,
      environmentId: request.environmentId, restored: true, healthVerified: true,
      storageCleanupPending: storageCommit.cleanupPending,
      redisCacheFlushed: Boolean(redis), createdAt: source.manifest.createdAt,
    };
    await appendAudit('project-environment.backup.restored', result).catch(() => {});
    return result;
  } catch (error) {
    try {
      await runPodman(['stop', '--time', '5', appRuntimeId], 30_000).catch(() => {});
      if (databaseChanged) {
        if (safety) {
          await runPodmanWithInput(['exec', '-i', mysqlRuntimeId, 'mysql', '--defaults-extra-file=/run/secrets/mysql-root.cnf'], safety.database, 900_000, 32_768);
          if (sharedMysql && sharedDatabaseRecord) await restoreSharedProjectDatabaseAccess(request.repositoryId, request.environmentId, mysqlRuntimeId, sharedDatabaseRecord);
        } else if (sharedMysql && sharedDatabaseRecord) {
          await runPodmanWithInput(['exec', '-i', mysqlRuntimeId, 'mysql', '--defaults-extra-file=/run/secrets/mysql-root.cnf'], sharedProjectDatabaseRevokeSql(request.repositoryId), 30_000, 4096).catch(() => {});
          await writeSharedProjectDatabaseRecord({ ...sharedDatabaseRecord, status: 'revoked', quotaEnforced: false, quotaInfo: null, updatedAt: new Date().toISOString() }).catch(() => {});
        }
      }
      if (storageSwap) await storageSwap.rollback();
      if (appWasRunning) await startProjectServiceWorkload(app.id);
      else {
        await runPodman(['stop', '--time', '10', appRuntimeId], 30_000).catch(() => {});
        await writeRecord({ ...app, runtimeId: appRuntimeId, status: 'stopped', desiredState: 'stopped', updatedAt: new Date().toISOString() }).catch(() => {});
      }
      if (!redisWasRunning && redis) await stopProjectDependencyWorkload(redisId).catch(() => {});
      if (!mysqlWasRunning && !sharedMysql) await stopProjectDependencyWorkload(mysqlId).catch(() => {});
    } catch (rollbackError) {
      await appendAudit('project-environment.backup.rollback-failed', { repositoryId: request.repositoryId, environmentId: request.environmentId, backupId: request.backupId, safetyBackupId, error: 'automatic rollback failed; operator review required' }).catch(() => {});
      throw new Error(safetyBackupId ? 'Project restore failed and automatic rollback requires operator review; the safety backup has been retained' : 'Project restore failed; shared MySQL project access was revoked and operator review is required');
    }
    throw new Error(safetyBackupId ? 'Project restore failed; the previous database and storage state was restored from the automatic safety backup' : 'Project restore failed; no previous database existed, and project access remains revoked');
  } finally {
    await fs.rm(archivePath, { force: true }).catch(() => {});
    await fs.rm(restoreDirectory, { recursive: true, force: true }).catch(() => {});
    await unstageProjectBackupMounts(request.repositoryId, request.environmentId, request.backupId).catch(() => {});
  }
}

async function createProjectServiceWorkload(request) {
  const id = safeId(request.workloadId);
  const repositoryId = safeRepositoryId(request.repositoryId);
  const environmentId = safeId(request.environmentId);
  assert(typeof request.profileId === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(request.profileId) && Number.isInteger(request.profileVersion) && request.profileVersion >= 1 && request.profileVersion <= 1000, 'Project-service profile identity is invalid');
  assert(Array.isArray(request.dependencies) && new Set(request.dependencies.map((item) => item.name)).size === request.dependencies.length
    && request.dependencies.every((item) => isValidNewProjectServiceDependency(item, environmentId)), 'New project-service workloads must use shared MySQL and project-scoped Redis only');
  if (request.profileId === 'laravel-php') assert(request.profileVersion >= 5 && request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'New Laravel workloads require laravel-php@5 or later and the shared MySQL service');
  if (request.profileId === 'project-dependency-acceptance') assert(request.profileVersion >= 2 && request.dependencies.some((item) => item.name === 'mysql' && item.serviceId === SHARED_MYSQL_SERVICE.id), 'The legacy per-project MySQL acceptance profile is retired; use version 2 with shared MySQL');
  const releaseId = safeId(request.releaseId);
  const image = safeImage(request.image);
  const resources = safeResources(request.resources);
  const reservationResources = safeResources(request.reservationResources);
  const restartPolicy = safeRestartPolicy(request.restartPolicy);
  let existing = await readRecord(id).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (existing && existing.status !== 'removed') {
    assert(existing.workloadType === 'project-service' && existing.repositoryId === repositoryId && (existing.environmentId ?? environmentId) === environmentId
      && (existing.profileId ?? request.profileId) === request.profileId && (existing.profileVersion ?? request.profileVersion) === request.profileVersion
      && JSON.stringify(existing.dependencies ?? []) === JSON.stringify(request.dependencies) && existing.releaseId === releaseId && existing.image === image && existing.restartPolicy === restartPolicy,
      'Project-service workload ID is already bound to different immutable attributes');
    assert(JSON.stringify({ ...existing.resources, diskMiB: existing.resources?.diskMiB ?? 10240 }) === JSON.stringify(resources),
      'Project-service resource reservation is immutable while its workload exists');
  }
  if (existing?.status === 'removed') {
    throw new Error('Removed project-service workload IDs are terminal; register a new project environment before provisioning again');
  }
  if (existing?.status === 'unknown') {
    const runtimeId = await resolveRuntimeId(existing);
    if (runtimeId) {
      await removeLegacyProjectServiceForReprovision(existing, runtimeId);
      existing = null;
    }
  }
  if (existing?.status === 'unknown') {
    const runtimeId = await resolveRuntimeId(existing);
    let namedContainerExists = false;
    try {
      await runPodman(['inspect', '--format', '{{.Id}}', 'vps-wl-' + id]);
      namedContainerExists = true;
    } catch (error) {
      if (!isContainerNotFound(error)) throw new Error('SANDBOX_RUNTIME_UNAVAILABLE: unable to verify the existing project-service container identity');
    }
    const containers = await listManagedContainers();
    assert(projectServiceMissingWorkloadReconciliationAllowed(existing, runtimeId, containers, namedContainerExists),
      'SANDBOX_RUNTIME_UNAVAILABLE: unknown project-service workload is not safe to reconcile; record retained for operator review');
    await removeProjectPodIfEmpty(repositoryId);
    await releaseProjectServiceMounts(existing);
    await fs.rm(path.dirname(recordPath(id)), { recursive: true, force: false });
    await appendAudit('project-service.missing-workload-reconciled', {
      workloadId: id, repositoryId, releaseId, persistentProjectDataPreserved: true,
    });
    existing = null;
  }
  const reservation = (await readReservations()).find((item) => item.repositoryId === repositoryId && item.status !== 'released');
  assert(resourceReservationMatches(reservation, reservationResources),
    'SANDBOX_PROJECT_RESERVATION_MISMATCH: aggregate project resources must exactly match the active repository reservation');
  for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB']) assert(resources[key] <= reservationResources[key],
    'SANDBOX_PROJECT_RESERVATION_EXCEEDED: application resources exceed the aggregate project reservation');
  let projectMounts = null;
  let projectPod = null;
  try {
    const currentRecords = await readWorkloadRecords();
    await assertProjectContainersAccounted(repositoryId, currentRecords);
    await assertProjectPodMembersAccounted(repositoryId, currentRecords);
    if (!existing) await removeEmptyLegacyProjectPod(repositoryId);
    projectPod = await ensureProjectPod(repositoryId);
    await applyProjectEnvironmentDiskQuota(repositoryId, id, reservationResources.diskMiB);
    projectMounts = await stageProjectServiceMounts(repositoryId, id, releaseId, request.dependencies.some((dependency) => dependency.serviceId === SHARED_MYSQL_SERVICE.id));
    await verifyProjectServiceMounts(projectMounts, repositoryId, id);
    const workload = await createWorkload({
      operation: 'container.create', workloadId: id, workloadType: 'project-service', repositoryId, environmentId, profileId: request.profileId, profileVersion: request.profileVersion, dependencies: request.dependencies,
      releaseId, projectMounts, image, resources, reservationResources, restartPolicy, command: request.command, network: 'none', podName: projectPod.name, readOnlyRootfs: true,
    });
    if (workload.runtimeId) {
      await verifyProjectServiceRestartPolicy(workload, workload.runtimeId);
      await verifyProjectServicePod(workload, workload.runtimeId);
    }
    await appendAudit('project-service.created', { workloadId: id, repositoryId, releaseId, imageDigest: image.slice(image.lastIndexOf('@') + 1), resources });
    return { workload };
  } catch (error) {
    const persisted = await readRecord(id).catch((readError) => readError.code === 'ENOENT' ? null : Promise.reject(readError));
    if (!persisted && projectMounts) await unstageProjectServiceMounts(repositoryId, id, releaseId).catch(() => {});
    if (!persisted && projectPod?.created) await removeProjectPodIfEmpty(repositoryId).catch(() => {});
    throw error;
  }
}
async function verifyProjectServiceRestartPolicy(record, runtimeId) {
  const result = await runPodman(['inspect', '--format', '{{.HostConfig.RestartPolicy.Name}}', runtimeId]);
  assert(result.stdout.trim() === record.restartPolicy, 'Project-service restart policy does not match its durable profile');
}
async function inspectProjectServiceWorkload(workloadId) {
  const record = await readRecord(workloadId);
  assert(record.workloadType === 'project-service', 'Project-service operation cannot target a task workload');
  if (record.status !== 'removed') await verifyProjectServiceMounts(record.projectMounts, record.repositoryId, record.id);
  const runtimeId = record.status === 'removed' ? null : await resolveRuntimeId(record);
  if (!runtimeId) return { workload: record, runtime: null, reconciliation: 'runtime container is missing; project-service record retained for operator review' };
  await verifyProjectServiceRestartPolicy(record, runtimeId);
  await verifyProjectServicePod(record, runtimeId);
  const result = await runPodman(['inspect', '--format', '{{json .State}}', runtimeId]);
  let runtime;
  try { runtime = JSON.parse(result.stdout.trim()); } catch { throw new Error('Podman returned invalid inspect JSON'); }
  const status = runtime.Status === 'running' ? 'running' : runtime.Status === 'exited' ? 'stopped' : record.status;
  const updated = { ...record, runtimeId, status, updatedAt: new Date().toISOString() };
  await writeRecord(updated);
  let health = { status: 'unknown', checkedAt: new Date().toISOString(), checks: [] };
  if (status === 'running') {
    if (isLegacyProjectServiceMountLayout(record.projectMounts)) {
      health = { status: 'unknown', checkedAt: new Date().toISOString(), checks: ['legacy-runtime-config-unavailable'] };
    } else try {
      const checked = await waitForProjectServiceHealth(
        () => runPodman(['exec', '--user', '10001:10001', runtimeId, ...projectServiceHealthProbeCommand()], 5000, 8192),
        { attempts: 1, intervalMs: 0 },
      );
      health = { status: checked.status, checkedAt: checked.checkedAt, checks: checked.checks };
    } catch {
      health = { status: 'unhealthy', checkedAt: new Date().toISOString(), checks: ['php-fpm'] };
    }
  }
  return { workload: updated, runtime, health };
}
export function projectServiceHealthProbeCommand() {
  const script = String.raw`
$socket = @fsockopen('127.0.0.1', 9000, $errno, $errstr, 2);
if (!is_resource($socket)) { fwrite(STDERR, 'PHP-FPM TCP health check failed'); exit(1); }
fclose($socket);
$env = @parse_ini_file('/tmp/vps-mcp-runtime.env', false, INI_SCANNER_RAW);
if (!is_array($env)) { fwrite(STDERR, 'Project runtime configuration is unreadable'); exit(1); }
if (($env['DB_CONNECTION'] ?? '') === 'mysql') {
  try { $dsn = !empty($env['DB_SOCKET']) ? 'mysql:unix_socket=' . $env['DB_SOCKET'] . ';dbname=' . ($env['DB_DATABASE'] ?? '') : 'mysql:host=127.0.0.1;port=3306;dbname=' . ($env['DB_DATABASE'] ?? 'app'); $pdo = new PDO($dsn, $env['DB_USERNAME'] ?? '', $env['DB_PASSWORD'] ?? '', [PDO::ATTR_TIMEOUT => 2]); $pdo->query('SELECT 1'); }
  catch (Throwable $error) { fwrite(STDERR, 'MySQL application authentication failed'); exit(1); }
}
if (isset($env['REDIS_PASSWORD'])) {
  if (!class_exists('Redis')) { fwrite(STDERR, 'Redis PHP extension is unavailable'); exit(1); }
  try { $redis = new Redis(); $redis->connect('127.0.0.1', 6379, 2); if (!$redis->auth([$env['REDIS_USERNAME'] ?? 'app', $env['REDIS_PASSWORD']])) throw new RuntimeException('auth'); $pong = $redis->ping(); if ($pong !== true && $pong !== '+PONG') throw new RuntimeException('ping'); }
  catch (Throwable $error) { fwrite(STDERR, 'Redis application authentication failed'); exit(1); }
}
`;
  return ['php', '-r', script];
}

export async function waitForProjectServiceHealth(probe, options = {}) {
  const attempts = options.attempts ?? 10;
  const intervalMs = options.intervalMs ?? 1000;
  assert(Number.isInteger(attempts) && attempts >= 1 && attempts <= 30, 'Health-check attempts must be between 1 and 30');
  assert(Number.isInteger(intervalMs) && intervalMs >= 0 && intervalMs <= 5000, 'Health-check interval must be between 0 and 5000ms');
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await probe();
      return { status: 'healthy', checkedAt: new Date().toISOString(), checks: ['php-fpm'], attempts: attempt };
    } catch {
      if (attempt < attempts && intervalMs > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  throw new Error('Project-service PHP-FPM health check failed after ' + attempts + ' attempts');
}
export function validateProjectServiceContainerSecurity(item, expectedRestartPolicy) {
  const host = item?.HostConfig ?? {};
  const config = item?.Config ?? {};
  const security = Array.isArray(host.SecurityOpt) ? host.SecurityOpt : [];
  const capDrop = Array.isArray(host.CapDrop) ? host.CapDrop : [];
  const capAdd = Array.isArray(host.CapAdd) ? host.CapAdd : [];
  const command = Array.isArray(config.CreateCommand) ? config.CreateCommand : [];
  const commandDropsAll = command.some((argument, index) =>
    argument === '--cap-drop=ALL' || (argument === '--cap-drop' && command[index + 1] === 'ALL'));
  const expandedCapabilityDropList = capDrop.length > 0
    && capDrop.every((capability) => /^CAP_[A-Z0-9_]+$/.test(capability));
  const dropsAllCapabilities = capDrop.includes('ALL') || (commandDropsAll && expandedCapabilityDropList);
  const violations = [];
  if (host.ReadonlyRootfs !== true) violations.push('root filesystem is not read-only');
  if (host.Privileged === true) violations.push('container is privileged');
  if (security.includes('no-new-privileges') !== true && security.includes('no-new-privileges:true') !== true) violations.push('no-new-privileges is missing');
  if (!security.some((option) => option === 'seccomp=/usr/share/containers/seccomp.json')) violations.push('approved seccomp profile is missing');
  if (capAdd.length > 0) violations.push('capabilities are added');
  if (!dropsAllCapabilities) violations.push('all capabilities are not dropped');
  if (host.RestartPolicy?.Name !== expectedRestartPolicy) violations.push('restart policy does not match the service profile');
  assert(violations.length === 0, 'Project-service runtime security contract failed: ' + violations.join('; '));
  return { verified: true };
}

export function validateProjectServiceCgroupV2Limits(values, resources) {
  const memory = /^\d+$/.test(values.memoryMax) ? BigInt(values.memoryMax) : null;
  const memorySwap = /^\d+$/.test(values.memorySwapMax) ? BigInt(values.memorySwapMax) : null;
  assert(memorySwap === 0n, 'Project-service cgroup memory.swap.max must be zero');
  assert(memory !== null && memory > 0n && memory <= BigInt(resources.memoryMiB) * 1024n * 1024n,
    'Project-service cgroup memory.max is missing, unbounded or exceeds its reservation');
  const cpu = values.cpuMax.trim().split(/\s+/);
  assert(cpu.length === 2 && /^\d+$/.test(cpu[0]) && /^\d+$/.test(cpu[1]),
    'Project-service cgroup cpu.max is missing or unbounded');
  const quota = BigInt(cpu[0]);
  const period = BigInt(cpu[1]);
  assert(quota > 0n && period > 0n && quota * 1000n <= BigInt(resources.cpuMilli) * period,
    'Project-service cgroup CPU quota exceeds its reservation');
  const pids = /^\d+$/.test(values.pidsMax) ? BigInt(values.pidsMax) : null;
  assert(pids !== null && pids > 0n && pids <= BigInt(resources.pids),
    'Project-service cgroup pids.max is missing, unbounded or exceeds its reservation');
  return { memoryMax: memory.toString(), cpuMax: cpu.join(' '), pidsMax: pids.toString() };
}
export function projectServiceCgroupTarget(cgroupRoot, cgroupPath, hasContainerSubgroup = false) {
  assert(typeof cgroupRoot === 'string' && path.isAbsolute(cgroupRoot), 'Cgroup root must be an absolute path');
  assert(typeof cgroupPath === 'string' && cgroupPath.length > 0 && !cgroupPath.split('/').includes('..'), 'Podman did not report a safe project-service cgroup path');
  const root = path.resolve(cgroupRoot);
  const scopeTarget = path.resolve(root, cgroupPath.replace(/^\/+/, ''));
  assert(scopeTarget.startsWith(root + path.sep), 'Project-service cgroup path escaped the cgroup v2 root');
  return hasContainerSubgroup ? path.join(scopeTarget, 'container') : scopeTarget;
}

async function verifyProjectServiceCgroupV2Limits(runtimeId, resources) {
  const cgroupPath = (await runPodman(['inspect', '--format', '{{.State.CgroupPath}}', runtimeId])).stdout.trim();
  const cgroupRoot = '/sys/fs/cgroup';
  const scopeTarget = projectServiceCgroupTarget(cgroupRoot, cgroupPath);
  const containerTarget = projectServiceCgroupTarget(cgroupRoot, cgroupPath, true);
  let hasContainerSubgroup = false;
  try {
    const child = await fs.stat(containerTarget);
    assert(child.isDirectory(), 'Project-service container cgroup subgroup is not a directory');
    hasContainerSubgroup = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const target = hasContainerSubgroup ? containerTarget : scopeTarget;
  const realTarget = await fs.realpath(target);
  assert(realTarget === target, 'Project-service cgroup path is not canonical');
  const controllers = await fs.readFile(path.join(cgroupRoot, 'cgroup.controllers'), 'utf8');
  for (const controller of ['cpu', 'memory', 'pids']) assert(controllers.split(/\s+/).includes(controller), 'Required cgroup v2 controller is unavailable: ' + controller);
  const [memoryMax, memorySwapMax, cpuMax, pidsMax] = await Promise.all([
    fs.readFile(path.join(target, 'memory.max'), 'utf8'),
    fs.readFile(path.join(target, 'memory.swap.max'), 'utf8'),
    fs.readFile(path.join(target, 'cpu.max'), 'utf8'),
    fs.readFile(path.join(target, 'pids.max'), 'utf8'),
  ]);
  return validateProjectServiceCgroupV2Limits({ memoryMax: memoryMax.trim(), memorySwapMax: memorySwapMax.trim(), cpuMax: cpuMax.trim(), pidsMax: pidsMax.trim() }, resources);
}

async function reconcileProjectServiceRuntimeEnvMount(record, projectMounts, runtimeId) {
  const inspectedResult = await runPodman(['inspect', '--format', '{{json .}}', runtimeId]);
  let member;
  try { member = JSON.parse(inspectedResult.stdout.trim()); } catch { throw new Error('Podman returned invalid project-service mount migration inspection JSON'); }
  if (!isLegacyProjectRuntimeEnvMountContract(member, projectMounts)) {
    await verifyProjectServicePod(record, runtimeId);
    return runtimeId;
  }

  const state = member.State?.Status;
  if (state === 'running') {
    await writeRecord({ ...record, runtimeId, status: 'running', desiredState: 'running', updatedAt: new Date().toISOString() });
    throw new Error('Project-service uses the legacy /app/.env mount and must be stopped before its runtime environment mount can be migrated');
  }
  assert(['created', 'exited'].includes(state), 'Legacy project-service runtime environment mount has an unknown state; operator review is required');
  assert(record.podName === projectPodName(record.repositoryId), 'Legacy project-service pod identity does not match its repository');
  const pod = await inspectProjectPod(record.repositoryId);
  validateProjectPodMemberInspection(member, pod);
  assert(member.Config?.Image === record.image && member.Config?.User === '10001:10001',
    'Legacy project-service image or application identity does not match its durable record');
  assert(member.Config?.Labels?.['io.cr8or.vps-mcp.workload'] === record.id
    && member.Config?.Labels?.['io.cr8or.vps-mcp.repository'] === record.repositoryId
    && member.Config?.Labels?.['io.cr8or.vps-mcp.type'] === 'project-service'
    && member.Config?.Labels?.['io.cr8or.vps-mcp.environment'] === record.environmentId
    && member.Config?.Labels?.['io.cr8or.vps-mcp.profile'] === record.profileId
    && member.Config?.Labels?.['io.cr8or.vps-mcp.profile-version'] === String(record.profileVersion)
    && member.Config?.Labels?.['io.cr8or.vps-mcp.image-digest'] === record.image.slice(record.image.lastIndexOf('@') + 1)
    && member.Config?.Labels?.['io.cr8or.vps-mcp.release'] === record.releaseId
    && member.Config?.Labels?.['io.cr8or.vps-mcp.pod'] === record.podName,
  'Legacy project-service labels do not match its durable environment identity');
  validateProjectServiceContainerSecurity(member, record.restartPolicy);
  const command = Array.isArray(member.Config?.Cmd) ? member.Config.Cmd : undefined;
  assert(commandFingerprint(command) === record.commandFingerprint,
    'Legacy project-service command does not match its durable workload fingerprint');

  try {
    await runPodman(['rm', runtimeId], 60_000);
  } catch (error) {
    await writeRecord({ ...record, runtimeId, status: 'error', error: ('Legacy project-service container could not be removed for safe mount migration: ' + (error instanceof Error ? error.message : 'remove failed')).slice(0, 500), updatedAt: new Date().toISOString() });
    throw error;
  }
  await writeRecord({ ...record, runtimeId: null, status: 'error', error: 'Recreating stopped project-service container for the isolated runtime environment mount contract', updatedAt: new Date().toISOString() });
  const recreated = await createWorkload({
    operation: 'container.create', workloadId: record.id, workloadType: 'project-service', repositoryId: record.repositoryId,
    environmentId: record.environmentId, profileId: record.profileId, profileVersion: record.profileVersion,
    dependencies: record.dependencies ?? [], releaseId: record.releaseId, projectMounts, image: record.image,
    resources: record.resources, reservationResources: record.reservationResources ?? record.resources,
    restartPolicy: record.restartPolicy, command, network: 'none', podName: record.podName, readOnlyRootfs: true,
  });
  assert(recreated.runtimeId, 'Project-service runtime container was not recreated during mount migration');
  await verifyProjectServiceRestartPolicy(recreated, recreated.runtimeId);
  await verifyProjectServicePod(recreated, recreated.runtimeId);
  await appendAudit('project-service.runtime-env-mount-migrated', {
    workloadId: record.id, repositoryId: record.repositoryId, previousRuntimeId: runtimeId,
    runtimeId: recreated.runtimeId, previousDestination: '/app/.env', destination: '/tmp/vps-mcp-runtime.env',
  });
  return recreated.runtimeId;
}

async function startProjectServiceWorkload(workloadId) {
  const initialRecord = await readRecord(workloadId);
  assert(initialRecord.workloadType === 'project-service' && initialRecord.status !== 'removed', 'Project-service operation cannot target a removed or task workload');
  assertProjectServiceStartable(initialRecord);
  const record = { ...initialRecord, status: 'starting', desiredState: 'running', updatedAt: new Date().toISOString() };
  await writeRecord(record);
  const reservations = await readReservations();
  const reservation = reservations.find((item) => item.repositoryId === record.repositoryId && item.status !== 'released');
  assert(resourceReservationMatches(reservation, record.reservationResources ?? record.resources), 'Project-service aggregate resource reservation is missing or does not match the workload');
  const projectMounts = await stageProjectServiceMounts(record.repositoryId, record.id, record.releaseId, Boolean(record.projectMounts.mysqlSocket));
  await verifyProjectServiceMounts(projectMounts, record.repositoryId, record.id);
  const initialRuntimeId = record.runtimeId ?? await resolveRuntimeId(record);
  assert(initialRuntimeId, 'Project-service runtime container is missing; operator review is required');
  const existingRuntimeId = await reconcileProjectServiceRuntimeEnvMount(record, projectMounts, initialRuntimeId);

  const dependencies = record.dependencies ?? [];
  const dependencyResults = [];
  for (const dependencyName of ['mysql', 'redis']) {
    const dependency = dependencies.find((item) => item.name === dependencyName);
    if (!dependency) continue;
    assert(record.environmentId, 'Project-service dependency environment identity is missing');
    if (dependencyName === 'mysql' && dependency.serviceId === SHARED_MYSQL_SERVICE.id) {
      assert(record.projectMounts.mysqlSocket === '/var/lib/vps-sandbox-mounts/projects/' + record.repositoryId + '/' + record.id + '/mysql-socket',
        'Shared MySQL socket is not mounted into the project application');
      const shared = await ensureSharedMySqlService();
      const database = await readSharedProjectDatabaseRecord(record.repositoryId, record.environmentId);
      assert(database.status === 'ready', 'Shared MySQL project database is not provisioned or has been revoked');
      const integrity = await verifySharedMySqlProjectDatabase(record.repositoryId, record.environmentId, shared.workload.runtimeId, database);
      dependencyResults.push({ dependency: dependencyName, result: { serviceId: SHARED_MYSQL_SERVICE.id, status: shared.workload.status, database: database.database, integrity } });
    } else {
      assert(dependency.workloadId === projectDependencyWorkloadId(record.environmentId, dependencyName, record.profileVersion ?? 2),
        'Project-service dependency identity does not match its registered environment');
      const dependencyRecord = await readRecord(dependency.workloadId);
      assert(dependencyRecord.workloadType === 'project-dependency' && dependencyRecord.repositoryId === record.repositoryId
        && dependencyRecord.environmentId === record.environmentId && dependencyRecord.dependency === dependencyName
        && dependencyRecord.status !== 'removed', `Required project ${dependencyName} workload is missing or has a mismatched identity`);
      dependencyResults.push({ dependency: dependencyName, result: await startProjectDependencyWorkload(dependencyRecord.id) });
    }
  }

  const pod = await inspectProjectPod(record.repositoryId);
  if (await inspectContainerState(pod.infraContainerId) !== 'running') await runPodman(['start', pod.infraContainerId], 60_000);
  const currentState = await inspectContainerState(existingRuntimeId);
  const result = currentState === 'running'
    ? { workload: await (async () => { const running = { ...record, runtimeId: existingRuntimeId, status: 'running', desiredState: 'running', updatedAt: new Date().toISOString() }; await writeRecord(running); return running; })(), runtime: { id: existingRuntimeId, state: currentState }, reused: true }
    : await mutate({ operation: 'container.start', workloadId, expectedWorkloadType: 'project-service' },
      () => runPodman(['start', existingRuntimeId], 60_000));
  const startedRecord = result.workload ?? await readRecord(workloadId);
  const runtimeId = startedRecord.runtimeId ?? existingRuntimeId;
  assert(runtimeId, 'Project-service runtime container identity is unavailable after start');
  try {
    const effectiveLimits = await verifyProjectServiceCgroupV2Limits(runtimeId, startedRecord.resources);
    await appendAudit('project-service.limits.verified', { workloadId, repositoryId: record.repositoryId, effectiveLimits });
    const health = await waitForProjectServiceHealth(
      () => runPodman(['exec', '--user', '10001:10001', runtimeId, ...projectServiceHealthProbeCommand()], 5000, 8192),
      { attempts: 10, intervalMs: 1000 },
    );
    await appendAudit('project-service.health.verified', { workloadId, repositoryId: record.repositoryId, checks: health.checks, attempts: health.attempts });
    return { ...result, health, dependencies: dependencyResults };
  } catch (error) {
    let stopFailure = null;
    try { await runPodman(['stop', '--time', '1', runtimeId], 30_000); }
    catch (stopError) { stopFailure = stopError instanceof Error ? stopError.message : 'stop failed'; }
    const latest = await readRecord(workloadId);
    await writeRecord({
      ...latest, status: 'error',
      error: ('Effective cgroup v2 resource limits or dependency health were not enforced: ' + (error instanceof Error ? error.message : 'verification failed')
        + (stopFailure ? '; container stop also failed: ' + stopFailure : '')).slice(0, 500),
      updatedAt: new Date().toISOString(),
    });
    await appendAudit('project-service.limits.rejected', { workloadId, repositoryId: record.repositoryId, stopFailure: Boolean(stopFailure) });
    throw new Error('Project-service start rejected because effective cgroup v2 limits or dependency connectivity were not verified' + (stopFailure ? ' and the container could not be stopped' : ''));
  }
}

async function stopProjectServiceWorkload(workloadId) {
  const record = await readRecord(workloadId);
  assert(record.workloadType === 'project-service' && record.status !== 'removed', 'Project-service stop cannot target a removed or task workload');
  const desired = { ...record, desiredState: 'stopped', updatedAt: new Date().toISOString() };
  await writeRecord(desired);
  const runtimeId = desired.runtimeId ?? await resolveRuntimeId(desired);
  if (runtimeId && await inspectContainerState(runtimeId) === 'running') await runPodman(['stop', '--time', '10', runtimeId], 30_000);
  const stopped = { ...desired, runtimeId: runtimeId ?? null, status: 'stopped', updatedAt: new Date().toISOString() };
  await writeRecord(stopped);
  await appendAudit('project-service.stopped', { workloadId, repositoryId: record.repositoryId });
  return { workload: stopped, stopped: true };
}

async function cleanupProjectEnvironmentWorkloads(repositoryId) {
  safeRepositoryId(repositoryId);
  const records = (await readWorkloadRecords()).filter((record) =>
    ['project-service', 'project-dependency'].includes(record.workloadType) && record.repositoryId === repositoryId);
  const active = records.filter((record) => record.status !== 'removed');
  assert(active.length === 0,
    'Cannot retire project environment while runtime workload records are not removed; deprovision and reconcile them first');

  const dependencies = records.filter((record) => record.workloadType === 'project-dependency');
  const services = records.filter((record) => record.workloadType === 'project-service');
  for (const record of dependencies) {
    assert(['mysql', 'redis'].includes(record.dependency), 'Project dependency record has an unsupported identity');
    await removeProjectDependencyWorkload({ workloadId: record.id, repositoryId, dependency: record.dependency });
  }
  for (const record of services) {
    assert(typeof record.releaseId === 'string' && record.projectMounts?.releaseId === record.releaseId,
      'Removed project-service record has no matching persisted release identity; operator review required');
    await removeProjectServiceWorkload({
      workloadId: record.id, repositoryId, releaseId: record.releaseId,
      sharedMysqlEnabled: record.dependencies?.some((dependency) => dependency.name === 'mysql' && dependency.scope === 'shared') === true,
    });
  }
  await appendAudit('project-environment.workloads.cleaned', { repositoryId, dependencyCount: dependencies.length, serviceCount: services.length });
  return { repositoryId, cleaned: true, dependencyCount: dependencies.length, serviceCount: services.length };
}

async function removeProjectServiceWorkload(request) {
  const { workloadId, repositoryId, releaseId } = request;
  const record = await readRecord(workloadId).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!record) {
    const containers = await listManagedContainers();
    assert(!containers.some((container) => container.workloadId === workloadId || container.name === 'vps-wl-' + workloadId),
      'Project-service workload record is missing but a container with its identity still exists; operator reconciliation is required');
    await removeProjectPodIfEmpty(repositoryId);
    await unstageProjectServiceMounts(repositoryId, workloadId, releaseId, request.sharedMysqlEnabled === true);
    await appendAudit('project-service.removed-missing-record', { workloadId, repositoryId, releaseId });
    return { workload: null, removed: true, notFound: true };
  }
  assert(record.workloadType === 'project-service' && record.repositoryId === repositoryId && record.releaseId === releaseId,
    'Project-service removal identity does not match its persisted workload record');
  await writeRecord({ ...record, desiredState: 'stopped', updatedAt: new Date().toISOString() });
  const result = await mutate({ operation: 'container.remove', workloadId, expectedWorkloadType: 'project-service' }, (current) => runPodman(['rm', '--force', current.runtimeId], 30_000));
  const podRemoval = await removeProjectPodIfEmpty(repositoryId);
  await releaseProjectServiceMounts(result.workload);
  await appendAudit('project-service.removed', { workloadId, repositoryId: record.repositoryId, releaseId, podRemoved: podRemoval.removed });
  return result;
}

async function mutate(request, action) {
  const record = await readRecord(request.workloadId);
  assertWorkloadTypeMatch(record, request.expectedWorkloadType);
  if (request.operation === 'container.start' && record.workloadType === 'project-service') await verifyProjectServiceMounts(record.projectMounts, record.repositoryId, record.id);
  if (request.operation === 'container.remove' && record.status === 'removed') return { workload: record, output: '' };
  assert(ACTIVE_STATES.has(record.status), 'Workload is not in a mutable lifecycle state');
  const runtimeId = await resolveRuntimeId(record);
  if (!runtimeId) {
    if (request.operation === 'container.remove') {
      const updatedAt = new Date().toISOString();
      await releaseWorkspaceMount(record);
      const removed = { ...record, status: 'removed', runtimeId: null, removedAt: updatedAt, updatedAt };
      await writeRecord(removed);
      await appendAudit('sandbox.removed', { sandboxId: removed.id, workloadType: removed.workloadType, repositoryId: removed.repositoryId, alreadyMissing: true });
      return { workload: removed, output: '' };
    }
    const missing = { ...record, status: 'unknown', updatedAt: new Date().toISOString() };
    await writeRecord(missing);
    throw new Error('Managed runtime container is missing; workload record retained for operator review');
  }
  const recovered = runtimeId === record.runtimeId ? record : { ...record, runtimeId, updatedAt: new Date().toISOString() };
  if (recovered !== record) await writeRecord(recovered);
  const current = await inspectContainerState(runtimeId);
  if (request.operation === 'container.start' && current === 'running') {
    const running = { ...recovered, status: 'running', updatedAt: new Date().toISOString() };
    await writeRecord(running);
    return { workload: running, output: '' };
  }
  if (request.operation === 'container.start' && current === 'paused') {
    const result = await runPodman(['unpause', runtimeId]);
    const updated = { ...recovered, status: 'running', updatedAt: new Date().toISOString() };
    await writeRecord(updated);
    await appendAudit('sandbox.started', { sandboxId: updated.id, workloadType: updated.workloadType, repositoryId: updated.repositoryId, resumed: true });
    return { workload: updated, output: result.stdout.trim() };
  }
  if (request.operation === 'container.stop' && ['missing', 'created', 'configured', 'exited', 'stopped'].includes(current)) {
    if (recovered.workloadType === 'task' && current !== 'missing') await markActiveExecutionsInterrupted(recovered.id, 'sandbox_stopped');
    const status = current === 'missing' ? 'unknown' : current === 'created' || current === 'configured' ? 'created' : 'stopped';
    const updatedAt = new Date().toISOString();
    const stopped = { ...recovered, status, ...(status === 'stopped' ? { stoppedAt: updatedAt } : {}), updatedAt };
    await writeRecord(stopped);
    const auditAction = status === 'unknown' ? 'sandbox.state.unknown' : status === 'created' ? 'sandbox.stop.noop' : 'sandbox.stopped';
    await appendAudit(auditAction, { sandboxId: stopped.id, workloadType: stopped.workloadType, repositoryId: stopped.repositoryId, runtimeState: current });
    return { workload: stopped, output: '' };
  }
  if (request.operation === 'container.remove' && current === 'missing') {
    const updatedAt = new Date().toISOString();
    await releaseWorkspaceMount(recovered);
    const removed = { ...recovered, status: 'removed', runtimeId: null, removedAt: updatedAt, updatedAt };
    await writeRecord(removed);
    await appendAudit('sandbox.removed', { sandboxId: removed.id, workloadType: removed.workloadType, repositoryId: removed.repositoryId, alreadyMissing: true });
    return { workload: removed, output: '' };
  }
  const allowedStates = request.operation === 'container.start' ? ['created', 'configured', 'exited', 'stopped']
    : request.operation === 'container.stop' ? ['running', 'paused']
    : ['running', 'paused', 'created', 'configured', 'exited', 'stopped'];
  assert(allowedStates.includes(current), `Managed runtime container is in an unsupported state for ${request.operation}: ${current}`);
  const intentStatus = request.operation === 'container.start' ? 'starting' : 'stopping';
  if (request.operation === 'container.stop' && recovered.workloadType === 'task') await cancelActiveSandboxExecutions(recovered.id, 'sandbox_stopped');
  await writeRecord({ ...recovered, status: intentStatus, updatedAt: new Date().toISOString() });
  const result = await action(recovered);
  if (request.operation === 'container.stop' && recovered.workloadType === 'task') await markActiveExecutionsInterrupted(recovered.id, 'sandbox_stopped');
  const status = request.operation === 'container.start' ? 'running'
    : request.operation === 'container.stop' ? 'stopped'
    : request.operation === 'container.remove' ? 'removed' : record.status;
  const updatedAt = new Date().toISOString();
  const updated = { ...recovered, status, ...(request.operation === 'container.stop' ? { stoppedAt: updatedAt } : {}), updatedAt };
  await writeRecord(updated);
  await appendAudit(`sandbox.${request.operation.slice('container.'.length)}`, { sandboxId: updated.id, workloadType: updated.workloadType, repositoryId: updated.repositoryId });
  return { workload: updated, output: result.stdout.trim() };
}
export function assertTaskSandboxWorkload(record) {
  assert(record?.workloadType === 'task', 'Sandbox tools are available only for task workloads');
}

async function taskSandboxRecord(sandboxId) {
  const record = await readRecord(sandboxId);
  assertTaskSandboxWorkload(record);
  assert(record.status === 'running', 'Task sandbox is not running');
  assert(record.runtimeId && record.workspaceMount?.destination === '/workspace', 'Task sandbox has no managed workspace mount');
  assert(record.workspaceMount.access === 'read-only' || record.workspaceMount.access === 'read-write', 'Task sandbox workspace access mode is invalid');
  assert(record.worktreeId && UUID.test(record.worktreeId), 'Task sandbox is missing its managed worktree identity');
  const configuredRoots = (process.env.VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const expected = configuredRoots.map((root) => expectedTaskWorkspacePath(root, record.repositoryId, record.worktreeId));
  const workspace = record.workspaceMount.path;
  assert(expected.includes(path.resolve(workspace)), 'Task sandbox workspace does not match its managed repository/worktree identity');
  const runtimeId = await resolveRuntimeId(record);
  assert(runtimeId, 'Task sandbox runtime container is missing');
  const runtimeState = await inspectContainerState(runtimeId);
  assert(runtimeState === 'running', 'Task sandbox runtime container is not running');
  const stat = await fs.lstat(workspace);
  assert(stat.isDirectory() && !stat.isSymbolicLink(), 'Managed workspace is not a real directory');
  const realWorkspace = await fs.realpath(workspace);
  assert(realWorkspace === workspace, 'Managed workspace path is not canonical');
  return { record, runtimeId };
}

function shellQuote(value) { return `'${String(value).replace(/'/g, "'\\''")}'`; }

export function buildSandboxFilesystemScript(operation, workspaceRoot = '/workspace') {
  const root = shellQuote(workspaceRoot);
  if (operation === 'sandbox.fs.list') return String.raw`
set -eu
root=${root}
relative=$1
if [ -n "$relative" ]; then cd "$root/$relative"; else cd "$root"; fi
resolved=$(pwd -P)
case "$resolved" in "$root"|"$root"/*) ;; *) echo 'Path escapes the assigned workspace' >&2; exit 126;; esac
for entry in ./* ./.[!.]* ./..?*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  [ -L "$entry" ] && continue
  if [ -d "$entry" ]; then kind=directory; size=0
  elif [ -f "$entry" ]; then kind=file; size=$(wc -c < "$entry" | tr -d '[:space:]')
  else continue
  fi
  name=$(printf '%s' "${'${entry#./}'}" | base64 | tr -d '\r\n')
  printf '%s\t%s\t%s\n' "$kind" "$size" "$name"
done
`;
  if (operation === 'sandbox.fs.read') return String.raw`
set -eu
root=${root}
relative=$1
parent=${'${relative%/*}'}
name=${'${relative##*/}'}
[ "$parent" != "$relative" ] || parent=.
cd "$root/$parent"
resolved=$(pwd -P)
case "$resolved" in "$root"|"$root"/*) ;; *) echo 'Path escapes the assigned workspace' >&2; exit 126;; esac
target="./$name"
[ ! -L "$target" ] || { echo 'Symbolic links are not permitted' >&2; exit 126; }
[ -f "$target" ] || { echo 'Only regular files can be read' >&2; exit 126; }
exec 3< "$target"
opened=$(readlink "/proc/$$/fd/3")
case "$opened" in "$root"|"$root"/*) ;; *) echo 'Opened file escapes the assigned workspace' >&2; exit 126;; esac
[ -f "/proc/$$/fd/3" ] || { echo 'Only regular files can be read' >&2; exit 126; }
size=$(stat -c '%s' "/proc/$$/fd/3")
[ "$size" -le 2097152 ] || { echo 'File exceeds the 2 MiB read limit' >&2; exit 126; }
base64 <&3 | tr -d '\r\n'
`;
  if (operation === 'sandbox.fs.write') return String.raw`
set -eu
root=${root}
relative=$1
case "$relative" in ''|/*) echo 'Path must be workspace-relative' >&2; exit 126;; esac
case "/$relative/" in */../*|*/./*) echo 'Path contains an unsafe component' >&2; exit 126;; esac
parent=${'${relative%/*}'}
name=${'${relative##*/}'}
[ "$parent" != "$relative" ] || parent=.
cd "$root/$parent"
resolved=$(pwd -P)
case "$resolved" in "$root"|"$root"/*) ;; *) echo 'Path escapes the assigned workspace' >&2; exit 126;; esac
target="./$name"
[ ! -L "$target" ] || { echo 'Symbolic links are not permitted' >&2; exit 126; }
if [ -e "$target" ] && [ ! -f "$target" ]; then echo 'Only regular files can be replaced' >&2; exit 126; fi
temporary=$(mktemp .vps-mcp.XXXXXX)
trap 'rm -f "$temporary"' EXIT
cat > "$temporary"
mv -f "$temporary" "$target"
trap - EXIT
`;
  throw new Error('Unsupported sandbox filesystem operation');
}

export function parseSandboxDirectoryListing(output) {
  return output.split('\n').filter(Boolean).map((line) => {
    const [type, size, encodedName] = line.split('\t');
    assert((type === 'file' || type === 'directory') && /^\d+$/.test(size ?? '') && typeof encodedName === 'string', 'Runtime returned an invalid filesystem listing');
    const nameBytes = Buffer.from(encodedName, 'base64');
    assert(nameBytes.toString('base64') === encodedName, 'Runtime returned an invalid filename encoding');
    let name;
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes); }
    catch { throw new Error('Runtime returned a filename that is not valid UTF-8'); }
    return { name, type, sizeBytes: Number(size) };
  });
}

export function decodeSandboxFile(encoded) {
  assert(typeof encoded === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(encoded), 'Runtime returned invalid file encoding');
  const data = Buffer.from(encoded, 'base64');
  assert(data.toString('base64') === encoded, 'Runtime returned invalid file encoding');
  assert(data.length <= MAX_SANDBOX_FILE_BYTES, 'File exceeds the 2 MiB read limit');
  let content;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw new Error('File is not valid UTF-8'); }
  return { content, sizeBytes: data.length };
}

export function hasSandboxCapacity(activeCount) {
  return Number.isInteger(activeCount) && activeCount >= 0 && activeCount < MAX_SANDBOX_CONCURRENCY;
}

export function isSandboxBusy(activeCount) { return Number.isInteger(activeCount) && activeCount > 0; }

export function assertTaskWorkspaceWritable(record) {
  assert(record?.workloadType === 'task' && record.workspaceMount?.access === 'read-write', 'Task sandbox workspace is read-only');
}

async function runPodmanWithInput(args, input, timeout = DEFAULT_TIMEOUT_MS, maxBuffer = MAX_RESPONSE_BYTES) {
  return await new Promise((resolve, reject) => {
    const invocation = buildPodmanInvocation(args);
    const child = execFile(invocation.command, invocation.args, {
      encoding: 'utf8', timeout, maxBuffer,
      env: buildPodmanEnvironment(),
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout ?? '';
        error.stderr = stderr ?? '';
        reject(error);
      } else resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
    });
    child.stdin.end(input);
  });
}

export function buildSandboxFilesystemArgs({ runtimeId, operation, path: relative }) {
  const script = buildSandboxFilesystemScript(operation);
  const interactive = operation === 'sandbox.fs.write';
  return ['exec', ...(interactive ? ['-i'] : []), runtimeId, 'sh', '-c', script, '--', relative];
}

async function sandboxFilesystem(request) {
  const { record, runtimeId } = await taskSandboxRecord(request.sandboxId);
  if (request.operation === 'sandbox.fs.write') {
    assertTaskWorkspaceWritable(record);
    const active = await listExecutionRecords(request.sandboxId);
    for (const item of active) if (['starting', 'running', 'cancelling'].includes(item.status)) await refreshExecutionStatus(request.sandboxId, item.id);
    const reconciled = await listExecutionRecords(request.sandboxId);
    assert(!reconciled.some((item) => ['starting', 'running', 'cancelling', 'unknown'].includes(item.status)), 'SANDBOX_EXECUTION_BUSY: cancel or wait for the background command before writing workspace files');
  }
  if (request.operation === 'sandbox.fs.write') {
    const result = await runPodmanWithInput(buildSandboxFilesystemArgs({ runtimeId, operation: request.operation, path: request.path }), request.content, 30_000, 128 * 1024);
    return { sandboxId: record.id, path: request.path, sizeBytes: Buffer.byteLength(request.content, 'utf8'), written: true, output: result.stdout.trim() };
  }
  const maxBuffer = request.operation === 'sandbox.fs.read' ? 3 * 1024 * 1024 : 1024 * 1024;
  const result = await runPodman(buildSandboxFilesystemArgs({ runtimeId, operation: request.operation, path: request.path }), 30_000, maxBuffer);
  if (request.operation === 'sandbox.fs.read') return { sandboxId: record.id, path: request.path, ...decodeSandboxFile(result.stdout.trim()) };
  return { sandboxId: record.id, path: request.path, entries: parseSandboxDirectoryListing(result.stdout) };
}

export function boundedSandboxOutput(stdout, stderr, maximumBytes) {
  const output = Buffer.from(redactSensitiveText(stdout), 'utf8');
  const error = Buffer.from(redactSensitiveText(stderr), 'utf8');
  const truncated = output.length + error.length > maximumBytes;
  const boundedOutput = output.subarray(0, maximumBytes);
  const remaining = Math.max(0, maximumBytes - boundedOutput.length);
  const boundedError = error.subarray(0, remaining);
  return { stdout: boundedOutput.toString('utf8'), stderr: boundedError.toString('utf8'), truncated };
}

export function buildSandboxExecArgs({ runtimeId, cwd, command, env = {} }) {
  validateWorkspaceRelativePath(cwd, true);
  const environment = Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const script = 'set -eu; root=/workspace; relative=$1; if [ -n "$relative" ]; then cd "$root/$relative"; else cd "$root"; fi; resolved=$(pwd -P); case "$resolved" in "$root"|"$root"/*) ;; *) echo "cwd escapes the assigned workspace" >&2; exit 126;; esac; shift; exec "$@"';
  return ['exec', '--workdir', '/workspace', ...environment, runtimeId, 'sh', '-c', script, '--', cwd, ...safeArgv(command)];
}

async function sandboxExecute(request) {
  const operationId = request.operationId ?? randomUUID();
  const sandboxId = safeId(request.sandboxId);
  const cwdRelative = request.cwd ?? '';
  const maxOutputBytes = request.maxOutputBytes ?? 262_144;
  const timeout = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fingerprint = createHash('sha256').update(JSON.stringify({ sandboxId, command: request.command, cwd: cwdRelative, timeout, maxOutputBytes, env: request.env ?? {} })).digest('hex');
  const existing = await readSandboxOperation(sandboxId, operationId);
  const replay = operationReplayDecision(existing, fingerprint);
  if (replay.action === 'conflict') throw new Error('SANDBOX_OPERATION_CONFLICT: operationId was already used with different command parameters');
  if (replay.action === 'busy') throw new Error('SANDBOX_BUSY: this operationId is already running');
  if (replay.action === 'unknown') throw new Error('SANDBOX_EXECUTION_UNKNOWN: the prior operation was interrupted; inspect the workspace before retrying with a new operationId');
  if (replay.action === 'replay') return { ...existing.result, operationId, reused: true };

  const { record, runtimeId } = await taskSandboxRecord(sandboxId);
  const activeExecutions = await listExecutionRecords(sandboxId);
  for (const item of activeExecutions) if (['starting', 'running', 'cancelling'].includes(item.status)) await refreshExecutionStatus(sandboxId, item.id);
  const reconciledExecutions = await listExecutionRecords(sandboxId);
  assert(!reconciledExecutions.some((item) => ['starting', 'running', 'cancelling', 'unknown'].includes(item.status)), 'SANDBOX_EXECUTION_BUSY: use execution status/logs/cancel while a background command is active');
  assert(runtimeId, 'Task sandbox runtime container is missing');
  await pruneSandboxOperations(sandboxId);
  const operation = { sandboxId, operationId, fingerprint, status: 'running', startedAt: new Date().toISOString() };
  await writeSandboxOperation(operation);
  await appendAudit('sandbox.exec.started', { sandboxId, operationId }).catch(() => {});
  let result;
  try {
    const args = buildSandboxExecArgs({ runtimeId, cwd: cwdRelative, command: request.command, env: request.env ?? {} });
    const podmanResult = await runPodman(args, timeout, maxOutputBytes + 1);
    const output = boundedSandboxOutput(podmanResult.stdout, podmanResult.stderr, maxOutputBytes);
    result = { sandboxId: record.id, cwd: cwdRelative, exitCode: 0, ...output, timedOut: false };
  } catch (error) {
    const failure = error;
    if (Number.isInteger(failure.code)) {
      const output = boundedSandboxOutput(failure.stdout ?? '', failure.stderr ?? '', maxOutputBytes);
      result = { sandboxId: record.id, cwd: cwdRelative, exitCode: failure.code, ...output, timedOut: false };
    } else if (failure.code === 'ETIMEDOUT' || failure.killed) {
      result = { sandboxId: record.id, cwd: cwdRelative, exitCode: null, ...boundedSandboxOutput(failure.stdout ?? '', failure.stderr ?? '', maxOutputBytes), timedOut: true };
    } else if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      result = { sandboxId: record.id, cwd: cwdRelative, exitCode: null, ...boundedSandboxOutput(failure.stdout ?? '', failure.stderr ?? '', maxOutputBytes), timedOut: false, truncated: true };
    } else {
      const failedResult = { sandboxId: record.id, operationId, cwd: cwdRelative, exitCode: null, stdout: '', stderr: '', timedOut: false, errorCode: 'execution_failed' };
      await writeSandboxOperation({ ...operation, status: 'failed', finishedAt: new Date().toISOString(), result: failedResult });
      await appendAudit('sandbox.exec.failed', { sandboxId, operationId, errorCode: 'execution_failed' }).catch(() => {});
      return { ...failedResult, operationId, reused: false };
    }
  }
  await writeSandboxOperation({ ...operation, status: 'completed', finishedAt: new Date().toISOString(), result });
  await appendAudit('sandbox.exec.completed', { sandboxId, operationId, exitCode: result.exitCode, timedOut: result.timedOut }).catch(() => {});
  return { ...result, operationId, reused: false };
}


function executionLogPaths(sandboxId, executionId) {
  const root = executionLogDirectory(sandboxId);
  const id = safeExecutionId(executionId);
  return { log: path.join(root, id + '.log'), identity: path.join(root, id + '.identity'), status: path.join(root, id + '.status'), reason: path.join(root, id + '.reason') };
}
async function readRegularText(file, maximumBytes = 4096) {
  let handle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximumBytes) return null;
    return await handle.readFile('utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function executionIdentityFromMount(sandboxId, executionId) {
  const raw = await readRegularText(executionLogPaths(sandboxId, executionId).identity);
  if (!raw) return null;
  const parts = raw.trim().split(' ');
  if (parts.length !== 3 || parts.some((part) => !/^[0-9]+$/.test(part))) return null;
  return { containerPid: Number(parts[0]), processGroupId: Number(parts[1]), processStartTime: parts[2] };
}
async function executionStatusFile(sandboxId, executionId) {
  const raw = await readRegularText(executionLogPaths(sandboxId, executionId).status, 64);
  if (raw === null) return null;
  const value = raw.trim();
  if (!/^-?[0-9]+$/.test(value)) return null;
  return Number(value);
}
async function refreshExecutionLogStats(record) {
  const file = executionLogPaths(record.sandboxId, record.id).log;
  let handle;
  try {
    handle = await fs.open(file, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) { record.logBytes = 0; record.logsUnavailable = true; return record; }
    if (stat.size > EXECUTION_POLICY.maxLogBytes) {
      await handle.truncate(EXECUTION_POLICY.maxLogBytes);
      record.logBytes = EXECUTION_POLICY.maxLogBytes;
      record.logTruncated = true;
    } else {
      record.logBytes = stat.size;
      record.logTruncated = record.logTruncated === true;
    }
    record.logsUnavailable = false;
  } catch (error) {
    if (error.code === 'ENOENT') record.logBytes = 0;
    else if (error.code === 'ELOOP' || error.code === 'EISDIR') {
      record.logBytes = 0;
      record.logsUnavailable = true;
    } else throw error;
  } finally {
    await handle?.close();
  }
  return record;
}

async function verifyExecutionIdentity(runtimeId, executionId, identity) {
  if (!identity || !Number.isSafeInteger(identity.containerPid) || identity.containerPid <= 1 ||
      identity.processGroupId !== identity.containerPid || !/^[0-9]+$/.test(String(identity.processStartTime))) return false;
  try {
    await runPodman(['exec', runtimeId, 'sh', '-c', buildExecutionIdentityCheckScript(), '--', executionId,
      String(identity.containerPid), String(identity.processGroupId), String(identity.processStartTime)], 10_000, 16 * 1024);
    return true;
  } catch { return false; }
}
async function refreshExecutionStatus(sandboxId, executionId) {
  const record = await readExecutionRecord(sandboxId, executionId);
  const terminalStatuses = ['completed', 'cancelled', 'timed_out', 'interrupted', 'failed'];
  if (terminalStatuses.includes(record.status)) {
    await refreshExecutionLogStats(record);
    return record;
  }

  const paths = executionLogPaths(sandboxId, executionId);
  const exitCode = await executionStatusFile(sandboxId, executionId);
  const reason = (await readRegularText(paths.reason, 128))?.trim() ?? null;
  const workload = await readRecord(sandboxId);
  assertWorkloadTypeMatch(workload, 'task');
  const runtimeId = await resolveRuntimeId(workload);
  const runtimeState = runtimeId
    ? await inspectContainerState(runtimeId)
    : 'missing';

  let identity = record.runtimeIdentity?.containerPid
    ? record.runtimeIdentity
    : record.status === 'starting' && Date.now() - Date.parse(record.createdAt) < 10_000
      ? await executionIdentityFromMount(sandboxId, executionId)
      : null;
  const processAlive = runtimeState === 'running' && identity
    ? await verifyExecutionIdentity(runtimeId, executionId, identity)
    : false;

  if (processAlive) {
    record.status = reason ? 'cancelling' : 'running';
    record.runtimeIdentity = { ...record.runtimeIdentity, ...identity, runtimeId };
    record.startedAt ??= record.createdAt;
  } else if (runtimeState !== 'running') {
    record.status = 'interrupted';
    record.cancelReason = runtimeState === 'missing' || workload.status === 'removed' ? 'sandbox_removed_or_missing' : 'sandbox_stopped';
    record.finishedAt ??= new Date().toISOString();
  } else if (identity && exitCode !== null) {
    record.status = reason === 'timeout' ? 'timed_out' : reason ? 'cancelled' : 'completed';
    record.exitCode = exitCode;
    record.cancelReason = reason === 'timeout' ? 'timeout' : reason;
    record.finishedAt ??= new Date().toISOString();
  } else if (identity && reason) {
    record.status = reason === 'timeout' ? 'timed_out' : 'cancelled';
    record.cancelReason = reason;
    record.finishedAt ??= new Date().toISOString();
  } else if (record.status === 'starting' && Date.now() - Date.parse(record.createdAt) < 10_000) {
    record.status = 'starting';
  } else {
    record.status = 'unknown';
    record.cancelReason = 'execution_identity_unavailable';
  }

  if (terminalStatuses.includes(record.status)) {
    record.logsExpireAt = new Date(Date.parse(record.finishedAt) + EXECUTION_POLICY.logRetentionMs).toISOString();
    record.recordExpireAt = new Date(Date.parse(record.finishedAt) + EXECUTION_POLICY.recordRetentionMs).toISOString();
  }
  record.updatedAt = new Date().toISOString();
  await refreshExecutionLogStats(record);
  await writeExecutionRecord(record);
  return record;
}

async function startSandboxExecution(request) {
  const sandboxId = safeId(request.sandboxId);
  const command = safeArgv(request.command);
  const cwd = request.cwd ?? '';
  validateWorkspaceRelativePath(cwd, true);
  const timeoutMs = request.timeoutMs ?? EXECUTION_POLICY.defaultTimeoutMs;
  assert(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= EXECUTION_POLICY.maxTimeoutMs, 'timeoutMs is outside the allowed range');
  const executionId = request.executionId ? safeExecutionId(request.executionId) : randomUUID();
  const requestFingerprint = createHash('sha256').update(JSON.stringify({ command: executionCommandMetadata(command).fingerprint, cwd, timeoutMs })).digest('hex');
  const existingExecution = await readExecutionRecord(sandboxId, executionId).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (existingExecution) {
    assert(existingExecution.requestFingerprint === requestFingerprint, 'SANDBOX_OPERATION_CONFLICT: executionId was already used with different command parameters');
    return { sandboxId, executionId, status: existingExecution.status, command: existingExecution.command, cwd: existingExecution.cwd,
      exitCode: existingExecution.exitCode, timeoutAt: existingExecution.timeoutAt, logLimitBytes: EXECUTION_POLICY.maxLogBytes, createdAt: existingExecution.createdAt, reused: true };
  }
  const { record: workload, runtimeId } = await taskSandboxRecord(sandboxId);
  assert(workload.executionMount?.destination === '/run/vps-mcp-executions' && workload.executionMount.path === executionLogDirectory(workload.id), 'SANDBOX_EXECUTION_UNAVAILABLE: sandbox was not created with durable execution storage');
  const executionMountStat = await fs.lstat(workload.executionMount.path);
  assert(executionMountStat.isDirectory() && !executionMountStat.isSymbolicLink() && await fs.realpath(workload.executionMount.path) === workload.executionMount.path, 'SANDBOX_EXECUTION_UNAVAILABLE: execution log mount is not canonical');
  assert(!activeExecutionStarts.has('__global__') && !activeExecutionStarts.has(request.sandboxId), 'SANDBOX_EXECUTION_BUSY: another execution is being started');
  activeExecutionStarts.add('__global__');
  activeExecutionStarts.add(request.sandboxId);
  try {
    await pruneExecutionRetention(request.sandboxId);
    const records = await listExecutionRecords(request.sandboxId);
    for (const item of records) if (['starting', 'running', 'cancelling', 'unknown'].includes(item.status)) await refreshExecutionStatus(request.sandboxId, item.id);
    const activeForSandbox = (await listExecutionRecords(request.sandboxId)).filter((item) => ['starting', 'running', 'cancelling', 'unknown'].includes(item.status)).length;
    assert(activeForSandbox < EXECUTION_POLICY.maxActivePerSandbox, 'SANDBOX_EXECUTION_QUOTA: maximum active executions for this sandbox reached');
    const allSandboxEntries = await fs.readdir(EXECUTION_RECORDS_DIR, { withFileTypes: true }).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
    for (const entry of allSandboxEntries) if (entry.isDirectory() && UUID.test(entry.name)) await pruneExecutionRetention(entry.name);
    let activeGlobal = 0;
    for (const entry of allSandboxEntries) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
      for (const item of await listExecutionRecords(entry.name)) {
        if (['starting', 'running', 'cancelling', 'unknown'].includes(item.status)) {
          await refreshExecutionStatus(entry.name, item.id);
          const refreshed = await readExecutionRecord(entry.name, item.id);
          if (['starting', 'running', 'cancelling', 'unknown'].includes(refreshed.status)) activeGlobal += 1;
        }
      }
    }
    assert(activeGlobal < EXECUTION_POLICY.maxActiveGlobal, 'SANDBOX_EXECUTION_QUOTA: global active execution limit reached');
    const usage = await sumRegularFileBytes(EXECUTION_LOG_ROOT);
    const sandboxUsage = await sumRegularFileBytes(executionLogDirectory(request.sandboxId));
    assertExecutionLogQuota({ globalBytes: usage, sandboxBytes: sandboxUsage });
    await runPodman(['exec', runtimeId, 'sh', '-c', 'for tool in setsid env head mkfifo awk sed grep tr sleep date ps; do command -v $tool >/dev/null 2>&1 || exit 127; done; ulimit -f 4097 >/dev/null 2>&1 || exit 127; test -d /run/vps-mcp-executions && test -w /run/vps-mcp-executions && test -r /proc/self/stat'], 10_000, 16 * 1024);
    const execution = createExecutionRecord({ sandboxId: workload.id, runtimeId, command, cwd, timeoutMs, id: executionId, requestFingerprint });
    await writeExecutionRecord(execution);
    try {
      await runPodman(buildExecutionStartArgs({ runtimeId, executionId: execution.id, cwd, timeoutMs, maxLogBytes: EXECUTION_POLICY.maxLogBytes, command }), 30_000, 32 * 1024);
    } catch (error) {
      execution.status = 'failed';
      execution.cancelReason = 'runtime_start_failed';
      execution.finishedAt = new Date().toISOString();
      execution.updatedAt = execution.finishedAt;
      await writeExecutionRecord(execution);
      throw error;
    }
    const deadline = Date.now() + 3000;
    let identity = null;
    while (Date.now() < deadline) {
      identity = await executionIdentityFromMount(workload.id, execution.id);
      if (identity) break;
      if (await executionStatusFile(workload.id, execution.id) !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (identity) {
      execution.runtimeIdentity = { runtimeId, ...identity, marker: execution.id };
      execution.status = 'running';
      execution.startedAt = new Date().toISOString();
    } else {
      execution.status = 'unknown';
      execution.cancelReason = 'runtime_identity_not_recorded';
    }
    execution.updatedAt = new Date().toISOString();
    await refreshExecutionLogStats(execution);
    await writeExecutionRecord(execution);
    const refreshed = await refreshExecutionStatus(workload.id, execution.id);
    return { sandboxId: workload.id, executionId: execution.id, status: refreshed.status, command: execution.command, cwd,
      exitCode: refreshed.exitCode, timeoutAt: execution.timeoutAt, logLimitBytes: EXECUTION_POLICY.maxLogBytes, createdAt: execution.createdAt, reused: false };
  } finally {
    activeExecutionStarts.delete(request.sandboxId);
    activeExecutionStarts.delete('__global__');
  }
}
function executionSummary(record) {
  return {
    executionId: record.id, sandboxId: record.sandboxId, status: record.status, command: record.command, cwd: record.cwd,
    exitCode: record.exitCode, timeoutAt: record.timeoutAt, cancelReason: record.cancelReason, logBytes: record.logBytes,
    logTruncated: record.logTruncated, logsExpired: record.logsExpired === true, logsUnavailable: record.logsUnavailable === true, logsExpireAt: record.logsExpireAt, createdAt: record.createdAt,
    startedAt: record.startedAt, finishedAt: record.finishedAt,
  };
}
async function listSandboxExecutions(sandboxId) {
  const workload = await readRecord(sandboxId);
  assertWorkloadTypeMatch(workload, 'task');
  await pruneExecutionRetention(sandboxId);
  const records = await listExecutionRecords(sandboxId);
  const result = [];
  for (const item of records.slice(-100)) result.push(await refreshExecutionStatus(sandboxId, item.id));
  return { sandboxId, executions: result.map(executionSummary) };
}
async function getSandboxExecutionStatus(sandboxId, executionId) {
  const workload = await readRecord(sandboxId);
  assertWorkloadTypeMatch(workload, 'task');
  return executionSummary(await refreshExecutionStatus(sandboxId, executionId));
}
async function getSandboxExecutionLogs(sandboxId, executionId, offset, maxBytes) {
  const workload = await readRecord(sandboxId);
  assertWorkloadTypeMatch(workload, 'task');
  await pruneExecutionRetention(sandboxId);
  const record = await refreshExecutionStatus(sandboxId, executionId);
  assert(!record.logsExpired, 'SANDBOX_EXECUTION_LOG_EXPIRED: execution logs passed their retention period');
  assert(!record.logsUnavailable, 'SANDBOX_EXECUTION_LOG_UNAVAILABLE: log path is not a regular file');
  const file = executionLogPaths(sandboxId, executionId).log;
  let handle;
  try {
    handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = await handle.stat();
    assert(stat.isFile() && stat.size <= EXECUTION_POLICY.maxLogBytes, 'Execution log is not a bounded regular file');
    const maximum = maxBytes ?? 65_536;
    const window = executionLogReadWindow(stat.size, offset, maximum);
    const { offset: start, length } = window;
    const buffer = Buffer.alloc(length);
    const result = length ? await handle.read(buffer, 0, length, start) : { bytesRead: 0 };
    const nextOffset = start + result.bytesRead;
    return { ...executionSummary(record), logs: redactSensitiveText(buffer.subarray(0, result.bytesRead).toString('utf8')), offset: start,
      nextOffset, sizeBytes: stat.size, hasMore: nextOffset < stat.size };
  } catch (error) {
    if (error.code === 'ENOENT') return { ...executionSummary(record), logs: '', offset: offset ?? 0, nextOffset: offset ?? 0, sizeBytes: 0, hasMore: false };
    if (error.code === 'ELOOP') throw new Error('SANDBOX_EXECUTION_LOG_UNAVAILABLE: log path is not a regular file');
    throw error;
  } finally {
    await handle?.close();
  }
}

async function cancelSandboxExecution(sandboxId, executionId, reason = 'cancelled') {
  const workload = await readRecord(sandboxId);
  assertWorkloadTypeMatch(workload, 'task');
  let record = await refreshExecutionStatus(sandboxId, executionId);
  if (!['starting', 'running', 'cancelling'].includes(record.status)) return { ...executionSummary(record), cancelled: false };
  const runtimeId = await resolveRuntimeId(workload);
  if (!runtimeId || workload.status === 'removed') {
    record.status = 'interrupted';
    record.cancelReason = 'sandbox_removed_or_missing';
    record.finishedAt = new Date().toISOString();
    record.updatedAt = record.finishedAt;
    await writeExecutionRecord(record);
    return { ...executionSummary(record), cancelled: false };
  }
  const identity = record.runtimeIdentity;
  if (!identity?.containerPid || !identity?.processGroupId || !identity?.processStartTime) {
    record.status = 'unknown';
    record.cancelReason = 'execution_identity_unavailable';
    record.updatedAt = new Date().toISOString();
    await writeExecutionRecord(record);
    return { ...executionSummary(record), cancelled: false };
  }
  try {
    await runPodman(['exec', runtimeId, 'sh', '-c', buildExecutionCancelScript(), '--', executionId, reason,
      String(identity.containerPid), String(identity.processGroupId), String(identity.processStartTime)], 10_000, 16 * 1024);
  } catch (error) {
    if (!Number.isInteger(error?.code)) throw error;
  }
  const deadline = Date.now() + 3000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 100));
    record = await refreshExecutionStatus(sandboxId, executionId);
  } while (Date.now() < deadline && ['starting', 'running', 'cancelling'].includes(record.status));
  if (['starting', 'running', 'cancelling'].includes(record.status)) {
    record.status = 'unknown';
    record.cancelReason = 'cancellation_not_confirmed';
    record.updatedAt = new Date().toISOString();
    await writeExecutionRecord(record);
  }
  return { ...executionSummary(record), cancelled: ['cancelled', 'timed_out', 'interrupted'].includes(record.status) };
}
async function cancelActiveSandboxExecutions(sandboxId, reason) {
  const records = await listExecutionRecords(sandboxId);
  for (const record of records) {
    if (['starting', 'running', 'cancelling'].includes(record.status)) {
      await cancelSandboxExecution(sandboxId, record.id, reason);
    }
  }
}
async function markActiveExecutionsInterrupted(sandboxId, reason) {
  for (const record of await listExecutionRecords(sandboxId)) {
    if (!['starting', 'running', 'cancelling', 'unknown'].includes(record.status)) continue;
    record.status = 'interrupted';
    record.cancelReason = reason;
    record.finishedAt = new Date().toISOString();
    record.logsExpireAt = new Date(Date.parse(record.finishedAt) + EXECUTION_POLICY.logRetentionMs).toISOString();
    record.recordExpireAt = new Date(Date.parse(record.finishedAt) + EXECUTION_POLICY.recordRetentionMs).toISOString();
    record.updatedAt = record.finishedAt;
    await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.fifo'), { force: true });
    await fs.rm(path.join(executionLogDirectory(sandboxId), record.id + '.cancel'), { force: true });
    await refreshExecutionLogStats(record);
    await writeExecutionRecord(record);
  }
}


async function readCgroupMetricFiles(runtimeId) {
  try {
    const result = await runPodman(['inspect', '--format', '{{.State.CgroupPath}}', runtimeId], 10_000, 16 * 1024);
    const rawPath = result.stdout.trim();
    if (!rawPath || rawPath.includes(String.fromCharCode(0))) return null;
    const root = '/sys/fs/cgroup';
    const relative = rawPath.startsWith(root + '/') ? path.relative(root, rawPath) : rawPath.replace(/^[/]+/, '');
    if (!relative || relative.split('/').some((part) => !part || part === '.' || part === '..')) return null;
    const directory = path.resolve(root, relative);
    const fromRoot = path.relative(root, directory);
    if (fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) return null;
    const names = ['cpu.stat', 'cpu.max', 'memory.current', 'memory.max', 'pids.current', 'pids.max'];
    const values = await Promise.all(names.map(async (name) => {
      try {
        const value = await fs.readFile(path.join(directory, name), 'utf8');
        return value.length <= 16 * 1024 ? value.trim() : null;
      } catch { return null; }
    }));
    if (!values.some((value) => value !== null)) return null;
    return Object.fromEntries(names.map((name, index) => [name, values[index]]));
  } catch {
    return null;
  }
}

async function dashboardInventory() {
  const [records, containers] = await Promise.all([readWorkloadRecords({ ensureDirectory: false }), listManagedContainers({ includeMetrics: true })]);
  const containerByWorkload = new Map(containers.filter((item) => item.workloadId).map((item) => [item.workloadId, item]));
  const taskRecords = records.filter((record) => record.workloadType === 'task' && record.status !== 'removed');
  const recordIds = new Set(taskRecords.map((record) => record.id));
  const workloads = await Promise.all(taskRecords
    .map(async (record) => {
      const container = containerByWorkload.get(record.id);
      const runtimeState = container?.state ?? (record.status === 'removed' ? 'removed' : 'unknown');
      const runtimeId = container?.containerId ?? null;
      let cgroup = null;
      let metricsStatus = 'unavailable';
      let runtimeStartedAt = null;
      let networkRxBytes = null;
      let networkTxBytes = null;
      let networkStatus = 'unavailable';
      if (runtimeState === 'running' && runtimeId) {
        try {
          const identityMatches = await verifyRuntimeContainerIdentity(record, runtimeId);
          if (identityMatches) {
            cgroup = await readCgroupMetricFiles(runtimeId);
            metricsStatus = cgroup ? 'available' : 'unavailable';
            runtimeStartedAt = container?.startedAt ?? null;
            networkRxBytes = container?.network?.rxBytes ?? null;
            networkTxBytes = container?.network?.txBytes ?? null;
            networkStatus = container?.network ? 'available' : 'unavailable';
          }
        } catch {
          metricsStatus = 'unavailable';
        }
      }
      return {
        id: record.id,
        repositoryId: record.repositoryId,
        worktreeId: record.worktreeId ?? null,
        imageDigest: record.imageDigest,
        resources: record.resources,
        networkPolicy: record.networkPolicy ?? null,
        retained: record.retained === true,
        lifecycleStatus: record.status,
        runtimeState,
        runtimeId,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        runtimeCreatedAt: container?.createdAt ?? null,
        runtimeStartedAt,
        networkRxBytes,
        networkTxBytes,
        networkStatus,
        cgroup,
        metricsStatus,
      };
    }));
  const unmatchedContainers = containers
    .filter((container) => container.workloadType === 'task' && (!container.workloadId || !recordIds.has(container.workloadId)))
    .map((container) => ({
      containerId: container.containerId,
      runtimeState: container.state,
      createdAt: container.createdAt,
      associationStatus: 'unmatched',
    }));
  const [sharedMysqlResult, sharedDatabaseRecords] = await Promise.all([
    inspectSharedMysqlService().then((result) => ({ status: 'available', result })).catch((error) => ({ status: error.code === 'ENOENT' ? 'not-provisioned' : 'unavailable', error: error instanceof Error ? error.message.slice(0, 240) : 'inspection failed' })),
    listSharedProjectDatabaseRecords({ createIfMissing: false }).catch((error) => { throw error; }),
  ]);
  const sharedMysql = sharedMysqlResult.status === 'available'
    ? { status: sharedMysqlResult.result.workload.status, desiredState: sharedMysqlResult.result.workload.desiredState, serviceId: SHARED_MYSQL_SERVICE.id, image: SHARED_MYSQL_SERVICE.image, resources: SHARED_MYSQL_SERVICE.resources, quotaInfo: sharedMysqlResult.result.workload.quotaInfo, health: sharedMysqlResult.result.health }
    : { status: sharedMysqlResult.status, error: sharedMysqlResult.error ?? null };
  const activeDatabaseRecords = sharedDatabaseRecords.filter((record) => record.status !== 'retired');
  return {
    collectedAt: new Date().toISOString(),
    workloads,
    unmatchedContainers,
    sharedServices: {
      mysql: {
        ...sharedMysql,
        projectDatabaseCount: activeDatabaseRecords.length,
        allocatedDatabaseQuotaMiB: activeDatabaseRecords.reduce((total, record) => total + record.quotaMiB, 0),
        databaseQuotaCapacityMiB: SHARED_MYSQL_SERVICE.projectDatabaseCapacityMiB,
        projectDatabaseQuotaMiB: SHARED_MYSQL_SERVICE.projectDatabaseQuotaMiB,
        maxConnectionsPerProject: SHARED_MYSQL_SERVICE.projectMaxConnections,
        databases: activeDatabaseRecords.map((record) => ({ repositoryId: record.repositoryId, database: record.database, status: record.status, quotaMiB: record.quotaMiB, quotaEnforced: record.quotaEnforced, maxConnections: record.maxConnections })),
      },
    },
    sources: {
      workloadRegistry: 'available',
      podmanInventory: 'available',
      sharedMysqlService: sharedMysqlResult.status,
      sharedProjectDatabases: 'available',
    },
  };
}

export function projectServiceBootRecoveryAction(record, runtimeState) {
  if (record.workloadType !== 'project-service' || record.status === 'removed') return 'skip';
  if (record.status === 'removing') return 'remove';
  if (isLegacyProjectServiceMountLayout(record.projectMounts)) {
    if (runtimeState === 'running') return 'stop';
    if (runtimeState === 'exited' || runtimeState === 'created') return 'reconcile-stopped';
    return 'operator-review';
  }
  if (record.status === 'stopping') return runtimeState === 'missing' ? 'operator-review' : 'stop';
  if (record.desiredState === 'running') return runtimeState === 'missing' ? 'operator-review' : 'start';
  if (record.desiredState === 'stopped') {
    if (runtimeState === 'running') return 'stop';
    if (runtimeState === 'missing') return 'operator-review';
    return 'skip';
  }
  if (record.status === 'running' || record.status === 'starting') return runtimeState === 'missing' ? 'operator-review' : 'start';
  if (record.status === 'creating') return runtimeState === 'missing' ? 'operator-review' : 'reconcile-create';
  if (record.status === 'created' || record.status === 'stopped') return runtimeState === 'missing' ? 'operator-review' : runtimeState === 'running' ? 'stop' : record.status === 'created' && runtimeState === 'exited' ? 'reconcile-create' : 'skip';
  return 'operator-review';
}

export function safeError(error) {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown runtime error');
  return redactSensitiveText(message).slice(0, 500);
}

export function projectServiceRecoveryFailureRecord(record, error, updatedAt = new Date().toISOString()) {
  return {
    ...record,
    status: 'unknown',
    error: safeError(error),
    updatedAt,
  };
}

export function projectServiceMissingWorkloadReconciliationAllowed(record, runtimeId, containers, namedContainerExists = false) {
  return record?.workloadType === 'project-service' &&
    record.status === 'unknown' &&
    runtimeId === null &&
    namedContainerExists === false &&
    Array.isArray(containers) &&
    !containers.some((container) => container.workloadId === record.id);
}

async function recoverProjectServiceWorkloads() {
  const records = (await readWorkloadRecords()).filter((record) => record.workloadType === 'project-service' && record.status !== 'removed');
  const results = [];
  for (const candidate of records) {
    try {
      await withDurableLocks(LOCK_ROOT, [`repository:${candidate.repositoryId}`, `workload:${candidate.id}`], async () => {
      const record = await readRecord(candidate.id);
      if (record.workloadType !== 'project-service' || record.status === 'removed') return;
      const runtimeId = await resolveRuntimeId(record);
      const runtimeState = runtimeId ? await inspectContainerState(runtimeId) : 'missing';
      const action = projectServiceBootRecoveryAction(record, runtimeState);
      if (action === 'skip') { results.push({ workloadId: record.id, action, status: record.status }); return; }
      if (action === 'operator-review') {
        const updated = { ...record, status: 'unknown', updatedAt: new Date().toISOString() };
        await writeRecord(updated);
        await appendAudit('project-service.boot-recovery-review-required', { workloadId: record.id, repositoryId: record.repositoryId, previousStatus: record.status });
        results.push({ workloadId: record.id, action, status: 'unknown' });
        return;
      }
      if (action === 'reconcile-stopped') {
        const stopped = { ...record, runtimeId, desiredState: 'stopped', status: 'stopped', updatedAt: new Date().toISOString() };
        await writeRecord(stopped);
        await appendAudit('project-service.legacy-state-reconciled', {
          workloadId: record.id, repositoryId: record.repositoryId, runtimeState, restartBlocked: true,
        });
        results.push({ workloadId: record.id, action, status: 'stopped' });
        return;
      }
      if (action === 'reconcile-create') {
        await verifyProjectServiceRestartPolicy(record, runtimeId);
        await verifyProjectServicePod(record, runtimeId);
        const status = runtimeState === 'running' ? 'running' : runtimeState === 'created' ? 'created' : runtimeState === 'exited' ? 'stopped' : 'unknown';
        const updated = { ...record, runtimeId, status, updatedAt: new Date().toISOString() };
        await writeRecord(updated);
        results.push({ workloadId: record.id, action, status });
        return;
      }
      if (action === 'stop') {
        const stopped = await stopProjectServiceWorkload(record.id);
        results.push({ workloadId: record.id, action, status: stopped.workload.status });
        return;
      }
      if (action === 'remove') {
        const removed = await removeProjectServiceWorkload({ workloadId: record.id, repositoryId: record.repositoryId, releaseId: record.releaseId });
        results.push({ workloadId: record.id, action, status: removed.workload?.status ?? 'removed' });
        return;
      }
      if (action === 'start') {
        await startProjectServiceWorkload(record.id);
        results.push({ workloadId: record.id, action, status: 'running' });
      }
      });
    } catch (error) {
      const message = safeError(error);
      let latestRecord = candidate;
      try { latestRecord = await readRecord(candidate.id); } catch {}
      const quarantined = projectServiceRecoveryFailureRecord(latestRecord, message);
      try {
        await writeRecord(quarantined);
      } catch (recordError) {
        await appendAudit('project-service.boot-recovery.failed', {
          workloadId: candidate.id,
          repositoryId: candidate.repositoryId,
          error: message,
          quarantineWriteError: safeError(recordError),
        });
        results.push({ workloadId: candidate.id, action: 'error', error: message, quarantineFailed: true });
        continue;
      }
      results.push({ workloadId: candidate.id, action: 'operator-review', status: 'unknown', error: message });
      await appendAudit('project-service.boot-recovery.review-required', {
        workloadId: candidate.id,
        repositoryId: candidate.repositoryId,
        previousStatus: latestRecord.status,
        error: message,
        restartBlocked: true,
      });
    }
  }
  const summary = { scanned: records.length, recovered: results.filter((item) => ['start', 'stop', 'remove', 'reconcile-create', 'reconcile-stopped'].includes(item.action)).length, operatorReview: results.filter((item) => ['operator-review', 'error'].includes(item.action)).length, results };
  await appendAudit('project-service.boot-recovery.completed', { scanned: summary.scanned, recovered: summary.recovered, operatorReview: summary.operatorReview });
  return summary;
}

async function execute(request) {
  if (request.operation === 'dashboard.inventory') return dashboardInventory();
  await ensureDataDir();
  if (request.operation === 'resource.inspect') return resourceStatus();
  if (request.operation === 'sandbox.retention.set') return setTaskSandboxRetention(request);
  if (request.operation === 'resource.reserve') return reserveProjectResources(request);
  if (request.operation === 'resource.release') return releaseProjectResources(request.repositoryId);
  if (request.operation === 'cleanup.preview') return cleanupPlan();
  if (request.operation === 'cleanup.run') return runCleanup({ dryRun: request.dryRun !== false, confirm: request.confirm === true });
  if (request.operation === 'cleanup.pause') return setMaintenancePause(request.paused);
  if (request.operation === 'workspace.write.begin') return beginWorkspaceWrite(request);
  if (request.operation === 'workspace.write.finish') return finishWorkspaceWrite(request.leaseId);
  if (request.operation === 'audit.list') return { entries: await readAudit(request.limit ?? 100) };
  if (request.operation === 'sandbox.execution.start') return startSandboxExecution(request);
  if (request.operation === 'sandbox.execution.list') return listSandboxExecutions(request.sandboxId);
  if (request.operation === 'sandbox.execution.status') return getSandboxExecutionStatus(request.sandboxId, request.executionId);
  if (request.operation === 'sandbox.execution.logs') return getSandboxExecutionLogs(request.sandboxId, request.executionId, request.offset, request.maxBytes);
  if (request.operation === 'sandbox.execution.cancel') return cancelSandboxExecution(request.sandboxId, request.executionId);
  if (request.operation === 'sandbox.exec') return sandboxExecute(request);
  if (request.operation.startsWith('sandbox.fs.')) return sandboxFilesystem(request);
  if (request.operation === 'image.inspect' || request.operation === 'image.pull') return imageOperation(request);
  if (request.operation === 'container.create') return createWorkload(request);
  if (request.operation === 'project-service.recover') return recoverProjectServiceWorkloads();
  if (request.operation === 'shared-mysql.ensure') return ensureSharedMySqlService();
  if (request.operation === 'shared-mysql.inspect') return inspectSharedMySqlService();
  if (request.operation === 'shared-mysql.stop') return stopSharedMySqlService();
  if (request.operation === 'shared-mysql.recover') return recoverSharedMySqlService();
  if (request.operation === 'shared-mysql.project.prepare') return prepareSharedMySqlProject(request);
  if (request.operation === 'shared-mysql.project.inspect') return inspectSharedMySqlProject(request);
  if (request.operation === 'shared-mysql.project.provision') return provisionSharedMySqlProject(request);
  if (request.operation === 'shared-mysql.project.revoke') return revokeSharedMySqlProject(request, false);
  if (request.operation === 'shared-mysql.project.retire') return revokeSharedMySqlProject(request, true);
  if (request.operation === 'project-dependency.prepare-secrets') return prepareProjectDependencySecrets(request);
  if (request.operation === 'project-dependency.create') return createProjectDependencyWorkload(request);
  if (request.operation === 'project-dependency.inspect') return inspectProjectDependencyWorkload(request.workloadId);
  if (request.operation === 'project-dependency.start') return startProjectDependencyWorkload(request.workloadId);
  if (request.operation === 'project-dependency.stop') return stopProjectDependencyWorkload(request.workloadId);
  if (request.operation === 'project-dependency.remove') return removeProjectDependencyWorkload(request);
  if (request.operation === 'project-dependency.recover') return recoverProjectDependencyWorkloads();
  if (request.operation === 'project-backup.create') return createProjectEnvironmentBackup(request);
  if (request.operation === 'project-backup.restore') return restoreProjectEnvironmentBackup(request);
  if (request.operation === 'project-service.create') return createProjectServiceWorkload(request);
  if (request.operation === 'project-service.inspect') return inspectProjectServiceWorkload(request.workloadId);
  if (request.operation === 'project-service.start') return startProjectServiceWorkload(request.workloadId);
  if (request.operation === 'project-service.stop') return stopProjectServiceWorkload(request.workloadId);
  if (request.operation === 'project-service.remove') return removeProjectServiceWorkload(request);
  if (request.operation === 'project-environment.workloads.cleanup') return cleanupProjectEnvironmentWorkloads(request.repositoryId);
  if (request.operation === 'container.list') {
    const entries = await fs.readdir(DATA_DIR, { withFileTypes: true });
    const records = [];
    for (const entry of entries) if (entry.isDirectory() && UUID.test(entry.name)) {
      try {
        const record = await readRecord(entry.name);
        if (record.status !== 'removed') {
          const runtimeId = await resolveRuntimeId(record);
          if (runtimeId) {
            const state = await inspectContainerState(runtimeId);
            const status = state === 'running' ? 'running' : state === 'created' ? 'created' : state === 'exited' ? 'stopped' : 'unknown';
            const reconciled = { ...record, runtimeId, status, updatedAt: new Date().toISOString() };
            await writeRecord(reconciled);
            records.push(reconciled);
          } else {
          if (!record.runtimeId && ['creating', 'starting', 'stopping', 'removing'].includes(record.status)) {
            const interrupted = { ...record, status: 'unknown', updatedAt: new Date().toISOString() };
            await writeRecord(interrupted);
            records.push(interrupted);
          } else {
            records.push(record);
          }
          }
        } else {
          records.push(record);
        }
      } catch { /* incomplete records remain on disk for operator review */ }
    }
    return { workloads: records };
  }
  const id = safeId(request.workloadId);
  if (request.operation === 'container.inspect') {
    const record = await readRecord(id);
    const runtimeId = await resolveRuntimeId(record);
    if (!runtimeId) {
      const missing = { ...record, status: 'unknown', updatedAt: new Date().toISOString() };
      await writeRecord(missing);
      return { workload: missing, runtime: null, reconciliation: 'runtime container is missing; record retained for operator review' };
    }
    const result = await runPodman(['inspect', '--format', '{{json .State}}', runtimeId]).catch(() => null);
    if (!result) {
      const missing = { ...record, status: 'unknown', updatedAt: new Date().toISOString() };
      await writeRecord(missing);
      return { workload: missing, runtime: null, reconciliation: 'runtime container is missing; record retained for operator review' };
    }
    let runtime;
    try { runtime = JSON.parse(result.stdout.trim()); } catch { throw new Error('Podman returned invalid inspect JSON'); }
    const status = runtime.Status === 'running' ? 'running' : runtime.Status === 'exited' ? 'stopped' : record.status;
    const updated = { ...record, runtimeId, status, updatedAt: new Date().toISOString() };
    await writeRecord(updated);
    return { workload: updated, runtime };
  }
  if (request.operation === 'container.start') return mutate(request, (r) => runPodman(['start', r.runtimeId]));
  if (request.operation === 'container.stop') return mutate(request, (r) => runPodman(['stop', '--time', '10', r.runtimeId], 30_000));
  if (request.operation === 'container.remove') {
    const record = await readRecord(id);
    assertWorkloadTypeMatch(record, request.expectedWorkloadType);
    const runtimeId = await resolveRuntimeId(record);
    if (!runtimeId) {
      if (record.workloadType === 'task') await markActiveExecutionsInterrupted(record.id, 'sandbox_removed');
      await releaseWorkspaceMount(record);
      const removed = { ...record, status: 'removed', updatedAt: new Date().toISOString() };
      await writeRecord(removed);
      await appendAudit('sandbox.removed', { sandboxId: id, workloadType: removed.workloadType, repositoryId: removed.repositoryId });
      return { workload: removed, removed: true };
    }
    if (record.workloadType === 'task') await cancelActiveSandboxExecutions(record.id, 'sandbox_removed');
    await writeRecord({ ...record, runtimeId, status: 'removing', updatedAt: new Date().toISOString() });
    const exists = await runPodman(['inspect', '--format', '{{.Id}}', runtimeId]).then(() => true).catch(() => false);
    if (!exists) {
      if (record.workloadType === 'task') await markActiveExecutionsInterrupted(record.id, 'sandbox_removed');
      await releaseWorkspaceMount(record);
      const missing = { ...record, status: 'removed', runtimeId: null, updatedAt: new Date().toISOString() };
      await writeRecord(missing);
      return { workload: missing, removed: true };
    }
    const result = await runPodman(['rm', '--force', runtimeId], 30_000);
    await releaseWorkspaceMount(record);
    if (record.workloadType === 'task') await markActiveExecutionsInterrupted(record.id, 'sandbox_removed');
    const updated = { ...record, status: 'removed', updatedAt: new Date().toISOString(), runtimeId: null };
    await writeRecord(updated);
    await appendAudit('sandbox.removed', { sandboxId: id, workloadType: updated.workloadType, repositoryId: updated.repositoryId });
    return { workload: updated, output: result.stdout.trim() };
  }
  if (request.operation === 'container.exec') {
    const record = await readRecord(id);
    assertTaskSandboxWorkload(record);
    const runtimeId = await resolveRuntimeId(record);
    assert(record.status === 'running' && runtimeId, 'Workload is not running');
    const argv = safeArgv(request.command);
    const timeout = Math.min(Math.max(Number.isInteger(request.timeoutMs) ? request.timeoutMs : DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
    try {
      const result = await runPodman(['exec', runtimeId, ...argv], timeout);
      return { workloadId: id, exitCode: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failure = error;
      if (Number.isInteger(failure.code)) return { workloadId: id, exitCode: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
      throw error;
    }
  }
  if (request.operation === 'container.logs') {
    const record = await readRecord(id);
    assertTaskSandboxWorkload(record);
    const runtimeId = await resolveRuntimeId(record);
    assert(runtimeId, 'Workload has no runtime container');
    const result = await runPodman(['logs', '--tail', '500', runtimeId], 30_000);
    return { workloadId: id, logs: result.stdout + result.stderr };
  }
  throw new Error('Unsupported runtime operation');
}
function respond(socket, value) {
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload, 'utf8') > MAX_RESPONSE_BYTES) socket.end(JSON.stringify({ error: 'Response exceeds configured limit' }) + '\n');
  else socket.end(payload + '\n');
}
export function durableLockKeys(request) {
  if (request.operation === 'container.create') return ['resource:global', `repository:${request.repositoryId}`, ...(request.worktreeId ? [`worktree:${request.worktreeId}`] : [])];
  if (['shared-mysql.ensure','shared-mysql.inspect','shared-mysql.stop','shared-mysql.recover'].includes(request.operation)) return ['resource:global', `workload:${SHARED_MYSQL_SERVICE.workloadId}`];
  if (['shared-mysql.project.prepare','shared-mysql.project.inspect','shared-mysql.project.provision','shared-mysql.project.revoke','shared-mysql.project.retire'].includes(request.operation)) return ['resource:global', `repository:${request.repositoryId}`, `workload:${SHARED_MYSQL_SERVICE.workloadId}`];
  if (request.operation === 'project-service.create' || request.operation === 'project-dependency.create') return ['resource:global', `repository:${request.repositoryId}`, `workload:${request.workloadId}`];
  if (request.operation === 'project-dependency.prepare-secrets') return [`repository:${request.repositoryId}`];
  if (request.operation === 'project-dependency.recover') return ['resource:global'];
  if (request.operation === 'project-backup.create' || request.operation === 'project-backup.restore') return ['resource:global', `repository:${request.repositoryId}`, `workload:${request.applicationWorkloadId}`];
  if (request.operation === 'project-service.recover') return ['resource:global'];
  if (request.operation === 'project-service.start' || request.operation === 'project-dependency.start') return ['resource:global', `workload:${request.workloadId}`];
  if (request.operation === 'project-service.stop' || request.operation === 'project-dependency.stop') return [`workload:${request.workloadId}`];
  if (request.operation === 'project-environment.workloads.cleanup') return ['resource:global', `repository:${request.repositoryId}`];
  if (request.operation === 'project-service.remove' || request.operation === 'project-dependency.remove') return ['resource:global', `repository:${request.repositoryId}`, `workload:${request.workloadId}`];
  if (request.operation === 'resource.reserve' || request.operation === 'resource.release') return ['resource:global', `repository:${request.repositoryId}`];
  if (request.operation === 'cleanup.run') return ['cleanup:global'];
  if (request.operation === 'container.exec') return [`workload:${request.workloadId}`];
  if (request.operation === 'cleanup.pause') return ['maintenance:global'];
  if (request.operation === 'workspace.write.begin') return ['maintenance:global', `worktree:${request.worktreeId}`];
  if (request.operation === 'sandbox.exec' || request.operation === 'sandbox.fs.write') return [`workload:${request.sandboxId}`];
  if (request.operation === 'sandbox.execution.start') return ['execution-start:global', `workload:${request.sandboxId}`];
  if (request.operation === 'sandbox.execution.cancel' || request.operation === 'sandbox.retention.set') return [`workload:${request.sandboxId}`];
  if (request.operation === 'container.start' || ['container.stop', 'container.remove', 'project-service.start', 'project-service.stop', 'project-service.remove'].includes(request.operation)) return ['workload:' + request.workloadId];
  return [];
}

export function isNewWorkOperation(request) {
  return ['container.create', 'container.start', 'container.exec', 'sandbox.exec', 'sandbox.fs.write', 'sandbox.execution.start', 'workspace.write.begin', 'shared-mysql.ensure', 'shared-mysql.stop', 'shared-mysql.recover', 'shared-mysql.project.prepare', 'shared-mysql.project.provision', 'shared-mysql.project.revoke', 'shared-mysql.project.retire', 'project-service.create', 'project-service.start', 'project-dependency.prepare-secrets', 'project-dependency.create', 'project-dependency.start', 'project-backup.create', 'project-backup.restore'].includes(request.operation);
}

async function executeWithLocks(request) {
  const keys = durableLockKeys(request);
  if (isNewWorkOperation(request) && !keys.includes('maintenance:global')) keys.push('maintenance:global');
  const run = async () => {
    if (isNewWorkOperation(request)) await assertWorkloadsNotPaused(request.operation);
    return execute(request);
  };
  return keys.length ? withDurableLocks(LOCK_ROOT, keys, run) : run();
}

function handleConnection(socket) {
  let input = '';
  let handled = false;
  socket.setTimeout(150_000);
  socket.on('data', async (chunk) => {
    if (handled) { socket.destroy(); return; }
    input += chunk.toString('utf8');
    if (Buffer.byteLength(input, 'utf8') > MAX_REQUEST_BYTES) { handled = true; respond(socket, { error: 'Request is too large' }); return; }
    const newline = input.indexOf('\n');
    if (newline < 0) return;
    handled = true;
    if (newline !== input.length - 1) { respond(socket, { error: 'Only one request is allowed per connection' }); return; }
    let requestForAudit;
    try {
      requestForAudit = parseRuntimeRequest(input.slice(0, newline));
      const request = requestForAudit;
      if (request.operation === 'workspace.write.finish') {
        respond(socket, { result: await execute(request) });
        return;
      }
      const sandboxId = request.sandboxId ?? (request.expectedWorkloadType === 'task' ? request.workloadId : null);
      const sandboxOperation = request.operation.startsWith('sandbox.') || sandboxId !== null;
      if (sandboxOperation) {
        const sandboxMutation = ['sandbox.exec', 'sandbox.fs.write', 'sandbox.execution.start', 'sandbox.execution.cancel', 'sandbox.retention.set'].includes(request.operation) ||
          (request.expectedWorkloadType === 'task' && ['container.start', 'container.stop', 'container.remove'].includes(request.operation));
        if (mutatingWorkloads.has(sandboxId) || (sandboxMutation && isSandboxBusy(activeSandboxWorkloads.get(sandboxId) ?? 0))) {
          respond(socket, { error: 'SANDBOX_BUSY: another task operation or lifecycle mutation is in progress' });
          return;
        }
        if (!hasSandboxCapacity(activeSandboxOperations)) {
          respond(socket, { error: 'SANDBOX_CAPACITY_EXCEEDED: maximum concurrent sandbox operations reached' });
          return;
        }
        if (sandboxMutation) mutatingWorkloads.add(sandboxId);
        activeSandboxOperations += 1;
        activeSandboxWorkloads.set(sandboxId, (activeSandboxWorkloads.get(sandboxId) ?? 0) + 1);
        try { respond(socket, { result: await executeWithLocks(request) }); }
        finally {
          activeSandboxOperations -= 1;
          const remaining = (activeSandboxWorkloads.get(sandboxId) ?? 1) - 1;
          if (remaining > 0) activeSandboxWorkloads.set(sandboxId, remaining);
          else activeSandboxWorkloads.delete(sandboxId);
          if (sandboxMutation) mutatingWorkloads.delete(sandboxId);
        }
      } else {
        const lifecycleMutation = ['container.start', 'container.stop', 'container.remove', 'project-service.start', 'project-service.stop', 'project-service.remove', 'project-dependency.start', 'project-dependency.stop', 'project-dependency.remove'].includes(request.operation);
        if (lifecycleMutation) {
          const id = request.workloadId;
          if (mutatingWorkloads.has(id) || isSandboxBusy(activeSandboxWorkloads.get(id) ?? 0)) {
            respond(socket, { error: 'SANDBOX_BUSY: task sandbox operations are active or a lifecycle mutation is already in progress' });
            return;
          }
          mutatingWorkloads.add(id);
        }
        const operation = operationQueue.then(() => executeWithLocks(request));
        operationQueue = operation.then(() => undefined, () => undefined);
        try { respond(socket, { result: await operation }); }
        finally { if (lifecycleMutation) mutatingWorkloads.delete(request.workloadId); }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const errorCode = message.match(/^[A-Z][A-Z0-9_]+(?=:)/)?.[0] ?? 'operation_failed';
      await appendAudit('operation.denied', { operation: requestForAudit?.operation ?? 'invalid', errorCode }).catch(() => {});
      respond(socket, { error: error instanceof Error ? error.message : 'Runtime operation failed' });
    }
  });
  socket.on('error', () => {});
  socket.on('timeout', () => socket.destroy());
}
async function recoverWorkspaceMounts() {
  const records = await readWorkloadRecords();
  for (const record of workspaceMountRecoveryCandidates(records)) {
    const runtimeId = await resolveRuntimeId(record);
    if (runtimeId) continue;
    await releaseWorkspaceMount(record);
    if (record.status === 'creating') {
      await writeRecord({ ...record, status: 'error', runtimeId: null, error: 'Creation was interrupted before a managed container could be confirmed', updatedAt: new Date().toISOString() });
    }
  }
}

async function main() {
  if (process.getuid() === 0) { console.error('Runtime agent must never run as root.'); process.exit(77); }
  if (process.env.USER !== 'vps-sandbox') { console.error('Runtime agent must run as vps-sandbox.'); process.exit(77); }
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1') {
    console.error('Runtime agent must be started by its systemd socket unit.'); process.exit(77);
  }

  try {
    await recoverSandboxOperations();
    await recoverWorkspaceMounts();
  } catch (error) {
    console.error(`Sandbox operation recovery failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exit(1);
    return;
  }

  const server = net.createServer(handleConnection);
  server.on('error', (error) => { console.error(error.message); process.exit(1); });
  server.listen({ fd: 3 });
  const reaper = setInterval(() => { void reapExpiredSandboxes(); }, 5 * 60 * 1000);
  reaper.unref();
  void reapExpiredSandboxes();
}
if (import.meta.url === `file://${process.argv[1]}`) void main();
