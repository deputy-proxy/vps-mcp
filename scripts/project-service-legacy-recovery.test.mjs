import { describe, expect, it } from 'vitest';
import { projectServiceBootRecoveryAction, assertProjectServiceStartable, isLegacyProjectServiceMountLayout } from './vps-sandbox-runtime.mjs';

describe('legacy project-service boot recovery', () => {
  const record = (status) => ({
    workloadType: 'project-service',
    status,
    projectMounts: {
      releaseId: '18800000-0000-4000-8000-000000000001',
      release: '/var/lib/vps-sandbox-mounts/projects/repo/workload/release',
      storage: '/var/lib/vps-sandbox-mounts/projects/repo/workload/storage',
      cache: '/var/lib/vps-sandbox-mounts/projects/repo/workload/cache',
      logs: '/var/lib/vps-sandbox-mounts/projects/repo/workload/logs',
    },
  });

  it('recognizes the exact legacy four-mount layout', () => {
    expect(isLegacyProjectServiceMountLayout(record('running').projectMounts)).toBe(true);
  });

  it('requires operator review when a legacy workload has no runtime container except an interrupted removal', () => {
    for (const status of ['creating', 'created', 'stopped', 'running']) {
      expect(projectServiceBootRecoveryAction(record(status), 'missing')).toBe('operator-review');
    }
    expect(projectServiceBootRecoveryAction(record('removing'), 'missing')).toBe('remove');
  });

  it('reconciles an exited legacy container to stopped without restarting it', () => {
    expect(projectServiceBootRecoveryAction(record('running'), 'exited')).toBe('reconcile-stopped');
    expect(projectServiceBootRecoveryAction(record('stopped'), 'created')).toBe('reconcile-stopped');
    expect(() => assertProjectServiceStartable(record('stopped'))).toThrow('legacy mounts without an isolated runtime environment');
  });

  it('stops a running legacy container but never removes a removed record', () => {
    expect(projectServiceBootRecoveryAction(record('running'), 'running')).toBe('stop');
    expect(projectServiceBootRecoveryAction(record('removed'), 'missing')).toBe('skip');
  });
});
