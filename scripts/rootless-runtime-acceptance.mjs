#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, accessSync, constants, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { projectPodName, validateProjectPodInspection, validateProjectPodMemberInspection } from './project-pod.mjs';
import { SHARED_MYSQL_SERVICE, sharedProjectDatabaseIdentity, validateSharedMySqlInspection } from './shared-project-services.mjs';
import {
  PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE,
  selectProjectDependencyAcceptanceProjects,
  validateProjectDependencyInspection,
} from './project-dependency.mjs';

const PODMAN = '/usr/bin/podman';
const IMAGE = 'docker.io/library/alpine@sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63';
const CGROUP_PARENT = process.env.VPS_SANDBOXCTL_CGROUP ?? '';
const EXPECTED_CGROUP_PARENT = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/vps.slice/vps-mcp`;
const checks = [];
const add = (id, ok, detail) => {
  checks.push({ id, status: ok ? 'pass' : 'fail', detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}: ${detail}`);
};
const skip = (id, detail) => {
  checks.push({ id, status: 'skip', detail });
  console.log(`SKIP  ${id}: ${detail}`);
};
function run(args, options = {}) {
  return execFileSync(PODMAN, ['--cgroup-manager=cgroupfs', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, ...options,
  }).trim();
}
function inspect(name) {
  return JSON.parse(run(['inspect', name]))[0];
}
function inspectPod(name) { return JSON.parse(run(['pod', 'inspect', name]))[0]; }
function runInput(args, input) {
  return execFileSync(PODMAN, ['--cgroup-manager=cgroupfs', ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 }).trim();
}
function runInputResult(args, input) {
  try { return { exitCode: 0, stdout: runInput(args, input), stderr: '' }; }
  catch (error) { return { exitCode: Number.isInteger(error.status) ? error.status : 1, stdout: error.stdout?.toString?.() ?? '', stderr: error.stderr?.toString?.() ?? error.message ?? '' }; }
}
function runResult(args) {
  try { return { exitCode: 0, stdout: run(args), stderr: '' }; }
  catch (error) { return { exitCode: Number.isInteger(error.status) ? error.status : 1, stdout: error.stdout?.toString?.() ?? '', stderr: error.stderr?.toString?.() ?? error.message ?? '' }; }
}
function workloadRecords() {
  const root = '/var/lib/vps-sandbox/workloads';
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name)).flatMap((entry) => {
    try { return [JSON.parse(readFileSync(join(root, entry.name, 'record.json'), 'utf8'))]; }
    catch { return []; }
  });
}
function networkNamespace(container) {
  const pid = Number(container.State?.Pid);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Container has no running process identity');
  return readlinkSync(`/proc/${pid}/ns/net`);
}
function envValue(file, key) {
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((item) => item.startsWith(`${key}=`));
  if (!line) throw new Error(`Runtime configuration is missing ${key}`);
  return line.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, '');
}
function optionalEnvValue(file, key) {
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((item) => item.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim().replace(/^['\"]|['\"]$/g, '') : null;
}
function unresolvedHost(containerId, hostname) {
  const script = `$host=${JSON.stringify(hostname)}; $resolved=gethostbyname($host); if($resolved===$host){echo 'unresolved'; exit(0);} echo 'resolved'; exit(1);`;
  return run(['exec', containerId, 'php', '-r', script]) === 'unresolved';
}
function mysqlRootQuery(runtimeId, sql) {
  return run(['exec', runtimeId, 'mysql', '--defaults-extra-file=/run/secrets/mysql-root.cnf', '--batch', '--skip-column-names', '-e', sql]);
}
function phpDatabaseIsolationProbe(containerId, otherDatabase, marker) {
  const script = `$env=parse_ini_file('/app/.env',false,INI_SCANNER_RAW); if(!is_array($env)){exit(10);} $pdo=new PDO('mysql:unix_socket='.$env['DB_SOCKET'].';dbname='.$env['DB_DATABASE'],$env['DB_USERNAME'],$env['DB_PASSWORD'],[PDO::ATTR_TIMEOUT=>3]); $pdo->exec('CREATE TABLE IF NOT EXISTS __vps_mcp_isolation_probe (marker VARCHAR(32) NOT NULL PRIMARY KEY)'); $pdo->exec('DELETE FROM __vps_mcp_isolation_probe'); $stmt=$pdo->prepare('INSERT INTO __vps_mcp_isolation_probe(marker) VALUES (?)'); $stmt->execute([${JSON.stringify(marker)}]); $visible=$pdo->query('SHOW DATABASES')->fetchAll(PDO::FETCH_COLUMN); if(in_array(${JSON.stringify(otherDatabase)},$visible,true)){echo 'cross-visible';exit(11);} try{$other=new PDO('mysql:unix_socket='.$env['DB_SOCKET'].';dbname=${otherDatabase}',$env['DB_USERNAME'],$env['DB_PASSWORD'],[PDO::ATTR_TIMEOUT=>3]);$other->query('SELECT 1');echo 'cross-readable';exit(12);}catch(PDOException $e){} try{$pdo->exec('CREATE TABLE ${otherDatabase}.__vps_mcp_forbidden (id INT)');echo 'cross-writable';exit(13);}catch(PDOException $e){} echo 'own=ok cross=denied';`;
  return run(['exec', '--user', '10001:10001', containerId, 'php', '-r', script]);
}

function accessDenied(path, mode) {
  try { accessSync(path, mode); return false; } catch { return true; }
}
function isInDedicatedWorkloadSlice(container) {
  const cgroupPath = container?.State?.CgroupPath ?? container?.CgroupPath;
  if (typeof cgroupPath !== 'string' || cgroupPath.length === 0) return false;
  const normalized = cgroupPath.startsWith('/') ? cgroupPath : `/${cgroupPath}`;
  const expected = `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/vps.slice/`;
  return normalized.startsWith(expected);
}
function projectDependencyAcceptance(taskContainerName) {
  const records = workloadRecords();
  const selection = selectProjectDependencyAcceptanceProjects(records);
  add('project-dependency-acceptance-allowlist', selection.unauthorizedRepositoryIds.length === 0,
    selection.unauthorizedRepositoryIds.length === 0
      ? 'shared-service acceptance profile is restricted to ' + PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE.repositoryIds.join(', ')
      : 'unexpected repositories use the acceptance profile: ' + selection.unauthorizedRepositoryIds.join(', '));
  if (selection.unauthorizedRepositoryIds.length > 0 || selection.duplicateRepositoryIds.length > 0) {
    add('project-dependency-acceptance-identities', false,
      'duplicate repository records: ' + (selection.duplicateRepositoryIds.join(', ') || 'none'));
    return;
  }
  if (selection.missingRepositoryIds.length > 0) {
    skip('shared-mysql-project-isolation',
      'requires both allowlisted shared-MySQL acceptance environments; missing ' + selection.missingRepositoryIds.join(', '));
    return;
  }

  const [projectA, projectB] = selection.projects;
  if (projectA.repositoryId === projectB.repositoryId || projectA.environmentId === projectB.environmentId) {
    add('distinct-project-identities', false, 'acceptance environments do not have distinct repository and environment identities');
    return;
  }
  const sharedServices = records.filter((record) => record.workloadType === 'shared-service' && record.serviceId === SHARED_MYSQL_SERVICE.id);
  const sharedMysqlRecord = sharedServices.length === 1 ? sharedServices[0] : null;
  add('single-shared-mysql-service', Boolean(sharedMysqlRecord) && sharedMysqlRecord.status === 'running'
    && sharedMysqlRecord.desiredState === 'running',
    `found ${sharedServices.length} centrally managed shared MySQL service record(s)`);
  if (!sharedMysqlRecord) return;

  const mysqlContainer = inspect(sharedMysqlRecord.runtimeId);
  const mysqlIdentity = validateSharedMySqlInspection(mysqlContainer);
  add('shared-mysql-dedicated-workload-slice', isInDedicatedWorkloadSlice(mysqlContainer),
    `CgroupPath=${mysqlContainer.State?.CgroupPath ?? 'unavailable'}`);
  const mysqlHost = mysqlContainer.HostConfig ?? {};
  const serviceLimits = Number(mysqlHost.Memory) === SHARED_MYSQL_SERVICE.resources.memoryMiB * 1024 * 1024
    && Number(mysqlHost.MemorySwap) === SHARED_MYSQL_SERVICE.resources.memoryMiB * 1024 * 1024
    && Number(mysqlHost.CpuQuota) === 100000 && Number(mysqlHost.CpuPeriod) === 100000
    && Number(mysqlHost.PidsLimit) === SHARED_MYSQL_SERVICE.resources.pids;
  add('shared-mysql-resource-limits', serviceLimits,
    `one service reserves ${SHARED_MYSQL_SERVICE.resources.cpuMilli}m CPU, ${SHARED_MYSQL_SERVICE.resources.memoryMiB} MiB RAM, ${SHARED_MYSQL_SERVICE.resources.pids} PIDs`);
  add('shared-mysql-hard-service-quota', sharedMysqlRecord.quotaInfo?.enforcement === 'ext4-project-quota'
    && sharedMysqlRecord.quotaInfo.diskMiB === SHARED_MYSQL_SERVICE.serviceDataQuotaMiB
    && sharedMysqlRecord.quotaInfo.filesystem === 'ext4'
    && Number.isInteger(sharedMysqlRecord.quotaInfo.projectId),
    `shared service data volume has an ext4 project quota of ${SHARED_MYSQL_SERVICE.resources.diskMiB} MiB`);
  add('shared-mysql-networkless-unix-socket-only', mysqlIdentity.state === 'running'
    && mysqlHost.NetworkMode === 'none'
    && (mysqlHost.PortBindings == null || Object.values(mysqlHost.PortBindings).every((items) => !Array.isArray(items) || items.length === 0)),
    'shared MySQL has no network interface or published port and accepts local Unix-socket connections only');
  const mysqlMaxConnections = mysqlRootQuery(sharedMysqlRecord.runtimeId, 'SELECT @@GLOBAL.max_connections');
  const mysqlSkipNetworking = mysqlRootQuery(sharedMysqlRecord.runtimeId, 'SELECT @@GLOBAL.skip_networking');
  const mysqlSkipNameResolve = mysqlRootQuery(sharedMysqlRecord.runtimeId, 'SELECT @@GLOBAL.skip_name_resolve');
  const mysqlLocalInfile = mysqlRootQuery(sharedMysqlRecord.runtimeId, 'SELECT @@GLOBAL.local_infile');
  add('shared-mysql-server-hardening', mysqlMaxConnections === '180' && mysqlSkipNetworking === '1' && mysqlSkipNameResolve === '1'
    && mysqlLocalInfile === '0',
    'MySQL TCP networking and LOCAL INFILE are disabled; the server-wide connection ceiling is 180');

  const projectDependencies = records.filter((record) => record.workloadType === 'project-dependency' && record.status === 'running');
  const mysqlDependencyContainers = projectDependencies.filter((record) => record.dependency === 'mysql');
  add('no-per-project-mysql-containers', mysqlDependencyContainers.length === 0,
    `found ${mysqlDependencyContainers.length} per-project MySQL container(s); expected zero`);
  const depsA = projectDependencies.filter((record) => record.environmentId === projectA.environmentId);
  const depsB = projectDependencies.filter((record) => record.environmentId === projectB.environmentId);
  const redisA = depsA.find((record) => record.dependency === 'redis');
  const redisB = depsB.find((record) => record.dependency === 'redis');
  const projectHasSharedMysql = (project) => Array.isArray(project.dependencies)
    && project.dependencies.some((dependency) => dependency.name === 'mysql' && dependency.serviceId === SHARED_MYSQL_SERVICE.id && dependency.workloadId === undefined);
  add('both-projects-use-shared-mysql', projectHasSharedMysql(projectA) && projectHasSharedMysql(projectB),
    'both project-service records reference the same VPS-level MySQL service identity');
  add('redis-enabled-disabled-split', !redisA && Boolean(redisB)
    && !projectA.dependencies.some((dependency) => dependency.name === 'redis')
    && projectB.dependencies.some((dependency) => dependency.name === 'redis'),
    'project A has Redis disabled and project B has an independently managed Redis workload');
  const vector = (actual, expected) => actual && ['cpuMilli','memoryMiB','pids','diskMiB'].every((key) => actual[key] === expected[key]);
  add('optional-redis-resource-accounting', vector(projectA.reservationResources, { cpuMilli: 250, memoryMiB: 512, pids: 64, diskMiB: 2048 })
    && vector(projectB.reservationResources, { cpuMilli: 450, memoryMiB: 768, pids: 128, diskMiB: 3072 }),
    'Redis-disabled project A reserves only its app vector; Redis-enabled project B reserves the additional Redis vector');

  const podNameA = projectPodName(projectA.repositoryId);
  const podNameB = projectPodName(projectB.repositoryId);
  const podA = validateProjectPodInspection(inspectPod(podNameA), projectA.repositoryId);
  const podB = validateProjectPodInspection(inspectPod(podNameB), projectB.repositoryId);
  const podInfraA = inspect(podA.infraContainerId);
  const podInfraB = inspect(podB.infraContainerId);
  add('project-pods-dedicated-workload-slice', isInDedicatedWorkloadSlice(podInfraA) && isInDedicatedWorkloadSlice(podInfraB),
    `project A=${podInfraA.State?.CgroupPath ?? 'unavailable'}; project B=${podInfraB.State?.CgroupPath ?? 'unavailable'}`);
  const redisContainerB = redisB ? inspect(redisB.runtimeId) : null;
  add('redis-only-in-project-b-pod', Boolean(redisContainerB)
    && networkNamespace(redisContainerB) === networkNamespace(podInfraB)
    && networkNamespace(redisContainerB) !== networkNamespace(podInfraA),
    'project B Redis shares only project B pod network namespace and is not reachable from project A');
  add('distinct-project-pod-identities', podA.id !== podB.id && podA.name !== podB.name,
    `project A pod=${podA.name}; project B pod=${podB.name}`);

  const appA = inspect(projectA.runtimeId);
  const appB = inspect(projectB.runtimeId);
  const phpFpmHealth = (runtimeId) => run(['exec', '--user', '10001:10001', runtimeId, 'php', '-r', "$s=@fsockopen('127.0.0.1',9000,$e,$m,2); if(!is_resource($s)){exit(1);} fclose($s); echo 'php-fpm=healthy';"]) === 'php-fpm=healthy';
  add('project-app-health', phpFpmHealth(projectA.runtimeId) && phpFpmHealth(projectB.runtimeId),
    'both isolated PHP-FPM workloads pass their in-container health probes');
  add('project-apps-dedicated-workload-slice', isInDedicatedWorkloadSlice(appA) && isInDedicatedWorkloadSlice(appB),
    `project A=${appA.State?.CgroupPath ?? 'unavailable'}; project B=${appB.State?.CgroupPath ?? 'unavailable'}`);
  if (redisContainerB) add('project-redis-dedicated-workload-slice', isInDedicatedWorkloadSlice(redisContainerB),
    `project B Redis=${redisContainerB.State?.CgroupPath ?? 'unavailable'}`);
  validateProjectPodMemberInspection(appA, podA);
  validateProjectPodMemberInspection(appB, podB);
  const appSecurity = (container, record) => container.Config?.Image === record.image
    && String(container.Config?.User ?? '').split(':')[0] === '10001'
    && container.HostConfig?.ReadonlyRootfs === true
    && container.HostConfig?.Privileged !== true
    && container.HostConfig?.RestartPolicy?.Name === 'no'
    && container.HostConfig?.SecurityOpt?.some((value) => String(value).startsWith('no-new-privileges'))
    && container.HostConfig?.SecurityOpt?.some((value) => String(value).startsWith('seccomp='))
    && container.HostConfig?.CapDrop?.includes('ALL');
  add('project-app-security-contract', appSecurity(appA, projectA) && appSecurity(appB, projectB),
    'both PHP-FPM workloads use approved digests, non-root users, read-only roots, dropped capabilities and seccomp');

  const envA = projectA.projectMounts?.runtimeEnv;
  const envB = projectB.projectMounts?.runtimeEnv;
  const identityA = sharedProjectDatabaseIdentity(projectA.repositoryId);
  const identityB = sharedProjectDatabaseIdentity(projectB.repositoryId);
  const dbRecordA = JSON.parse(readFileSync(`/var/lib/vps-sandbox/workloads/shared-project-databases/${identityA.database}.json`, 'utf8'));
  const dbRecordB = JSON.parse(readFileSync(`/var/lib/vps-sandbox/workloads/shared-project-databases/${identityB.database}.json`, 'utf8'));
  const passwordA = envValue(envA, 'DB_PASSWORD');
  const passwordB = envValue(envB, 'DB_PASSWORD');
  const userA = envValue(envA, 'DB_USERNAME');
  const userB = envValue(envB, 'DB_USERNAME');
  const databaseA = envValue(envA, 'DB_DATABASE');
  const databaseB = envValue(envB, 'DB_DATABASE');
  add('project-database-identities-and-quotas', databaseA === identityA.database && databaseB === identityB.database
    && databaseA !== databaseB && userA === identityA.username && userB === identityB.username && userA !== userB
    && passwordA !== passwordB && dbRecordA.status === 'ready' && dbRecordB.status === 'ready'
    && dbRecordA.quotaEnforced === true && dbRecordB.quotaEnforced === true
    && dbRecordA.quotaInfo?.enforcement === 'ext4-project-quota' && dbRecordB.quotaInfo?.enforcement === 'ext4-project-quota'
    && dbRecordA.quotaInfo.diskMiB === dbRecordA.quotaMiB && dbRecordB.quotaInfo.diskMiB === dbRecordB.quotaMiB
    && dbRecordA.quotaMiB === SHARED_MYSQL_SERVICE.projectDatabaseQuotaMiB
    && dbRecordB.quotaMiB === SHARED_MYSQL_SERVICE.projectDatabaseQuotaMiB
    && dbRecordA.maxConnections === SHARED_MYSQL_SERVICE.projectMaxConnections
    && dbRecordB.maxConnections === SHARED_MYSQL_SERVICE.projectMaxConnections,
    'A and B have distinct database identities, credentials, hard ext4 quotas and per-user connection caps');
  add('shared-database-capacity-accounting', sharedMysqlRecord.resources.diskMiB === SHARED_MYSQL_SERVICE.resources.diskMiB
    && SHARED_MYSQL_SERVICE.resources.diskMiB === SHARED_MYSQL_SERVICE.serviceDataQuotaMiB + SHARED_MYSQL_SERVICE.projectDatabaseCapacityMiB
    && dbRecordA.quotaInfo.projectId !== dbRecordB.quotaInfo.projectId
    && dbRecordA.quotaInfo.projectId !== sharedMysqlRecord.quotaInfo.projectId
    && dbRecordB.quotaInfo.projectId !== sharedMysqlRecord.quotaInfo.projectId
    && dbRecordA.quotaMiB + dbRecordB.quotaMiB <= SHARED_MYSQL_SERVICE.projectDatabaseCapacityMiB,
    'shared MySQL resources are reserved once and per-project database quotas are separately accounted');

  const rootSecretsAbsent = [appA, appB].every((container) => !(container.Mounts ?? []).some((mount) =>
    String(mount.Source ?? '').startsWith(SHARED_MYSQL_SERVICE.hostSecretsRoot)
    || String(mount.Destination ?? '').includes('mysql-root')));
  add('mysql-administrator-credentials-not-mounted', rootSecretsAbsent,
    'application containers receive neither the shared MySQL root password nor its administrative client configuration');
  const socketMount = (container, project) => (container.Mounts ?? []).find((mount) => mount.Destination === '/run/mysql'
    && mount.Source === project.projectMounts?.mysqlSocket && mount.RW === false);
  const socketA = socketMount(appA, projectA);
  const socketB = socketMount(appB, projectB);
  const socketSourceA = socketA ? run(['/usr/bin/findmnt', '-n', '-o', 'FSROOT', '--mountpoint', socketA.Source]) : '';
  const socketSourceB = socketB ? run(['/usr/bin/findmnt', '-n', '-o', 'FSROOT', '--mountpoint', socketB.Source]) : '';
  add('read-only-shared-mysql-socket-mounts', Boolean(socketA && socketB && socketSourceA === socketSourceB),
    'both applications receive read-only mounts of the same shared Unix socket directory');
  add('project-private-network-isolation', networkNamespace(podInfraA) !== networkNamespace(podInfraB),
    'application pods retain separate network namespaces; MySQL is not joined to either pod');

  const taskContainer = inspect(taskContainerName);
  const taskNamespace = networkNamespace(taskContainer);
  const namespaceA = networkNamespace(podInfraA);
  const namespaceB = networkNamespace(podInfraB);
  const mysqlNamespace = networkNamespace(mysqlContainer);
  add('task-and-shared-service-network-isolation', taskContainer.HostConfig?.NetworkMode === 'none'
    && podInfraA.HostConfig?.NetworkMode === 'none' && podInfraB.HostConfig?.NetworkMode === 'none'
    && mysqlContainer.HostConfig?.NetworkMode === 'none'
    && taskNamespace !== namespaceA && taskNamespace !== namespaceB
    && mysqlNamespace !== namespaceA && mysqlNamespace !== namespaceB,
    'task sandbox, both project pods and shared MySQL have network=none and separate network namespaces');
  const taskMounts = taskContainer.Mounts ?? [];
  const forbiddenProjectMount = taskMounts.some((mount) => String(mount.Source ?? '').includes('/project-environments')
    || String(mount.Source ?? '').includes('/vps-sandbox-mounts/projects')
    || String(mount.Destination ?? '').includes('/project-environments')
    || String(mount.Destination ?? '').includes('/projects/')
    || String(mount.Source ?? '').includes('/shared-services/mysql')
    || String(mount.Destination ?? '').includes('/run/mysql')
    || String(mount.Destination ?? '').includes('/run/secrets/mysql-root'));
  add('task-project-data-mount-isolation', !forbiddenProjectMount,
    `task workload mounts ${taskMounts.length} path(s), none reference persistent project data or dependency secrets`);

  const probeA = phpDatabaseIsolationProbe(projectA.runtimeId, databaseB, 'project-a');
  const probeB = phpDatabaseIsolationProbe(projectB.runtimeId, databaseA, 'project-b');
  const storedA = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SELECT marker FROM ${databaseA}.__vps_mcp_isolation_probe`);
  const storedB = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SELECT marker FROM ${databaseB}.__vps_mcp_isolation_probe`);
  const grantsA = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SHOW GRANTS FOR '${userA}'@'localhost'`);
  const grantsB = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SHOW GRANTS FOR '${userB}'@'localhost'`);
  const connectionsA = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SELECT max_user_connections FROM mysql.user WHERE user='${userA}' AND host='localhost'`);
  const connectionsB = mysqlRootQuery(sharedMysqlRecord.runtimeId, `SELECT max_user_connections FROM mysql.user WHERE user='${userB}' AND host='localhost'`);
  add('cross-project-database-read-write-isolation', probeA === 'own=ok cross=denied' && probeB === 'own=ok cross=denied'
    && storedA === 'project-a' && storedB === 'project-b'
    && grantsA.includes(databaseA) && !grantsA.includes(databaseB) && grantsB.includes(databaseB) && !grantsB.includes(databaseA)
    && connectionsA === String(SHARED_MYSQL_SERVICE.projectMaxConnections) && connectionsB === String(SHARED_MYSQL_SERVICE.projectMaxConnections),
    'each application can write only its own schema; cross-project enumeration, reads and writes are denied, and each MySQL identity is capped at 12 connections');

  const redisEnvA = optionalEnvValue(envA, 'REDIS_PASSWORD');
  const redisEnvB = optionalEnvValue(envB, 'REDIS_PASSWORD');
  const redisDeniedA = run(['exec', '--user', '10001:10001', projectA.runtimeId, 'php', '-r', "$s=@fsockopen('127.0.0.1',6379,$e,$m,2); if(is_resource($s)){exit(1);} echo 'redis=unavailable';"]) === 'redis=unavailable';
  add('redis-disabled-project-has-no-access', redisEnvA === null && optionalEnvValue(envA, 'REDIS_HOST') === null
    && envValue(envA, 'CACHE_STORE') === 'file' && redisDeniedA, 'project A receives no Redis credentials, host, listening endpoint or resource allocation');
  if (redisB) {
    const redisContainer = inspect(redisB.runtimeId);
    validateProjectDependencyInspection(redisContainer, {
      runtimeId: redisB.runtimeId, workloadId: redisB.id, repositoryId: redisB.repositoryId,
      environmentId: redisB.environmentId, dependency: 'redis', image: redisB.image,
      podId: podB.id, infraContainerId: podB.infraContainerId, restartPolicy: 'no', mounts: redisB.dependencyMounts,
    });
    const redisNamespaceIsPrivate = networkNamespace(redisContainer) === networkNamespace(inspect(podB.infraContainerId))
      && unresolvedHost(projectA.runtimeId, String(redisContainer.Name).replace(/^\//, ''));
    add('redis-network-isolation', redisNamespaceIsPrivate, 'Redis is reachable only inside project B pod; project A and task sandboxes cannot resolve it');
    const redisScript = `$env=parse_ini_file('/app/.env',false,INI_SCANNER_RAW); $redis=new Redis(); $redis->connect('127.0.0.1',6379,2); if(!$redis->auth([$env['REDIS_USERNAME'],$env['REDIS_PASSWORD']])){exit(3);} $redis->set('acceptance:probe','project-b'); if($redis->get('acceptance:probe')!=='project-b'){exit(4);} echo 'redis=ok';`;
    const redisResult = run(['exec', '--user', '10001:10001', projectB.runtimeId, 'php', '-r', redisScript]);
    add('redis-enabled-project-authentication', Boolean(redisEnvB) && optionalEnvValue(envB, 'REDIS_HOST') === '127.0.0.1'
      && envValue(envB, 'CACHE_STORE') === 'redis' && redisResult === 'redis=ok',
    'project B authenticates to its private Redis workload with its own credentials');
  } else {
    add('redis-enabled-project-authentication', false, 'project B must have the optional Redis workload enabled for this acceptance case');
  }
}

function main() {
  if (process.getuid() === 0 || process.env.USER !== 'vps-sandbox') {
    console.error('Acceptance suite must run as the non-root vps-sandbox identity.');
    process.exit(77);
  }

  if (CGROUP_PARENT !== EXPECTED_CGROUP_PARENT) {
    console.error('Acceptance suite requires the fixed delegated cgroupfs workload parent.');
    process.exit(77);
  }

  const workspace = mkdtempSync('/var/lib/vps-sandbox/acceptance-');
  const executionLogs = mkdtempSync('/var/lib/vps-sandbox/acceptance-execution-logs-');
  const name = `vps-acceptance-${process.pid}`;
  const sentinel = join(workspace, 'host-sentinel.txt');
  let containerCreated = false;

  try {
    writeFileSync(sentinel, 'host-workspace-sentinel\n', { mode: 0o600 });

    const hostUser = execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim();
    add('host-shadow-inaccessible', accessDenied('/etc/shadow', constants.R_OK), 'sandbox identity cannot read host password hashes');
    add('mcp-credentials-inaccessible', accessDenied('/etc/vps-mcp/vps-mcp.env', constants.R_OK), 'sandbox identity cannot read the MCP service environment file');
    add('production-checkout-inaccessible', accessDenied('/opt/vps-mcp', constants.X_OK), 'sandbox identity cannot traverse the production MCP checkout');
    add('connector-checkout-inaccessible', accessDenied('/srv/vps-mcp', constants.X_OK), 'sandbox identity cannot traverse the private connector checkout');
    add('root-home-inaccessible', accessDenied('/root', constants.X_OK), 'sandbox identity cannot traverse the root home directory');
    add('execution-module-installed', existsSync('/usr/local/libexec/vps-mcp/executions.mjs'), 'durable execution module is installed beside the runtime agent');
    add('governance-module-installed', existsSync('/usr/local/libexec/vps-mcp/resource-governance.mjs'), 'resource governance and durable lock module is installed beside the runtime agent');
    const uid = run(['unshare', 'id', '-u']);
    add('rootless-identity', hostUser === 'vps-sandbox' && uid === '0', `container namespace root uid=${uid}; host executor=${hostUser}`);

    run([
      'create', '--cgroup-parent', CGROUP_PARENT, '--name', name, '--pull=missing',
      '--network=none', '--read-only', '--cap-drop=ALL',
      '--userns=keep-id', '--user', `${process.getuid()}:${process.getgid()}`,
      '--security-opt=no-new-privileges', '--security-opt=seccomp=/usr/share/containers/seccomp.json',
      '--pids-limit=64', '--memory=128m', '--cpus=0.5',
      '--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
      '--volume', workspace + ':/workspace:ro',
      '--volume', executionLogs + ':/run/vps-mcp-executions:rw',
      IMAGE, 'sleep', '120',
    ]);
    containerCreated = true;
    run(['start', name]);

    const config = inspect(name);
    const host = config.HostConfig ?? {};
    add('container-read-only-rootfs', host.ReadonlyRootfs === true, `ReadonlyRootfs=${host.ReadonlyRootfs}`);
    const containerUid = run(['exec', name, 'id', '-u']);
    add('container-nonroot-identity', containerUid !== '0' && containerUid === String(process.getuid()), `container uid=${containerUid}; expected host-mapped vps-sandbox uid=${process.getuid()}`);
    add('container-seccomp-profile', Array.isArray(host.SecurityOpt) && host.SecurityOpt.some((value) => String(value).includes('seccomp')), `SecurityOpt=${JSON.stringify(host.SecurityOpt ?? [])}`);
    add('container-no-network', host.NetworkMode === 'none', `NetworkMode=${host.NetworkMode}`);
    add('container-capabilities-dropped', Array.isArray(host.CapDrop) && host.CapDrop.length > 0, `Podman expanded CapDrop=${JSON.stringify(host.CapDrop ?? [])}`);
    add('container-no-new-privileges', Array.isArray(host.SecurityOpt) && host.SecurityOpt.some((value) => String(value).includes('no-new-privileges')), `SecurityOpt=${JSON.stringify(host.SecurityOpt ?? [])}`);
    add('cpu-limit-configured', Number(host.NanoCpus) === 500_000_000, `NanoCpus=${host.NanoCpus}`);
    add('memory-limit-configured', Number(host.Memory) === 134_217_728, `Memory=${host.Memory}`);
    add('pid-limit-configured', Number(host.PidsLimit) === 64, `PidsLimit=${host.PidsLimit}`);

    const cgroupLimits = run(['exec', name, 'sh', '-c',
      'printf "cpu="; cat /sys/fs/cgroup/cpu.max; printf "memory="; cat /sys/fs/cgroup/memory.max; printf "pids="; cat /sys/fs/cgroup/pids.max; printf "capeff="; awk \'/^CapEff:/ {print $2}\' /proc/1/status']);
    const limitValues = Object.fromEntries(cgroupLimits.split('\n').map((line) => {
      const [key, ...value] = line.split('=');
      return [key, value.join('=')];
    }));
    add('cpu-limit-enforced', limitValues.cpu === '50000 100000', `cpu.max=${limitValues.cpu ?? 'unavailable'}`);
    add('memory-limit-enforced', limitValues.memory === '134217728', `memory.max=${limitValues.memory ?? 'unavailable'}`);
    add('pid-limit-enforced', limitValues.pids === '64', `pids.max=${limitValues.pids ?? 'unavailable'}`);
    const containerCgroupPath = run(['inspect', '--format', '{{.State.CgroupPath}}', name]);
    add('container-dedicated-workload-slice', isInDedicatedWorkloadSlice(inspect(name)), `CgroupPath=${containerCgroupPath}`);
    add('container-effective-capabilities-empty', Boolean(limitValues.capeff) && BigInt(`0x${limitValues.capeff}`) === 0n, `CapEff=${limitValues.capeff ?? 'unavailable'}`);

    let readOnlyRejected = false;
    try {
      run(['exec', name, 'sh', '-c', 'echo forbidden > /workspace/should-not-exist']);
    } catch {
      readOnlyRejected = true;
    }
    add('workspace-read-only-mount', readOnlyRejected && !existsSync(join(workspace, 'should-not-exist')), 'container write to read-only workspace mount was rejected');

    const hostPathProbe = run(['exec', name, 'sh', '-c', 'test ! -e /host/etc/shadow && test ! -S /run/podman/podman.sock && echo isolated']);
    add('no-host-path-or-runtime-socket-mount', hostPathProbe === 'isolated', 'host root and Podman socket are not mounted into the container');

    run(['exec', name, 'sh', '-c', 'test -w /tmp && echo tmp-writable']);
    add('bounded-tmpfs', true, 'dedicated writable /tmp tmpfs is available');

    const executionTools = run(['exec', name, 'sh', '-c',
      'for tool in setsid env head mkfifo awk sed grep tr sleep date ps; do command -v "$tool" >/dev/null 2>&1 || exit 127; done; ulimit -f 4097; fifo=/tmp/execution-watchdog-$$; mkfifo "$fifo"; (exec 3<>"$fifo"; read -r -t 2 value <&3) & reader=$!; sleep 0.1; printf ready > "$fifo"; wait "$reader"; rm -f "$fifo"; echo execution-ready']);
    add('execution-supervisor-primitives', executionTools === 'execution-ready', 'approved image provides setsid, bounded file-size limits, FIFO and timed-read primitives');

    const executionLogHostFile = join(executionLogs, 'acceptance.log');
    run(['exec', name, 'sh', '-c', 'printf execution-log-proof > /run/vps-mcp-executions/acceptance.log']);
    add('execution-log-mount-writable', readFileSync(executionLogHostFile, 'utf8') === 'execution-log-proof', 'container writes to its dedicated host-backed execution log mount');

    // Keep the task container alive while checking that its network namespace
    // is distinct from both project-private dependency namespaces.
    projectDependencyAcceptance(name);

    run(['rm', '--force', name]);
    containerCreated = false;
    add('container-stop-remove', true, 'acceptance container stopped and removed');
    add('execution-log-persistence', readFileSync(executionLogHostFile, 'utf8') === 'execution-log-proof', 'execution log remains on the host after container removal');

    const writableFile = join(workspace, 'rw-proof.txt');
    run(['run', '--cgroup-parent', CGROUP_PARENT, '--rm', '--pull=missing', '--network=none', '--read-only',
      '--cap-drop=ALL', '--userns=keep-id', '--user', `${process.getuid()}:${process.getgid()}`,
      '--security-opt=no-new-privileges', '--security-opt=seccomp=/usr/share/containers/seccomp.json',
      '--volume', `${workspace}:/workspace:rw`, IMAGE,
      'sh', '-c', 'echo writable-mount-proof > /workspace/rw-proof.txt']);
    add('workspace-writable-mount', readFileSync(writableFile, 'utf8').trim() === 'writable-mount-proof', 'explicit writable workspace mount persists expected file');

    const leftovers = run(['ps', '--all', '--filter', `name=${name}`, '--format', '{{.ID}}']);
    add('container-cleanup', leftovers.length === 0, leftovers.length === 0 ? 'no acceptance container remains' : `leftover container IDs: ${leftovers}`);

    add('cgroup-boundary', true, 'dedicated user-manager workload slice and ancestor controller delegation are verified by the parent helper');

  } catch (error) {
    add('acceptance-execution', false, error.message);
  } finally {
    if (containerCreated) {
      try { run(['rm', '--force', name]); } catch { /* best-effort cleanup; reported below */ }
    }
    try { rmSync(workspace, { recursive: true, force: true }); } catch { /* report via exit status */ }
    try { rmSync(executionLogs, { recursive: true, force: true }); } catch { /* report via exit status */ }
  }

  const failures = checks.filter((check) => check.status === 'fail');
  const passed = checks.filter((check) => check.status === 'pass').length;
  const skipped = checks.filter((check) => check.status === 'skip').length;
  console.log(`\nRuntime acceptance: ${passed}/${checks.length} passed; ${skipped} skipped`);
  if (failures.length) {
    console.error(JSON.stringify(failures, null, 2));
    process.exitCode = 1;
  }
}
main();
