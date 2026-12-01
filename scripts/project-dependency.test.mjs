import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_PROJECT_DEPENDENCY_IMAGES,
  assertProjectDependencyContainerCreationAllowed,
  APPROVED_PROJECT_SERVICE_IMAGES,
  DEPENDENCIES,
  PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE,
  buildProjectDependencyCreateArgs,
  dependencyHealthCommand,
  dependencyStagingPaths,
  projectDependencyInspectionExpectation,
  projectDependencyWorkloadId,
  selectProjectDependencyAcceptanceProjects,
  validateProjectDependencyDeclaration,
  validateProjectDependencyInspection,
} from './project-dependency.mjs';
import { projectPodName } from './project-pod.mjs';
import { SHARED_MYSQL_SERVICE } from './shared-project-services.mjs';

const repositoryId = 'deputy-proxy-vps-mcp-01d9433d21';
const environmentId = '134e5321-b4d7-4d4f-be92-ce56a984adaa';
const mysqlId = projectDependencyWorkloadId(environmentId, 'mysql');
const image = `dhi.io/mysql@sha256:${'a'.repeat(64)}`;
const resources = { cpuMilli: 500, memoryMiB: 768, pids: 128, diskMiB: 10240 };
const reservationResources = { cpuMilli: 1200, memoryMiB: 2048, pids: 320, diskMiB: 21504 };

describe('project dependency creation policy', () => {
  it('allows project-scoped Redis but refuses new per-project MySQL containers', () => {
    expect(assertProjectDependencyContainerCreationAllowed('redis')).toBe(true);
    expect(() => assertProjectDependencyContainerCreationAllowed('mysql')).toThrow('centrally managed shared MySQL service');
  });
});

describe('project dependency runtime contract', () => {
  it('passes the registered immutable image reference into runtime inspection validation', () => {
    const record = {
      id: mysqlId, repositoryId, environmentId, dependency: 'mysql',
      image: APPROVED_PROJECT_DEPENDENCY_IMAGES[0], dependencyMounts: dependencyStagingPaths(repositoryId, mysqlId),
    };
    const pod = { id: 'a'.repeat(64), infraContainerId: 'b'.repeat(64) };
    expect(projectDependencyInspectionExpectation(record, 'c'.repeat(64), pod)).toEqual({
      runtimeId: 'c'.repeat(64), workloadId: mysqlId, repositoryId, environmentId,
      dependency: 'mysql', image: APPROVED_PROJECT_DEPENDENCY_IMAGES[0],
      podId: pod.id, infraContainerId: pod.infraContainerId, mounts: record.dependencyMounts,
    });
  });
  it('separates container-mounted secret files from host-only initialization credentials', () => {
    expect(DEPENDENCIES.mysql.secretFiles).toEqual(['mysql-root-password', 'mysql-root.cnf']);
    expect(DEPENDENCIES.mysql.hostSecretFiles).toContain('initialize.sql');
    expect(DEPENDENCIES.mysql.hostSecretFiles).toEqual(['initialize.sql']);
    expect(DEPENDENCIES.redis.secretFiles).toEqual(['redis-users.acl']);
    expect(DEPENDENCIES.redis.hostSecretFiles).toEqual(['redis-app-password']);
  });

  it('requires each dependency workload to match the registered application profile manifest', () => {
    const sharedResources = { cpuMilli: 0, memoryMiB: 0, pids: 0, diskMiB: 0 };
    const parent = {
      id: environmentId, environmentId, workloadType: 'project-service', repositoryId, status: 'created',
      reservationResources: { cpuMilli: 250, memoryMiB: 512, pids: 64, diskMiB: 2048 },
      dependencies: [{ name: 'mysql', image: APPROVED_PROJECT_DEPENDENCY_IMAGES[0], resources: sharedResources,
        scope: 'shared', serviceId: SHARED_MYSQL_SERVICE.id, credentialMode: 'project-database-user', isolation: 'shared-service-unix-socket' }],
    };
    const request = { repositoryId, environmentId, dependency: 'mysql', image: APPROVED_PROJECT_DEPENDENCY_IMAGES[0], resources: sharedResources, reservationResources: parent.reservationResources };
    expect(validateProjectDependencyDeclaration(parent, request)).toBe(true);
    expect(validateProjectDependencyDeclaration({ ...parent, id: '334e5321-b4d7-4d4f-be92-ce56a984adaa' }, request)).toBe(true);
    expect(projectDependencyWorkloadId(environmentId, 'redis', 3)).not.toBe(projectDependencyWorkloadId(environmentId, 'redis', 2));
    expect(() => validateProjectDependencyDeclaration(parent, { ...request, dependency: 'redis' })).toThrow('not declared');
    expect(() => validateProjectDependencyDeclaration(parent, { ...request, repositoryId: 'another-repo' })).toThrow('registered project-service');
    expect(() => validateProjectDependencyDeclaration({ ...parent, status: 'removed' }, request)).toThrow('registered project-service');
    expect(() => validateProjectDependencyDeclaration({ ...parent, dependencies: [{ ...parent.dependencies[0], serviceId: 'wrong-service' }] }, request)).toThrow('shared service');
  });

  it('derives deterministic, distinct dependency workload identities', () => {
    expect(projectDependencyWorkloadId(environmentId, 'mysql')).toBe(mysqlId);
    expect(projectDependencyWorkloadId(environmentId, 'mysql')).not.toBe(projectDependencyWorkloadId(environmentId, 'redis', 3));
    expect(() => projectDependencyWorkloadId('bad', 'mysql')).toThrow('Invalid project environment identity');
  });

  it('derives canonical broker staging paths without exposing secret values', () => {
    expect(dependencyStagingPaths(repositoryId, mysqlId)).toMatchObject({
      data: `/var/lib/vps-sandbox-mounts/projects/${repositoryId}/${mysqlId}/dependency-data`,
      secrets: `/var/lib/vps-sandbox-mounts/projects/${repositoryId}/${mysqlId}/secrets`,
    });
    expect(() => dependencyStagingPaths('../escape', mysqlId)).toThrow('Invalid project dependency repository identity');
  });

  it('refuses to build per-project MySQL containers because MySQL is a shared VPS service', () => {
    const mounts = dependencyStagingPaths(repositoryId, mysqlId);
    expect(() => buildProjectDependencyCreateArgs({ workloadId: mysqlId, repositoryId, environmentId, dependency: 'mysql', image, resources, reservationResources, mounts, podName: projectPodName(repositoryId) }))
      .toThrow('centrally managed shared MySQL service');
  });

  it('pins approved MySQL 8 and Redis 8 images and builds Redis as ephemeral authenticated cache', () => {
    expect(APPROVED_PROJECT_SERVICE_IMAGES).toEqual(['ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:4eff11ef8eec66dca99e4b3eb9b643918f646bc018926ca540d1898bbd12428b']);
    expect(APPROVED_PROJECT_SERVICE_IMAGES.every((image) => /@sha256:[a-f0-9]{64}$/.test(image))).toBe(true);
    expect(PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE.profileVersion).toBe(3);
    expect(APPROVED_PROJECT_DEPENDENCY_IMAGES).toEqual([
      'dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1',
      'dhi.io/redis@sha256:0c2f0621ffd277410b03ac735a0f6d33887c925eae8665133d47836ff98f1eae',
    ]);
    const redisId = projectDependencyWorkloadId(environmentId, 'redis', 3);
    const mounts = dependencyStagingPaths(repositoryId, redisId);
    const args = buildProjectDependencyCreateArgs({
      workloadId: redisId, repositoryId, environmentId, dependency: 'redis', image: APPROVED_PROJECT_DEPENDENCY_IMAGES[1],
      resources: { cpuMilli: 200, memoryMiB: 256, pids: 64, diskMiB: 1024 },
      reservationResources, mounts, podName: projectPodName(repositoryId),
    });
    expect(args).toContain('--tmpfs');
    expect(args).toContain('/data:rw,nosuid,nodev,noexec,size=64m,mode=1777');
    expect(args).toContain('redis-server');
    expect(args).not.toContain('/run/secrets/redis.conf');
    expect(args).toContain(`type=bind,src=${mounts.secrets}/redis-users.acl,dst=/run/secrets/redis-users.acl,ro,nosuid,nodev`);

    expect(args).not.toContain('--publish');
    expect(args).not.toContain('--network=host');
    expect(args).not.toContain('--user');
    expect(args.some((arg) => arg.startsWith('--userns'))).toBe(false);
  });

  it('fails closed for unpinned images, wrong mounts, wrong pod and over-reservation', () => {
    const redisId = projectDependencyWorkloadId(environmentId, 'redis', 3);
    const mounts = dependencyStagingPaths(repositoryId, redisId);
    const redisImage = APPROVED_PROJECT_DEPENDENCY_IMAGES[1];
    const redisResources = { cpuMilli: 200, memoryMiB: 256, pids: 64, diskMiB: 1024 };
    const redisReservation = { cpuMilli: 450, memoryMiB: 768, pids: 128, diskMiB: 3072 };
    const base = { workloadId: redisId, repositoryId, environmentId, dependency: 'redis', image: redisImage, resources: redisResources, reservationResources: redisReservation, mounts, podName: projectPodName(repositoryId) };
    expect(() => buildProjectDependencyCreateArgs({ ...base, image: 'mysql:8' })).toThrow('immutable sha256 digest');
    expect(() => buildProjectDependencyCreateArgs({ ...base, mounts: { ...mounts, data: '/tmp/data' } })).toThrow('canonical broker staging paths');
    expect(() => buildProjectDependencyCreateArgs({ ...base, podName: 'other-pod' })).toThrow('repository-private pod');
    expect(() => buildProjectDependencyCreateArgs({ ...base, resources: { ...redisResources, cpuMilli: 500 } })).toThrow('exceeds the aggregate');
  });

  it('passes canonical secret mounts into Redis runtime inspection and validates them', () => {
    const redisId = projectDependencyWorkloadId(environmentId, 'redis', 3);
    const redisImage = APPROVED_PROJECT_DEPENDENCY_IMAGES[1];
    const mounts = dependencyStagingPaths(repositoryId, redisId);
    const record = { id: redisId, repositoryId, environmentId, dependency: 'redis', image: redisImage, dependencyMounts: mounts };
    const pod = { id: 'a'.repeat(64), infraContainerId: 'b'.repeat(64) };
    const expected = projectDependencyInspectionExpectation(record, 'c'.repeat(64), pod);
    const inspected = {
      Id: expected.runtimeId,
      Pod: pod.id,
      State: { Status: 'created' },
      Config: {
        Image: redisImage,
        User: '65532:65532',
        Labels: {
          'io.cr8or.vps-mcp.workload': redisId,
          'io.cr8or.vps-mcp.type': 'project-dependency',
          'io.cr8or.vps-mcp.repository': repositoryId,
          'io.cr8or.vps-mcp.environment': environmentId,
          'io.cr8or.vps-mcp.dependency': 'redis',
          'io.cr8or.vps-mcp.image-digest': redisImage.slice(redisImage.lastIndexOf('@') + 1),
        },
      },
      HostConfig: {
        NetworkMode: `container:${pod.infraContainerId}`,
        ReadonlyRootfs: true,
        RestartPolicy: { Name: 'no' },
        SecurityOpt: ['no-new-privileges', 'seccomp=/usr/share/containers/seccomp.json'],
        CapDrop: ['ALL'],
        PortBindings: {},
        Tmpfs: {
          '/tmp': 'rw,noexec,nosuid,nodev,size=64m,rprivate,tmpcopyup',
          '/data': 'rw,nosuid,nodev,noexec,size=64m,mode=1777,rprivate,tmpcopyup',
        },
      },
      Mounts: [
        { Type: 'bind', Source: `${mounts.secrets}/redis-users.acl`, Destination: '/run/secrets/redis-users.acl', RW: false },
        { Type: 'bind', Source: `${mounts.secrets}/redis.conf`, Destination: '/run/secrets/redis.conf', RW: false },
      ],
    };
    expect(expected.mounts).toEqual(mounts);
    expect(validateProjectDependencyInspection(inspected, expected).dependency).toBe('redis');
    expect(() => validateProjectDependencyInspection({
      ...inspected,
      Mounts: inspected.Mounts.map((mount) => mount.Destination === '/run/secrets/redis.conf'
        ? { ...mount, Source: `${mounts.secrets}/untrusted-redis.conf` } : mount),
    }, expected)).toThrow('does not match its canonical read/write contract');
    expect(() => validateProjectDependencyInspection({
      ...inspected,
      HostConfig: { ...inspected.HostConfig, Tmpfs: { ...inspected.HostConfig.Tmpfs, '/tmp': 'ro,noexec,size=64m' } },
    }, expected)).toThrow('writable tmpfs mount at /tmp');
  });

  it('uses authenticated health probes and rejects mismatched runtime identity or isolation', () => {
    expect(dependencyHealthCommand('mysql')).toContain('--defaults-extra-file=/run/secrets/mysql-root.cnf');
    expect(dependencyHealthCommand('redis')).toEqual(['redis-cli']);
    const podId = 'a'.repeat(64), runtimeId = 'b'.repeat(64), infraContainerId = 'c'.repeat(64);
    const valid = { Id: runtimeId, Pod: podId, State: { Status: 'running' }, Config: { Image: 'dhi.io/mysql@sha256:' + 'a'.repeat(64), User: '65532:65532', Labels: {
      'io.cr8or.vps-mcp.workload': mysqlId, 'io.cr8or.vps-mcp.type': 'project-dependency',
      'io.cr8or.vps-mcp.repository': repositoryId, 'io.cr8or.vps-mcp.environment': environmentId, 'io.cr8or.vps-mcp.dependency': 'mysql', 'io.cr8or.vps-mcp.image-digest': 'sha256:' + 'a'.repeat(64),
    } }, HostConfig: { NetworkMode: `container:${infraContainerId}`, ReadonlyRootfs: true, RestartPolicy: { Name: 'no' }, SecurityOpt: ['no-new-privileges', 'seccomp=/usr/share/containers/seccomp.json'], CapDrop: ['ALL'], PortBindings: {} }, Mounts: [
      { Type: 'bind', Source: `${dependencyStagingPaths(repositoryId, mysqlId).data}`, Destination: '/var/lib/mysql', RW: true },
      { Type: 'bind', Source: `${dependencyStagingPaths(repositoryId, mysqlId).secrets}/mysql-root-password`, Destination: '/run/secrets/mysql-root-password', RW: false },
      { Type: 'bind', Source: `${dependencyStagingPaths(repositoryId, mysqlId).secrets}/mysql-root.cnf`, Destination: '/run/secrets/mysql-root.cnf', RW: false },
      { Type: 'tmpfs', Source: 'tmpfs', Destination: '/tmp', RW: true },
      { Type: 'tmpfs', Source: 'tmpfs', Destination: '/run/mysqld', RW: true },
    ] };
    const expected = { runtimeId, workloadId: mysqlId, repositoryId, environmentId, dependency: 'mysql', image: 'dhi.io/mysql@sha256:' + 'a'.repeat(64), podId, infraContainerId, mounts: dependencyStagingPaths(repositoryId, mysqlId) };
    expect(validateProjectDependencyInspection(valid, expected).state).toBe('running');
    const expandedCapabilities = {
      ...valid,
      HostConfig: { ...valid.HostConfig, CapDrop: [
        'CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_FOWNER', 'CAP_FSETID', 'CAP_KILL',
        'CAP_NET_BIND_SERVICE', 'CAP_SETFCAP', 'CAP_SETGID', 'CAP_SETPCAP',
        'CAP_SETUID', 'CAP_SYS_CHROOT',
      ] },
      Config: { ...valid.Config, CreateCommand: ['/usr/bin/podman', 'create', '--cap-drop=ALL'] },
    };
    expect(validateProjectDependencyInspection(expandedCapabilities, expected).state).toBe('running');
    expect(() => validateProjectDependencyInspection({
      ...expandedCapabilities,
      Config: { ...expandedCapabilities.Config, CreateCommand: ['/usr/bin/podman', 'create'] },
    }, expected)).toThrow('drop all capabilities');
    expect(() => validateProjectDependencyInspection({ ...valid, HostConfig: { ...valid.HostConfig, NetworkMode: 'host' } }, expected)).toThrow('isolated project pod');
    expect(() => validateProjectDependencyInspection({ ...valid, HostConfig: { ...valid.HostConfig, ReadonlyRootfs: false } }, expected)).toThrow('read-only');
    expect(() => validateProjectDependencyInspection({ ...valid, Config: { ...valid.Config, User: '0:0' } }, expected)).toThrow('non-root image user');
    expect(() => validateProjectDependencyInspection({ ...valid, Mounts: [...valid.Mounts, { Type: 'bind', Source: '/etc/shadow', Destination: '/run/shadow', RW: false }] }, expected)).toThrow('unexpected host bind mount');
  });
});


describe('two-repository dependency acceptance selection', () => {
  const [repositoryA, repositoryB] = PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE.repositoryIds;
  const project = (repositoryId, overrides = {}) => ({
    workloadType: 'project-service',
    profileId: PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE.profileId,
    profileVersion: PROJECT_DEPENDENCY_ACCEPTANCE_PROFILE.profileVersion,
    repositoryId,
    environmentId: 'environment-' + repositoryId,
    runtimeId: 'runtime-' + repositoryId,
    status: 'running',
    ...overrides,
  });

  it('selects exactly the two allowlisted running acceptance projects', () => {
    const result = selectProjectDependencyAcceptanceProjects([
      project(repositoryB),
      project('untrusted-repository'),
      project(repositoryA),
    ]);
    expect(result.projects.map((item) => item.repositoryId)).toEqual([repositoryA, repositoryB]);
    expect(result.unauthorizedRepositoryIds).toEqual(['untrusted-repository']);
    expect(result.missingRepositoryIds).toEqual([]);
  });

  it('reports missing environments instead of treating unrelated Laravel v4 projects as acceptance fixtures', () => {
    const result = selectProjectDependencyAcceptanceProjects([{
      ...project(repositoryA),
      profileId: 'laravel-php',
      profileVersion: 4,
    }]);
    expect(result.projects).toEqual([]);
    expect(result.missingRepositoryIds).toEqual([repositoryA, repositoryB]);
  });

  it('rejects any non-allowlisted repository using the acceptance profile', () => {
    const result = selectProjectDependencyAcceptanceProjects([
      project(repositoryA),
      project(repositoryB),
      project('deputy-proxy-toti-invatam-org-44fadec4d6'),
    ]);
    expect(result.unauthorizedRepositoryIds).toEqual(['deputy-proxy-toti-invatam-org-44fadec4d6']);
  });

  it('rejects duplicate active project-service identities for an allowlisted repository', () => {
    const result = selectProjectDependencyAcceptanceProjects([
      project(repositoryA),
      project(repositoryA, { runtimeId: 'second-runtime' }),
      project(repositoryB),
    ]);
    expect(result.duplicateRepositoryIds).toEqual([repositoryA]);
  });

  it('ignores removed historical acceptance workloads', () => {
    const result = selectProjectDependencyAcceptanceProjects([
      project(repositoryA, { status: 'removed' }),
      project(repositoryB),
    ]);
    expect(result.unauthorizedRepositoryIds).toEqual([]);
    expect(result.missingRepositoryIds).toEqual([repositoryA]);
  });
});


describe('rootless runtime dependency acceptance ordering', () => {
  it('checks the task network namespace before removing the task acceptance container', () => {
    const source = fs.readFileSync(new URL('./rootless-runtime-acceptance.mjs', import.meta.url), 'utf8');
    const dependencyCheck = source.indexOf('projectDependencyAcceptance(name);');
    const containerRemoval = source.indexOf("run(['rm', '--force', name]);");
    expect(dependencyCheck).toBeGreaterThanOrEqual(0);
    expect(containerRemoval).toBeGreaterThan(dependencyCheck);
  });
});
