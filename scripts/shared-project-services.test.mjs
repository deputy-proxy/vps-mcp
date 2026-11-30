import { projectWorkloadCgroupParent } from './project-pod.mjs';
import { describe, expect, it } from 'vitest';
import {
  SHARED_MYSQL_SERVICE,
  buildSharedMySqlCreateArgs,
  assertSharedProjectDatabaseDump,
  sharedMySqlBootRecoveryAction,
  sharedMySqlEntrypointRecoveryAction,
  sharedProjectDatabaseIdentity,
  sharedProjectDatabaseProvisionSql,
  sharedProjectDatabaseRevokeSql,
  sharedProjectDatabaseRetireSql,
  validateSharedMySqlInspection,
} from './shared-project-services.mjs';

const repositoryId = 'deputy-proxy-vps-mcp-isolation-a-947747feeb';
const password = 'A'.repeat(43);

describe('shared project MySQL service contract', () => {
  it('derives stable, distinct database identities without exposing repository names', () => {
    const first = sharedProjectDatabaseIdentity(repositoryId);
    const second = sharedProjectDatabaseIdentity('deputy-proxy-vps-mcp-isolation-b-ac4fd60ea0');
    expect(first.database).toMatch(/^project_[a-f0-9]{24}$/);
    expect(first.username).toBe(first.database);
    expect(first).not.toEqual(second);
    expect(sharedProjectDatabaseIdentity(repositoryId)).toEqual(first);
  });

  it('creates a least-privilege project database grant and never grants global privileges', () => {
    const sql = sharedProjectDatabaseProvisionSql(repositoryId, password);
    const identity = sharedProjectDatabaseIdentity(repositoryId);
    expect(sql).toContain(`CREATE DATABASE IF NOT EXISTS \`${identity.database}\``);
    expect(sql).toContain(`GRANT ALL PRIVILEGES ON \`${identity.database}\`.* TO '${identity.username}'@'localhost'`);
    expect(sql).toContain('REVOKE ALL PRIVILEGES, GRANT OPTION');
    expect(sql).toContain('WITH MAX_USER_CONNECTIONS 12');
    expect(sql).not.toMatch(/GRANT ALL PRIVILEGES ON \*\.\*/);
    expect(() => sharedProjectDatabaseProvisionSql(repositoryId, "bad' OR 1=1 --")).toThrow('Invalid generated MySQL credential');
  });

  it('revokes only the selected project database identity and database', () => {
    const sql = sharedProjectDatabaseRevokeSql(repositoryId);
    const identity = sharedProjectDatabaseIdentity(repositoryId);
    expect(sql).toContain(`DROP USER IF EXISTS '${identity.username}'@'localhost'`);
    expect(sql).not.toContain('DROP DATABASE');
    const retired = sharedProjectDatabaseRetireSql(repositoryId);
    expect(retired).toContain(`DROP DATABASE IF EXISTS \`${identity.database}\``);
  });

  it('accepts only a project-scoped SQL dump and rejects another database identity', () => {
    const database = sharedProjectDatabaseIdentity(repositoryId).database;
    const dump = `DROP DATABASE IF EXISTS \`${database}\`;\nCREATE DATABASE IF NOT EXISTS \`${database}\`;\nUSE \`${database}\`;\n`;
    expect(assertSharedProjectDatabaseDump(dump, repositoryId).database).toBe(database);
    expect(() => assertSharedProjectDatabaseDump(dump.replaceAll(database, 'project_other'), repositoryId)).toThrow('outside the owning project');
    expect(() => assertSharedProjectDatabaseDump(dump + 'USE \`project_other\`;\n', repositoryId)).toThrow('outside the owning project');
  });

  it('builds a networkless, non-root, read-only shared MySQL container with a Unix socket', () => {
    const args = buildSharedMySqlCreateArgs({});
    expect(args).toContain('--network=none');
    expect(args).toContain('/run/mysqld:rw,nosuid,nodev,noexec,size=16m,mode=1777');
    expect(args).toContain('--cgroup-parent=' + projectWorkloadCgroupParent());
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop=ALL');
    const mysqlOptions = args[args.indexOf('MYSQL_OPTIONS=' + [
      '--skip-networking',
      '--socket=' + SHARED_MYSQL_SERVICE.socketPath,
      '--pid-file=/run/mysqld/mysqld.pid',
      '--innodb-file-per-table=ON',
      '--max-connections=180',
      '--innodb-buffer-pool-size=512M',
      '--skip-log-bin',
      '--skip-name-resolve',
      '--local-infile=0',
    ].join(' '))];
    expect(mysqlOptions).toBeDefined();
    expect(args.slice(args.indexOf(SHARED_MYSQL_SERVICE.image) + 1)).toEqual(['mysqld']);
    expect(args).not.toContain('--publish');
    expect(args.join(' ')).toContain('MYSQL_ROOT_PASSWORD_FILE=/run/secrets/mysql-root-password');
  });

  it('rejects any shared MySQL runtime that exposes networking or weakens the container contract', () => {
    const base = {
      Id: 'a'.repeat(64),
      Config: {
        Image: SHARED_MYSQL_SERVICE.image,
        Cmd: ['mysqld'],
        Env: ['MYSQL_OPTIONS=--skip-networking --socket=' + SHARED_MYSQL_SERVICE.socketPath + ' --skip-name-resolve --local-infile=0 --max-connections=180'],
        Labels: {
          'io.cr8or.vps-mcp.type': 'shared-service',
          'io.cr8or.vps-mcp.repository': 'vps-shared-services',
          'io.cr8or.vps-mcp.service': SHARED_MYSQL_SERVICE.id,
          'io.cr8or.vps-mcp.workload': SHARED_MYSQL_SERVICE.workloadId,
        },
      },
      HostConfig: {
        NetworkMode: 'none', ReadonlyRootfs: true, Privileged: false,
        SecurityOpt: ['no-new-privileges'], CapAdd: [], CapDrop: ['ALL'], RestartPolicy: { Name: 'no' },
      },
      Mounts: [
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostDataRoot, Destination: '/var/lib/mysql', RW: true },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSocketRoot, Destination: '/run/shared-mysql', RW: true },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSecretsRoot + '/mysql-root-password', Destination: '/run/secrets/mysql-root-password', RW: false },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSecretsRoot + '/mysql-root.cnf', Destination: '/run/secrets/mysql-root.cnf', RW: false },
      ],
      State: { Status: 'running' },
    };
    expect(validateSharedMySqlInspection(base).state).toBe('running');

    const podman49Expanded = {
      ...base,
      HostConfig: {
        ...base.HostConfig,
        CapDrop: [
          'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FOWNER', 'CAP_FSETID', 'CAP_KILL',
          'CAP_NET_BIND_SERVICE', 'CAP_SETFCAP', 'CAP_SETGID', 'CAP_SETPCAP',
          'CAP_SETUID', 'CAP_SYS_CHROOT',
        ],
      },
      Config: { ...base.Config, CreateCommand: ['/usr/bin/podman', 'create', '--cap-drop=ALL'] },
    };
    expect(validateSharedMySqlInspection(podman49Expanded).state).toBe('running');

    const separatedCapDropArgument = {
      ...podman49Expanded,
      Config: { ...podman49Expanded.Config, CreateCommand: ['/usr/bin/podman', 'create', '--cap-drop', 'ALL'] },
    };
    expect(validateSharedMySqlInspection(separatedCapDropArgument).state).toBe('running');

    const incompleteDrop = {
      ...podman49Expanded,
      HostConfig: { ...podman49Expanded.HostConfig, CapDrop: ['CAP_CHOWN', 'CAP_DAC_OVERRIDE'] },
      Config: { ...base.Config, CreateCommand: ['/usr/bin/podman', 'create'] },
    };
    expect(() => validateSharedMySqlInspection(incompleteDrop)).toThrow('container security contract');

    const capabilityAdded = {
      ...podman49Expanded,
      HostConfig: { ...podman49Expanded.HostConfig, CapAdd: ['CAP_NET_ADMIN'] },
    };
    expect(() => validateSharedMySqlInspection(capabilityAdded)).toThrow('container security contract');
    expect(() => validateSharedMySqlInspection({ ...base, HostConfig: { ...base.HostConfig, NetworkMode: 'bridge' } })).toThrow('must not have a network interface');
    expect(() => validateSharedMySqlInspection({ ...base, Config: { ...base.Config, Env: [] } })).toThrow('entrypoint options do not enforce');
    expect(() => validateSharedMySqlInspection({ ...base, Config: { ...base.Config, Cmd: ['mysqld', '--skip-networking'] } })).toThrow('entrypoint options do not enforce');
  });

  it('recognizes only a safely identified legacy entrypoint container for controlled replacement', () => {
    const base = {
      Id: 'a'.repeat(64),
      Config: {
        Image: SHARED_MYSQL_SERVICE.image,
        Cmd: ['mysqld'],
        Env: ['MYSQL_OPTIONS=--skip-networking --socket=' + SHARED_MYSQL_SERVICE.socketPath + ' --skip-name-resolve --local-infile=0 --max-connections=180'],
        Labels: {
          'io.cr8or.vps-mcp.type': 'shared-service',
          'io.cr8or.vps-mcp.repository': 'vps-shared-services',
          'io.cr8or.vps-mcp.service': SHARED_MYSQL_SERVICE.id,
          'io.cr8or.vps-mcp.workload': SHARED_MYSQL_SERVICE.workloadId,
        },
      },
      HostConfig: {
        NetworkMode: 'none', ReadonlyRootfs: true, Privileged: false,
        SecurityOpt: ['no-new-privileges'], CapAdd: [], CapDrop: ['ALL'], RestartPolicy: { Name: 'no' },
      },
      Mounts: [
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostDataRoot, Destination: '/var/lib/mysql', RW: true },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSocketRoot, Destination: '/run/shared-mysql', RW: true },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSecretsRoot + '/mysql-root-password', Destination: '/run/secrets/mysql-root-password', RW: false },
        { Type: 'bind', Source: SHARED_MYSQL_SERVICE.hostSecretsRoot + '/mysql-root.cnf', Destination: '/run/secrets/mysql-root.cnf', RW: false },
      ],
      State: { Status: 'running' },
    };
    const legacy = {
      ...base,
      Config: {
        ...base.Config,
        Cmd: ['mysqld', '--skip-networking', '--socket=' + SHARED_MYSQL_SERVICE.socketPath],
        Env: [],
      },
    };
    expect(() => validateSharedMySqlInspection(legacy)).toThrow('entrypoint options do not enforce');
    expect(validateSharedMySqlInspection(legacy, {}, { allowLegacyEntrypoint: true }).entrypointOptionsValid).toBe(false);
    expect(() => validateSharedMySqlInspection({
      ...legacy,
      Config: { ...legacy.Config, Cmd: ['sh', '-c', 'mysqld'] },
    }, {}, { allowLegacyEntrypoint: true })).toThrow('entrypoint options do not enforce');
  });

  it('replaces an invalid legacy entrypoint only when no project service is actively consuming MySQL', () => {
    expect(sharedMySqlEntrypointRecoveryAction({ entrypointOptionsValid: true })).toBe('keep');
    expect(sharedMySqlEntrypointRecoveryAction({ entrypointOptionsValid: false, activeProjectConsumers: 0 })).toBe('replace');
    expect(sharedMySqlEntrypointRecoveryAction({ entrypointOptionsValid: false, activeProjectConsumers: 1 })).toBe('operator-review');
    expect(() => sharedMySqlEntrypointRecoveryAction({ entrypointOptionsValid: false, activeProjectConsumers: -1 })).toThrow('consumer count is invalid');
  });

  it('keeps shared service recovery separate from project lifecycle', () => {
    const record = { workloadType: 'shared-service', serviceId: SHARED_MYSQL_SERVICE.id, status: 'running', desiredState: 'running' };
    expect(sharedMySqlBootRecoveryAction(record, 'running')).toBe('verify');
    expect(sharedMySqlBootRecoveryAction(record, 'exited')).toBe('start');
    expect(sharedMySqlBootRecoveryAction({ ...record, desiredState: 'stopped' }, 'running')).toBe('stop');
    expect(sharedMySqlBootRecoveryAction(record, 'missing')).toBe('operator-review');
    expect(sharedMySqlBootRecoveryAction({ ...record, status: 'creating', runtimeId: null }, 'missing')).toBe('start');
  });
});
