import { describe, expect, it } from 'vitest';
import { buildSystemdRunArgs } from './vps-sandboxctl.mjs';

describe('privileged runtime helper command construction', () => {
  it('validates the dedicated user workload slice before running systemd-managed Podman', () => {
    const args = buildSystemdRunArgs('smoke', 'vps-sandboxctl-smoke-1234', '995');
    const script = args.at(-1);
    expect(args[0]).toBe('--system');
    expect(args).toContain('--uid=vps-sandbox');
    expect(args).toContain('--setenv=VPS_SANDBOXCTL_UNIT=vps-sandboxctl-smoke-1234');
    expect(args).toContain('--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/995/bus');
    expect(args).toContain('--property=Delegate=cpu memory pids');
    expect(args).toContain('--property=DelegateSubgroup=init.scope');
    expect(args).toContain('--property=NoNewPrivileges=no');
    expect(args).toContain('--setenv=SANDBOX_UID=995');
    expect(args).toContain('--setenv=WORKLOAD_SLICE=vps-sandbox-workloads.slice');
    expect(script).toContain('EXPECTED_INVOCATION=$(systemctl show');
    expect(script).toContain('WORKLOAD_SLICE=vps-sandbox-workloads.slice');
    expect(script).toContain('systemctl --user show');
    expect(script).toContain('EXPECTED_WORKLOAD_CGROUP=');
    expect(script).toContain('UNIT=\"${VPS_SANDBOXCTL_UNIT:?missing transient unit identity}\"');
    expect(script).toContain('vps.slice/vps-sandbox.slice/${WORKLOAD_SLICE}');
    expect(script).toContain('export VPS_SANDBOXCTL_CGROUP=');
    expect(script).toContain('cpu.max');
    expect(script).toContain('memory.max');
    expect(script).toContain('pids.max');
    expect(script).toContain('systemd enables workload child controllers when transient scopes with resource properties are created');
    expect(script).not.toContain('controller is not enabled for workload children');
    expect(script).toContain('vps.slice');
    expect(script).toContain('--cgroup-manager=systemd');
    expect(script).toContain('--cgroup-parent=\"$VPS_SANDBOXCTL_CGROUP\"');
    expect(script).toContain('cgroup-manager=systemd');
    expect(script).not.toContain('echo \"+cpu\" >');
    expect(args).toContain('--property=ProtectSystem=strict');
    expect(args).toContain('--property=InaccessiblePaths=/etc/vps-mcp /opt/vps-mcp /srv/vps-mcp /root');
    expect(args.at(-3)).toBe('/usr/bin/bash');
    expect(script).toContain('docker.io/library/alpine@sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63');
    const acceptance = buildSystemdRunArgs('acceptance', 'vps-sandboxctl-acceptance-1234', '995');
    expect(acceptance.at(-1)).toContain('/usr/local/libexec/vps-mcp/rootless-runtime-acceptance.mjs');
  });

  it('rejects arbitrary operation names, unit names and UIDs', () => {
    expect(() => buildSystemdRunArgs('shell', 'vps-sandboxctl-smoke-1234', '995')).toThrow('Unsupported');
    expect(() => buildSystemdRunArgs('acceptance', 'vps-sandboxctl-acceptance-1234;id', '995')).toThrow('Invalid transient');
    expect(() => buildSystemdRunArgs('smoke', 'vps-sandboxctl-smoke-1234;id', '995')).toThrow('Invalid transient');
    expect(() => buildSystemdRunArgs('smoke', 'vps-sandboxctl-smoke-1234', '995;id')).toThrow('Invalid sandbox UID');
  });
});
