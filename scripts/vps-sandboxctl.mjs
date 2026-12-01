#!/usr/bin/node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const SANDBOX_USER = 'vps-sandbox';
const PREFLIGHT = '/usr/local/libexec/vps-mcp/rootless-runtime-preflight.mjs';
const ACCEPTANCE = '/usr/local/libexec/vps-mcp/rootless-runtime-acceptance.mjs';
const PODMAN = '/usr/bin/podman';
const NODE = '/usr/bin/node';
const BASH = '/usr/bin/bash';
const ALPINE_IMAGE = 'docker.io/library/alpine@sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63';
const OPERATIONS = new Set(['preflight', 'info', 'smoke', 'acceptance']);
const PROTECTED_HOST_PATHS = ['/etc/vps-mcp', '/opt/vps-mcp', '/srv/vps-mcp', '/root'];

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function assertCaller() {
  if (process.getuid() !== 0) fail('vps-sandboxctl must be invoked by the root-owned diagnostics broker.', 77);
  for (const path of [...PROTECTED_HOST_PATHS, '/etc/vps-mcp/vps-mcp.env', '/etc/shadow']) {
    if (!existsSync(path)) fail(`Required protected host path is missing: ${path}`, 1);
  }
}

function cgroupChecks() {
  return [
    'set -eu',
    'UNIT="${VPS_SANDBOXCTL_UNIT:?missing transient unit identity}"',
    'case "$UNIT" in vps-sandboxctl-*) ;; *) echo "Invalid transient unit identity" >&2; exit 1 ;; esac',
    'EXPECTED_INVOCATION=$(systemctl show "$UNIT" --property=InvocationID --value)',
    'test -n "$INVOCATION_ID" && test "$INVOCATION_ID" = "$EXPECTED_INVOCATION"',
    'CGROUP=$(systemctl show "$UNIT" --property=ControlGroup --value)',
    'case "$CGROUP" in /system.slice/vps-sandboxctl-*.service) ;; *) echo "Transient diagnostic unit is outside the expected boundary: $CGROUP" >&2; exit 1 ;; esac',
    'SANDBOX_UID=$(id -u vps-sandbox)',
    'WORKLOAD_SLICE=vps-sandbox-workloads.slice',
    'WORKLOAD_CGROUP=$(systemctl --user show "$WORKLOAD_SLICE" --property=ControlGroup --value)',
    'EXPECTED_WORKLOAD_CGROUP="/user.slice/user-${SANDBOX_UID}.slice/user@${SANDBOX_UID}.service/vps.slice/vps-sandbox.slice/${WORKLOAD_SLICE}"',
    'test "$WORKLOAD_CGROUP" = "$EXPECTED_WORKLOAD_CGROUP" || { echo "Workload slice is outside its dedicated user hierarchy: $WORKLOAD_CGROUP" >&2; exit 1; }',
    'WORKLOAD_PATH="/sys/fs/cgroup$WORKLOAD_CGROUP"',
    'test "$(systemctl --user show "$WORKLOAD_SLICE" --property=ActiveState --value)" = active',
    'for CONTROLLER in cpu memory pids; do case " $(cat "$WORKLOAD_PATH/cgroup.controllers") " in *" $CONTROLLER "*) ;; *) echo "Missing workload controller: $CONTROLLER" >&2; exit 1 ;; esac; done',
    'PARENT=$(dirname "$WORKLOAD_PATH")',
    'for CONTROLLER in cpu memory pids; do case " $(cat "$PARENT/cgroup.subtree_control") " in *" $CONTROLLER "*) ;; *) echo "$CONTROLLER controller is not delegated by $PARENT" >&2; exit 1 ;; esac; done',
    'for CONTROLLER in cpu memory pids; do case " $(cat "$WORKLOAD_PATH/cgroup.subtree_control") " in *" $CONTROLLER "*) ;; *) echo "$CONTROLLER controller is not enabled for workload children" >&2; exit 1 ;; esac; done',
    'read -r CPU_QUOTA CPU_PERIOD < "$WORKLOAD_PATH/cpu.max"',
    'test "$CPU_QUOTA" -gt 0 && test "$CPU_PERIOD" -gt 0',
    'MEMORY_MAX=$(cat "$WORKLOAD_PATH/memory.max")',
    'PIDS_MAX=$(cat "$WORKLOAD_PATH/pids.max")',
    'case "$MEMORY_MAX:$PIDS_MAX" in *max*) echo "Workload aggregate memory/PID limits must be finite" >&2; exit 1 ;; esac',
    'test "$MEMORY_MAX" -gt 0 && test "$PIDS_MAX" -gt 0',
    'export VPS_SANDBOXCTL_CGROUP="vps-sandbox-workloads.slice"',
    'echo "Dedicated workload slice verified: $WORKLOAD_CGROUP cpu.max=$CPU_QUOTA $CPU_PERIOD memory.max=$MEMORY_MAX pids.max=$PIDS_MAX"',
    'echo "SYSTEMD USER WORKLOAD SLICE CHECK PASSED"',
  ].join(String.fromCharCode(10));
}

function buildUnitScript(operation, unitName) {
  const checks = cgroupChecks();
  const preflight = `${NODE} ${PREFLIGHT}`;
  const info = `${PODMAN} --cgroup-manager=systemd info --debug`;
  const smoke = `${PODMAN} --cgroup-manager=systemd run --cgroup-parent="$VPS_SANDBOXCTL_CGROUP" --rm --pull=missing ${ALPINE_IMAGE} id`;
  const acceptanceCommand = `${NODE} ${ACCEPTANCE}`;

  if (operation === 'preflight') return `${preflight}\n${checks}`;
  if (operation === 'info') return info;
  if (operation === 'smoke') return [preflight, checks, info, smoke, 'echo "ROOTLESS ACCEPTANCE SMOKE PASSED"'].join('\n');
  if (operation === 'acceptance') return [preflight, checks, acceptanceCommand].join('\n');
  throw new Error('Unsupported operation');
}

export function buildSystemdRunArgs(operation, unitName, sandboxUid) {
  if (!OPERATIONS.has(operation)) throw new Error('Unsupported runtime operation');
  if (!/^vps-sandboxctl-(preflight|info|smoke|acceptance)-[0-9]+$/.test(unitName)) throw new Error('Invalid transient unit name');
  if (!/^[0-9]+$/.test(String(sandboxUid))) throw new Error('Invalid sandbox UID');

  return [
    '--system',
    '--wait', '--pipe', '--collect', `--unit=${unitName}`,
    `--uid=${SANDBOX_USER}`,
    `--setenv=HOME=/var/lib/vps-sandbox`,
    `--setenv=VPS_SANDBOXCTL_UNIT=${unitName}`,
    `--setenv=XDG_RUNTIME_DIR=/run/user/${sandboxUid}`,
    `--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${sandboxUid}/bus`,
    `--setenv=SANDBOX_UID=${sandboxUid}`,
    '--setenv=WORKLOAD_SLICE=vps-sandbox-workloads.slice',
    '--setenv=PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    '--property=WorkingDirectory=/var/lib/vps-sandbox',
    '--property=Delegate=cpu memory pids',
    '--property=DelegateSubgroup=init.scope',
    '--property=NoNewPrivileges=no',
    // The system manager performs capability and namespace setup before dropping to the dedicated sandbox UID.
    // Podman delegates workload scopes to the explicitly quota-bounded workload slice.
    '--property=ProtectSystem=strict',
    '--property=ProtectHome=read-only',
    `--property=InaccessiblePaths=${PROTECTED_HOST_PATHS.join(' ')}`,
    '--property=ProtectKernelTunables=yes',
    '--property=ProtectKernelModules=yes',
    '--property=PrivateTmp=yes',
    `--property=ReadWritePaths=/var/lib/vps-sandbox /run/user/${sandboxUid}`,
    BASH, '-lc', buildUnitScript(operation, unitName),
  ];
}

function main() {
  assertCaller();
  if (process.argv.length !== 3 || !OPERATIONS.has(process.argv[2])) {
    fail('Usage: vps-sandboxctl {preflight|info|smoke|acceptance}');
  }

  const operation = process.argv[2];
  const unitName = `vps-sandboxctl-${operation}-${process.pid}`;
  const sandboxUid = execFileSync('/usr/bin/id', ['-u', SANDBOX_USER], { encoding: 'utf8' }).trim();
  const args = buildSystemdRunArgs(operation, unitName, sandboxUid);

  try {
    execFileSync('/usr/bin/systemd-run', args, {
      stdio: 'inherit',
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', SYSTEMD_COLORS: '0' },
      timeout: 900_000,
    });
  } catch (error) {
    if (error.status !== null && error.status !== undefined) process.exit(error.status);
    fail(`Failed to execute the approved ${operation} operation: ${error.message}`, 1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
