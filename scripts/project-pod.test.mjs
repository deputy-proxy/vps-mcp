import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildProjectPodCreateArgs,
  projectWorkloadCgroupParent,
  buildProjectPodMemberArgs,
  projectPodName,
  validateProjectPodInspection,
  validateProjectPodRemovalInspection,
  validateProjectPodMigrationInspection,
  validateProjectPodInfraInspection,
  validateProjectPodMemberInspection,
  summarizeProjectPodInspection,
  summarizeProjectPodInfraInspection,
} from './project-pod.mjs';

const repositoryId = 'deputy-proxy-vps-mcp-01d9433d21';
const podName = projectPodName(repositoryId);
const pod = {
  Id: 'a'.repeat(64), Name: podName,
  Labels: {
    'io.cr8or.vps-mcp.managed': 'true',
    'io.cr8or.vps-mcp.repository': repositoryId,
    'io.cr8or.vps-mcp.network-policy': 'project-private-no-egress',
  },
  CreateInfra: true, InfraContainerID: 'b'.repeat(64),
  SharedNamespaces: ['net', 'user'], CgroupParent: projectWorkloadCgroupParent(),
  InfraConfig: { HostNetwork: false, PortBindings: {} },
  RestartPolicy: 'unless-stopped', State: 'Created', Containers: [],
};

const projectKeepIdMappings = {
  UidMap: ['0:1:65532', '65532:0:1', '65533:65533:4'],
  GidMap: ['0:1:65532', '65532:0:1', '65533:65533:4'],
};

describe('project-private Podman pod contract', () => {
  it('installs the pod policy module alongside the runtime service', () => {
    const installer = fs.readFileSync(path.join(process.cwd(), 'scripts/install-vps-sandbox-runtime.sh'), 'utf8');
    expect(installer).toContain('project-pod.mjs');
    expect(installer).toContain('project-dependency.mjs');
    expect(installer).toContain('project-backup.mjs');
    expect(installer).toContain('${LIBEXEC}/project-pod.mjs');
    expect(installer).toContain('export VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON=');
    expect(installer).toContain('setfacl -m u:vps-sandbox:--x,m::--x \"${configured_root}\"');
    expect(installer).toContain('install -d reapplies mode 0700');
    expect(installer).toContain('/var/lib/vps-mcp-development/task-workspaces/worktrees');
    expect(installer).toContain('APPROVED_PROJECT_SERVICE_IMAGES');
    expect(installer).toContain('VPS_SANDBOX_ALLOWED_IMAGES');
    expect(installer).toContain('vps.slice');
    expect(installer).toContain('VPS_SANDBOX_GLOBAL_CPU_MILLI');
    expect(installer).toContain('VPS_SANDBOX_GLOBAL_MEMORY_MIB');
    expect(installer).toContain('systemctl --user start vps.slice');
    expect(installer).toContain('systemctl --user set-property --runtime vps.slice CPUWeight=100');
    expect(installer).toContain('systemctl --user set-property --runtime vps-sandbox-workloads.slice');
    expect(installer).toContain('systemctl --user start vps-sandbox-workloads.slice');
    expect(installer).toContain('CPUQuota=${CPU_QUOTA}');
    const aggregateSlice = fs.readFileSync(path.join(process.cwd(), 'systemd/user/vps.slice.in'), 'utf8');
    expect(aggregateSlice).toContain('CPUQuota=@@CPU_QUOTA@@');
    expect(aggregateSlice).toContain('MemoryMax=@@MEMORY_MAX@@');
    expect(aggregateSlice).toContain('TasksMax=@@GLOBAL_PIDS@@');
    const workloadSlice = fs.readFileSync(path.join(process.cwd(), 'systemd/user/vps-sandbox-workloads.slice.in'), 'utf8');
    expect(workloadSlice).toContain('CPUQuota=@@CPU_QUOTA@@');
    expect(workloadSlice).toContain('MemoryMax=@@MEMORY_MAX@@');
    expect(workloadSlice).toContain('TasksMax=@@GLOBAL_PIDS@@');
  });

  it('derives stable, repository-specific pod names', () => {
    expect(projectPodName(repositoryId)).toBe(podName);
    expect(projectPodName(repositoryId)).not.toBe(projectPodName('another-repo-id'));
    expect(() => projectPodName('../escape')).toThrow('Invalid project pod repository identity');
  });

  it('uses the dedicated systemd-managed workload slice as the Podman cgroup parent', () => {
    expect(projectWorkloadCgroupParent(995)).toBe('vps-sandbox-workloads.slice');
    expect(projectWorkloadCgroupParent(0)).toBe('vps-sandbox-workloads.slice');
    expect(() => projectWorkloadCgroupParent(-1)).toThrow('Invalid sandbox UID');
  });

  it('creates an isolated network namespace with no published ports', () => {
    const args = buildProjectPodCreateArgs(repositoryId);
    expect(args).toContain('--network=none');
    expect(args).toContain('--userns=keep-id:uid=65532,gid=65532');
    expect(args).toContain('--share=net');
    expect(args).toContain('--infra=true');
    expect(args).toContain('--restart=unless-stopped');
    expect(args).toContain('--cgroup-parent');
    expect(args).toContain(projectWorkloadCgroupParent());
    expect(args).not.toContain('--publish');
    expect(args).not.toContain('--network=host');
  });

  it('validates pod labels, isolated network namespace and runtime cgroup parent', () => {
    expect(validateProjectPodInspection([pod], repositoryId)).toMatchObject({
      name: podName, id: pod.Id, infraContainerId: pod.InfraContainerID,
      networkMode: 'none', networkPolicy: 'project-private-no-egress', sharedNamespaces: ['net', 'user'],
    });
    expect(() => validateProjectPodInspection([{ ...pod, Labels: {} }], repositoryId)).toThrow('labels');
    expect(() => validateProjectPodInspection([{ ...pod, SharedNamespaces: ['net', 'pid'] }], repositoryId)).toThrow('share only');
    expect(() => validateProjectPodInspection([{ ...pod, SharedNamespaces: ['net', 'user', 'pid'] }], repositoryId)).toThrow('share only');
    expect(() => validateProjectPodInspection([{ ...pod, SharedNamespaces: ['net'] }], repositoryId)).toThrow('share only');
    expect(() => validateProjectPodInspection([{ ...pod, InfraConfig: { HostNetwork: true } }], repositoryId)).toThrow('host networking');
    expect(() => validateProjectPodInspection([{ ...pod, InfraConfig: { HostNetwork: false, PortBindings: { '3306/tcp': [{ HostPort: '3306' }] } } }], repositoryId)).toThrow('publish host ports');
    expect(() => validateProjectPodInspection([{ ...pod, CgroupParent: '/user.slice' }], repositoryId)).toThrow('cgroup parent');
    expect(() => validateProjectPodInspection([{ ...pod, Containers: undefined }], repositoryId)).toThrow('container inventory');
    expect(() => validateProjectPodInspection([{ ...pod, Containers: [{ id: 'short' }] }], repositoryId)).toThrow('invalid ID');
  });

  it('produces a bounded allowlisted diagnostic snapshot of Podman inspection data', () => {
    const snapshot = summarizeProjectPodInspection({
      ...pod,
      NumContainers: 1,
      Containers: [{ Id: 'c'.repeat(64), Name: 'vps-project-infra', State: 'created', Secret: 'must-not-appear' }],
      Config: { Env: ['SECRET=value'] },
    });
    expect(snapshot).toMatchObject({
      identity: { name: podName, id: pod.Id, state: 'Created' },
      policy: {
        managed: true, repositoryId, networkPolicy: 'project-private-no-egress',
        createInfra: true, infraContainerId: pod.InfraContainerID.slice(0, 24),
        sharedNamespaces: ['net', 'user'], hostNetwork: false, publishedPortCount: 0,
        restartPolicy: 'unless-stopped', cgroupParent: projectWorkloadCgroupParent(),
      },
      inventory: { declaredCount: 1, containers: [{ id: 'c'.repeat(12), state: 'created' }], truncated: false },
    });
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
    expect(JSON.stringify(snapshot)).not.toContain('must-not-appear');
    expect(summarizeProjectPodInspection({ Secret: 'ignored' })).toBeNull();

    const oversized = summarizeProjectPodInspection({
      ...pod,
      Labels: { ...pod.Labels, 'io.cr8or.vps-mcp.repository': 'r'.repeat(300) },
      SharedNamespaces: Array.from({ length: 10 }, () => 'namespace-name-that-is-too-long'),
      CgroupParent: 'c'.repeat(300),
      Containers: Array.from({ length: 10 }, (_, index) => ({ Id: String(index).padStart(64, 'a'), State: 'created' })),
    });
    for (const section of Object.values(oversized)) expect(JSON.stringify(section).length).toBeLessThan(500);
    expect(oversized.policy.sharedNamespaces).toHaveLength(4);
    expect(oversized.inventory.containers).toHaveLength(4);
    expect(oversized.inventory.truncated).toBe(true);
  });

  it('summarizes infra inspection without exposing unrelated container configuration', () => {
    expect(summarizeProjectPodInfraInspection({
      Id: 'b'.repeat(64), Pod: 'a'.repeat(64), IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'private', IDMappings: projectKeepIdMappings, PortBindings: {}, Env: ['SECRET=value'] },
    })).toEqual({
      id: 'b'.repeat(64), podId: 'a'.repeat(64), isInfra: true,
      networkMode: 'none', usernsMode: 'private', projectScopedKeepId: true, publishedPortCount: 0,
    });
  });

  it('retains a pod when project pod verification fails instead of deleting diagnostic evidence', () => {
    const runtime = fs.readFileSync(path.join(process.cwd(), 'scripts/vps-sandbox-runtime.mjs'), 'utf8');
    const start = runtime.indexOf('async function ensureProjectPod(repositoryId) {');
    const end = runtime.indexOf('\n}\n', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const implementation = runtime.slice(start, end);
    expect(implementation).toContain("'project-pod.verification-retained'");
    expect(implementation).toContain('throw verifyError');
    expect(implementation).not.toContain("'pod', 'rm', '--force'");

    const inspectStart = runtime.indexOf('async function inspectProjectPod(repositoryId) {');
    const inspectEnd = runtime.indexOf('async function projectPodExists(repositoryId) {', inspectStart);
    expect(inspectStart).toBeGreaterThanOrEqual(0);
    expect(inspectEnd).toBeGreaterThan(inspectStart);
    const inspection = runtime.slice(inspectStart, inspectEnd);
    expect(inspection).toContain("'project-pod.verification-failed'");
    expect(inspection).toContain('podIdentity');
    expect(inspection).toContain('podPolicy');
    expect(inspection).toContain('podInventory');
    expect(inspection).toContain('stage');
  });

  it('allows safe removal of an empty legacy pod with extra shared namespaces', () => {
    const legacy = { ...pod, SharedNamespaces: ['ipc', 'net', 'uts'], Containers: [{ Id: pod.InfraContainerID, State: 'created' }] };
    expect(validateProjectPodRemovalInspection(legacy, repositoryId)).toMatchObject({
      name: podName, id: pod.Id, infraContainerId: pod.InfraContainerID, containers: [{ id: pod.InfraContainerID, state: 'created' }],
    });
    expect(() => validateProjectPodInspection(legacy, repositoryId)).toThrow('share only');
  });

  it('inspects legacy pods for migration without treating them as startable', () => {
    const legacy = {
      ...pod,
      CgroupParent: 'vps.slice',
      SharedNamespaces: ['net', 'ipc'],
      Containers: [
        { Id: pod.InfraContainerID, State: 'running' },
        { Id: 'c'.repeat(64), State: 'created' },
      ],
    };
    expect(validateProjectPodMigrationInspection(legacy, repositoryId)).toMatchObject({
      name: podName, id: pod.Id, infraContainerId: pod.InfraContainerID,
      cgroupParent: 'vps.slice',
      containers: [{ id: pod.InfraContainerID }, { id: 'c'.repeat(64) }],
    });
    expect(() => validateProjectPodInspection(legacy, repositoryId)).toThrow('share only');
    expect(() => validateProjectPodMigrationInspection({ ...legacy, InfraConfig: { HostNetwork: true } }, repositoryId))
      .toThrow('host networking');
    expect(() => validateProjectPodMigrationInspection({ ...legacy, CgroupParent: '/user.slice' }, repositoryId))
      .toThrow('approved managed workload boundary');
    expect(() => validateProjectPodMigrationInspection({ ...legacy, Containers: [...legacy.Containers, legacy.Containers[1]] }, repositoryId))
      .toThrow('duplicate container identities');
    expect(() => validateProjectPodMigrationInspection({ ...legacy, Containers: [legacy.Containers[1]] }, repositoryId))
      .toThrow('exactly one infrastructure container');
  });

  it('allows a legacy cgroup parent only for removal, never for normal pod validation', () => {
    const legacy = { ...pod, CgroupParent: `/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/vps.slice/vps-mcp`, Containers: [{ Id: pod.InfraContainerID, State: 'created' }] };
    expect(validateProjectPodRemovalInspection(legacy, repositoryId)).toMatchObject({
      name: podName, id: pod.Id, infraContainerId: pod.InfraContainerID,
    });
    expect(() => validateProjectPodInspection(legacy, repositoryId)).toThrow('cgroup parent');
    expect(() => validateProjectPodRemovalInspection({ ...pod, CgroupParent: '/user.slice' }, repositoryId))
      .toThrow('approved managed workload boundary');
  });

  it('rejects removal unless the pod identity and isolated infra configuration are verified', () => {
    expect(() => validateProjectPodRemovalInspection({ ...pod, Labels: {} }, repositoryId)).toThrow('labels');
    expect(() => validateProjectPodRemovalInspection({ ...pod, InfraConfig: { HostNetwork: true } }, repositoryId)).toThrow('host networking');
    expect(() => validateProjectPodRemovalInspection({
      ...pod, InfraConfig: { HostNetwork: false, PortBindings: { '3306/tcp': [{ HostPort: '3306' }] } },
    }, repositoryId)).toThrow('publish host ports');
    expect(() => validateProjectPodRemovalInspection({ ...pod, Containers: [{ Id: 'bad' }] }, repositoryId)).toThrow('invalid ID');
    expect(validateProjectPodRemovalInspection({ ...pod, Containers: [{ Id: pod.InfraContainerID }, { Id: 'c'.repeat(64), State: 'exited' }] }, repositoryId)).toMatchObject({ containers: [{ id: pod.InfraContainerID }, { id: 'c'.repeat(64), state: 'exited' }] });
    expect(() => validateProjectPodRemovalInspection({ ...pod, Containers: [{ Id: pod.InfraContainerID }, { Id: pod.InfraContainerID }] }, repositoryId)).toThrow('duplicate container identities');
    expect(() => validateProjectPodRemovalInspection({ ...pod, Containers: [{ Id: 'c'.repeat(64) }] }, repositoryId)).toThrow('exactly one infrastructure container');
  });

  it('verifies the infra container uses the private project-scoped keep-id mapping', () => {
    const verifiedPod = validateProjectPodInspection(pod, repositoryId);
    expect(validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'private', IDMappings: projectKeepIdMappings, PortBindings: {} },
    }, verifiedPod)).toBe(true);
    expect(() => validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'host', UsernsMode: 'private', IDMappings: projectKeepIdMappings, PortBindings: {} },
    }, verifiedPod)).toThrow('network=none');
    expect(() => validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'host', IDMappings: projectKeepIdMappings, PortBindings: {} },
    }, verifiedPod)).toThrow('private project-scoped keep-id UID/GID mappings');
    expect(() => validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'private', IDMappings: {
        UidMap: ['0:1:65536'], GidMap: projectKeepIdMappings.GidMap,
      }, PortBindings: {} },
    }, verifiedPod)).toThrow('private project-scoped keep-id UID/GID mappings');
    expect(() => validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'private', IDMappings: {
        UidMap: ['0:0:65536'], GidMap: projectKeepIdMappings.GidMap,
      }, PortBindings: {} },
    }, verifiedPod)).toThrow('private project-scoped keep-id UID/GID mappings');
    expect(() => validateProjectPodInfraInspection({
      Id: pod.InfraContainerID, Pod: pod.Id, IsInfra: true,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'private', IDMappings: {
        UidMap: ['0:1:65532', '65532:0:2', '65533:65533:4'], GidMap: projectKeepIdMappings.GidMap,
      }, PortBindings: {} },
    }, verifiedPod)).toThrow('private project-scoped keep-id UID/GID mappings');
  });

  it('adds project workloads to the pod without overriding its network namespace', () => {
    expect(buildProjectPodMemberArgs(podName)).toEqual(['--pod', podName]);
    expect(() => buildProjectPodMemberArgs('bad-name')).toThrow('Invalid project pod name');
    const verifiedPod = validateProjectPodInspection(pod, repositoryId);
    expect(validateProjectPodMemberInspection({
      Pod: verifiedPod.id, IsInfra: false,
      HostConfig: { NetworkMode: `container:${verifiedPod.infraContainerId}`, PortBindings: {} },
    }, verifiedPod)).toBe(true);
    expect(() => validateProjectPodMemberInspection({
      Pod: verifiedPod.id, IsInfra: false,
      HostConfig: { NetworkMode: 'none', UsernsMode: 'keep-id:uid=65532,gid=65532', PortBindings: {} },
    }, verifiedPod)).toThrow('sharing the isolated project pod');
  });
});
