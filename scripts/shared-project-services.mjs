import { createHash } from 'node:crypto';
import path from 'node:path';
import { projectWorkloadCgroupParent } from './project-pod.mjs';

export const SHARED_MYSQL_SERVICE = Object.freeze({
  id: 'shared-mysql-v1',
  workloadId: '2b5e5c1a-ec55-4e11-8d3f-6d3c5b4e6a01',
  image: 'dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1',
  socketPath: '/run/shared-mysql/mysqld.sock',
  hostSocketRoot: '/var/lib/vps-sandbox/shared-services/mysql/socket',
  hostDataRoot: '/var/lib/vps-sandbox/shared-services/mysql/data',
  hostSecretsRoot: '/var/lib/vps-sandbox/shared-services/mysql/secrets',
  runtimeSocketMount: '/var/lib/vps-sandbox-mounts/shared/mysql/socket',
  appSocketPath: '/run/mysql/mysqld.sock',
  resources: Object.freeze({ cpuMilli: 1000, memoryMiB: 2048, pids: 256, diskMiB: 38912 }),
  serviceDataQuotaMiB: 20480,
  projectDatabaseQuotaMiB: 1536,
  projectDatabaseCapacityMiB: 18432,
  projectMaxConnections: 12,
});

const REPOSITORY_ID = /^[a-z0-9][a-z0-9._-]{1,199}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMAGE = /^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/i;
const SAFE_SECRET = /^[A-Za-z0-9_-]{32,128}$/;

function assert(condition, message) { if (!condition) throw new Error(message); }
function quoteSqlIdentifier(value) {
  assert(typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(value), 'Unsafe MySQL identifier');
  return '`' + value.replaceAll('`', '``') + '`';
}
function quoteSqlString(value) {
  assert(typeof value === 'string' && SAFE_SECRET.test(value), 'Invalid generated MySQL credential');
  return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "''") + "'";
}

export function sharedProjectDatabaseIdentity(repositoryId) {
  assert(typeof repositoryId === 'string' && REPOSITORY_ID.test(repositoryId), 'Invalid repository ID');
  const suffix = createHash('sha256').update(repositoryId).digest('hex').slice(0, 24);
  return { database: 'project_' + suffix, username: 'project_' + suffix, host: 'localhost' };
}

export function sharedProjectDatabaseProvisionSql(repositoryId, password, maxConnections = SHARED_MYSQL_SERVICE.projectMaxConnections) {
  assert(Number.isSafeInteger(maxConnections) && maxConnections >= 1 && maxConnections <= 100, 'Invalid project MySQL connection limit');
  const identity = sharedProjectDatabaseIdentity(repositoryId);
  const database = quoteSqlIdentifier(identity.database);
  const username = quoteSqlString(identity.username);
  const secret = quoteSqlString(password);
  return [
    `CREATE DATABASE IF NOT EXISTS ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
    `CREATE USER IF NOT EXISTS ${username}@'localhost' IDENTIFIED BY ${secret};`,
    `ALTER USER ${username}@'localhost' IDENTIFIED BY ${secret} WITH MAX_USER_CONNECTIONS ${maxConnections};`,
    `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${username}@'localhost';`,
    `GRANT ALL PRIVILEGES ON ${database}.* TO ${username}@'localhost';`,
    'FLUSH PRIVILEGES;',
    '',
  ].join('\n');
}

export function sharedProjectDatabaseRevokeSql(repositoryId) {
  const identity = sharedProjectDatabaseIdentity(repositoryId);
  const username = quoteSqlString(identity.username);
  return [`DROP USER IF EXISTS ${username}@'localhost';`, 'FLUSH PRIVILEGES;', ''].join('\n');
}

export function sharedProjectDatabaseRetireSql(repositoryId) {
  const identity = sharedProjectDatabaseIdentity(repositoryId);
  const database = quoteSqlIdentifier(identity.database);
  const username = quoteSqlString(identity.username);
  return [`DROP USER IF EXISTS ${username}@'localhost';`, `DROP DATABASE IF EXISTS ${database};`, 'FLUSH PRIVILEGES;', ''].join('\n');
}

export function assertSharedProjectDatabaseDump(value, repositoryId) {
  const sql = Buffer.isBuffer(value) ? value.toString('utf8') : value;
  assert(typeof sql === 'string' && sql.length > 0 && Buffer.byteLength(sql) <= 256 * 1024 * 1024, 'Shared MySQL backup SQL is empty or exceeds the artifact limit');
  const database = sharedProjectDatabaseIdentity(repositoryId).database;
  const identifiers = [...sql.matchAll(/(?:CREATE\s+DATABASE(?:[\s\S]{0,160}?)|DROP\s+DATABASE\s+IF\s+EXISTS\s+|USE\s+)\`([a-z][a-z0-9_]*)\`/gi)].map((match) => match[1]);
  assert(identifiers.length >= 3 && identifiers.every((identifier) => identifier === database), 'Shared MySQL backup contains a database identity outside the owning project');
  assert(sql.includes('USE \`' + database + '\`'), 'Shared MySQL backup does not select the owning project database');
  return { repositoryId, database, statementsVerified: identifiers.length };
}

export function buildSharedMySqlCreateArgs(input) {
  assert(input && typeof input === 'object', 'Shared MySQL service input is required');
  const image = input.image ?? SHARED_MYSQL_SERVICE.image;
  assert(IMAGE.test(image) && image === SHARED_MYSQL_SERVICE.image, 'Shared MySQL image must match the administrator-approved immutable digest');
  const resources = input.resources ?? SHARED_MYSQL_SERVICE.resources;
  for (const key of ['cpuMilli', 'memoryMiB', 'pids', 'diskMiB']) {
    assert(Number.isSafeInteger(resources[key]) && resources[key] > 0, `Shared MySQL ${key} reservation is required`);
  }
  const paths = input.paths ?? {
    data: SHARED_MYSQL_SERVICE.hostDataRoot,
    socket: SHARED_MYSQL_SERVICE.hostSocketRoot,
    secrets: SHARED_MYSQL_SERVICE.hostSecretsRoot,
  };
  for (const key of ['data', 'socket', 'secrets']) {
    assert(typeof paths[key] === 'string' && path.isAbsolute(paths[key]) && !paths[key].includes(',') && !paths[key].split('/').includes('..'), 'Shared MySQL mount path is not canonical');
  }
  const id = input.workloadId ?? SHARED_MYSQL_SERVICE.workloadId;
  assert(UUID.test(id) && id === SHARED_MYSQL_SERVICE.workloadId, 'Shared MySQL workload identity is invalid');
  return [
    'create', '--pull=never', '--cgroup-parent=' + projectWorkloadCgroupParent(), '--name', 'vps-shared-mysql',
    '--label', 'io.cr8or.vps-mcp.managed=true',
    '--label', 'io.cr8or.vps-mcp.type=shared-service',
    '--label', 'io.cr8or.vps-mcp.repository=vps-shared-services',
    '--label', 'io.cr8or.vps-mcp.service=' + SHARED_MYSQL_SERVICE.id,
    '--label', 'io.cr8or.vps-mcp.workload=' + id,
    '--label', 'io.cr8or.vps-mcp.image-digest=' + image.slice(image.lastIndexOf('@') + 1),
    '--restart=no', '--network=none', '--http-proxy=false',
    '--read-only', '--cap-drop=ALL', '--userns=keep-id:uid=65532,gid=65532', '--user', '65532:65532',
    '--security-opt=no-new-privileges', '--security-opt=seccomp=/usr/share/containers/seccomp.json',
    '--pids-limit', String(resources.pids), '--memory', resources.memoryMiB + 'm', '--memory-swap=' + resources.memoryMiB + 'm',
    '--cpus', String(resources.cpuMilli / 1000), '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--tmpfs', '/run/mysqld:rw,nosuid,nodev,noexec,size=16m,mode=1777',
    '--mount', 'type=bind,src=' + paths.data + ',dst=/var/lib/mysql,rw,nosuid,nodev',
    '--mount', 'type=bind,src=' + paths.socket + ',dst=/run/shared-mysql,rw,nosuid,nodev',
    '--mount', 'type=bind,src=' + path.join(paths.secrets, 'mysql-root-password') + ',dst=/run/secrets/mysql-root-password,ro,nosuid,nodev',
    '--mount', 'type=bind,src=' + path.join(paths.secrets, 'mysql-root.cnf') + ',dst=/run/secrets/mysql-root.cnf,ro,nosuid,nodev',
    '--env', 'MYSQL_ROOT_PASSWORD_FILE=/run/secrets/mysql-root-password',
    '--env', 'MYSQL_OPTIONS=' + [
      '--skip-networking',
      '--socket=' + SHARED_MYSQL_SERVICE.socketPath,
      '--pid-file=/run/mysqld/mysqld.pid',
      '--innodb-file-per-table=ON',
      '--max-connections=180',
      '--innodb-buffer-pool-size=512M',
      '--skip-log-bin',
      '--skip-name-resolve',
      '--local-infile=0',
    ].join(' '),
    image, 'mysqld',
  ];
}

export function validateSharedMySqlInspection(value, expected = {}, options = {}) {
  const item = Array.isArray(value) ? value[0] : value;
  assert(item && typeof item === 'object' && !Array.isArray(item), 'Podman returned invalid shared MySQL inspection data');
  assert(item.Config?.Image === (expected.image ?? SHARED_MYSQL_SERVICE.image), 'Shared MySQL image does not match the approved immutable digest');
  assert(item.Config?.Labels?.['io.cr8or.vps-mcp.type'] === 'shared-service'
    && item.Config?.Labels?.['io.cr8or.vps-mcp.service'] === SHARED_MYSQL_SERVICE.id
    && item.Config?.Labels?.['io.cr8or.vps-mcp.workload'] === SHARED_MYSQL_SERVICE.workloadId,
  'Shared MySQL runtime labels do not match the durable service identity');
  assert(item.HostConfig?.NetworkMode === 'none', 'Shared MySQL must not have a network interface');
  const host = item.HostConfig;
  const capDrop = host?.CapDrop;
  const createCommand = item.Config?.CreateCommand;
  const createCommandDropsAll = Array.isArray(createCommand) && createCommand.some((argument, index) =>
    argument === '--cap-drop=ALL' || (argument === '--cap-drop' && createCommand[index + 1] === 'ALL'));
  const expandedCapabilityDropList = Array.isArray(capDrop) && capDrop.length > 0
    && capDrop.every((capability) => /^CAP_[A-Z0-9_]+$/.test(capability));
  const dropsAllCapabilities = Array.isArray(capDrop)
    && (capDrop.includes('ALL') || (createCommandDropsAll && expandedCapabilityDropList));
  assert(host?.ReadonlyRootfs === true && host?.Privileged !== true
    && host?.SecurityOpt?.some((option) => option === 'no-new-privileges' || option === 'no-new-privileges:true')
    && Array.isArray(host?.CapAdd) && host.CapAdd.length === 0 && dropsAllCapabilities,
  'Shared MySQL container security contract is invalid');
  assert(item.HostConfig?.RestartPolicy?.Name === 'no', 'Shared MySQL restart policy must be controlled by ordered service recovery');
  const serverCommand = item.Config?.Cmd ?? [];
  const mysqlOptionsEntry = (item.Config?.Env ?? []).find((entry) => entry.startsWith('MYSQL_OPTIONS='));
  const mysqlOptions = mysqlOptionsEntry ? mysqlOptionsEntry.slice('MYSQL_OPTIONS='.length).split(/\s+/).filter(Boolean) : [];
  const entrypointOptionsValid = serverCommand.length === 1 && serverCommand[0] === 'mysqld'
    && mysqlOptions.includes('--skip-networking')
    && mysqlOptions.includes('--socket=' + SHARED_MYSQL_SERVICE.socketPath)
    && mysqlOptions.includes('--skip-name-resolve')
    && mysqlOptions.includes('--local-infile=0')
    && mysqlOptions.includes('--max-connections=180');
  const safeLegacyCommand = serverCommand[0] === 'mysqld'
    && serverCommand.slice(1).every((argument) => typeof argument === 'string'
      && /^--[a-z0-9-]+(?:=[a-z0-9_./:-]+)?$/i.test(argument));
  assert(entrypointOptionsValid || (options.allowLegacyEntrypoint === true && safeLegacyCommand),
    'Shared MySQL server entrypoint options do not enforce the approved Unix-socket-only configuration');
  assert(!item.HostConfig?.PortBindings || Object.values(item.HostConfig.PortBindings).every((ports) => !Array.isArray(ports) || ports.length === 0),
    'Shared MySQL must not publish network ports');
  const binds = (item.Mounts ?? []).filter((mount) => mount.Type === 'bind');
  const required = [
    [expected.paths?.data ?? SHARED_MYSQL_SERVICE.hostDataRoot, '/var/lib/mysql', true],
    [expected.paths?.socket ?? SHARED_MYSQL_SERVICE.hostSocketRoot, '/run/shared-mysql', true],
    [path.join(expected.paths?.secrets ?? SHARED_MYSQL_SERVICE.hostSecretsRoot, 'mysql-root-password'), '/run/secrets/mysql-root-password', false],
    [path.join(expected.paths?.secrets ?? SHARED_MYSQL_SERVICE.hostSecretsRoot, 'mysql-root.cnf'), '/run/secrets/mysql-root.cnf', false],
  ];
  for (const [source, destination, readWrite] of required) {
    assert(binds.some((mount) => mount.Source === source && mount.Destination === destination && mount.RW === readWrite),
      'Shared MySQL bind mount does not match its approved source and access mode');
  }
  assert(binds.length === required.length, 'Shared MySQL contains an unexpected bind mount');
  return {
    serviceId: SHARED_MYSQL_SERVICE.id,
    workloadId: SHARED_MYSQL_SERVICE.workloadId,
    runtimeId: item.Id,
    state: item.State?.Status ?? 'unknown',
    entrypointOptionsValid,
  };
}

export function sharedMySqlEntrypointRecoveryAction(input) {
  assert(input && typeof input === 'object' && typeof input.entrypointOptionsValid === 'boolean',
    'Shared MySQL entrypoint recovery input is invalid');
  const activeProjectConsumers = input.activeProjectConsumers ?? 0;
  assert(Number.isSafeInteger(activeProjectConsumers) && activeProjectConsumers >= 0,
    'Shared MySQL active project consumer count is invalid');
  if (input.entrypointOptionsValid) return 'keep';
  return activeProjectConsumers === 0 ? 'replace' : 'operator-review';
}

export function sharedMySqlBootRecoveryAction(record, runtimeState) {
  assert(record?.workloadType === 'shared-service' && record.serviceId === SHARED_MYSQL_SERVICE.id, 'Invalid shared MySQL service record');
  if (record.status === 'removed') return 'skip';
  if (runtimeState === 'missing') return ['creating', 'error'].includes(record.status) && !record.runtimeId ? 'start' : 'operator-review';
  if (record.desiredState === 'stopped') return runtimeState === 'running' ? 'stop' : 'skip';
  if (record.desiredState !== 'running') return 'operator-review';
  return runtimeState === 'running' ? 'verify' : 'start';
}
