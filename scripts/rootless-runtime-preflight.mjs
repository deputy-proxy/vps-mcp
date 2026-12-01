#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const RUNTIME_USER = 'vps-sandbox';

export function evaluateSnapshot(snapshot) {
  const checks = [];
  const add = (id, ok, detail, required = true) => checks.push({ id, status: ok ? 'pass' : required ? 'fail' : 'warning', detail });

  add('linux', snapshot.platform === 'linux', `platform=${snapshot.platform}`);
  add('runtime-identity', snapshot.executionUser === RUNTIME_USER, `execution user=${snapshot.executionUser ?? 'unknown'}; expected=${RUNTIME_USER}`);
  add('cgroup-v2', snapshot.cgroup === 'cgroup2fs', `filesystem=${snapshot.cgroup ?? 'unavailable'}`);
  add('cgroup-delegation', snapshot.cgroupDelegation === true, snapshot.cgroupDelegationDetail ?? 'CPU, memory and PID controllers must be delegated and writable by this unit');
  add('user-namespaces', snapshot.userNamespace === true, snapshot.userNamespaceDetail ?? 'unprivileged user namespace probe');
  add('subuid', snapshot.subuid === true, `${RUNTIME_USER} subordinate UID range is ${snapshot.subuid ? 'configured' : 'missing'}`);
  add('subgid', snapshot.subgid === true, `${RUNTIME_USER} subordinate GID range is ${snapshot.subgid ? 'configured' : 'missing'}`);
  add('uidmap-helpers', snapshot.newuidmap === true && snapshot.newgidmap === true, `newuidmap=${snapshot.newuidmap}; newgidmap=${snapshot.newgidmap}`);
  add('no-new-privileges', snapshot.noNewPrivileges === false, `effective NoNewPrivs=${snapshot.noNewPrivileges ?? 'unknown'}; mapping helpers require privilege gain inside this dedicated test unit`);
  add('mapping-helper-capabilities', snapshot.capSetuid === true && snapshot.capSetgid === true, `CAP_SETUID in bounding set=${snapshot.capSetuid}; CAP_SETGID in bounding set=${snapshot.capSetgid}`);
  add('network-helper', snapshot.slirp4netns === true || snapshot.pasta === true, `slirp4netns=${snapshot.slirp4netns}; pasta=${snapshot.pasta}`);
  add('overlay-helper', snapshot.fuseOverlayfs === true, `fuse-overlayfs=${snapshot.fuseOverlayfs}`, false);
  add('podman', snapshot.podman === true, `podman=${snapshot.podmanVersion ?? 'not installed'}`);
  add('seccomp-profile', snapshot.seccompProfile === true, snapshot.seccompProfileDetail ?? 'the administrator-managed Podman seccomp profile must be installed');
  add('storage-writable', snapshot.storageWritable === true, snapshot.storageDetail ?? 'rootless container storage directory must be writable');
  add('memory', snapshot.memoryBytes >= 2 * 1024 ** 3, `available=${snapshot.memoryBytes == null ? 'unknown' : `${Math.round(snapshot.memoryBytes / 1024 ** 3)} GiB`}`, false);
  add('disk', snapshot.diskAvailableBytes >= 10 * 1024 ** 3, `available=${snapshot.diskAvailableBytes == null ? 'unknown' : `${Math.round(snapshot.diskAvailableBytes / 1024 ** 3)} GiB`}`, false);

  const failures = checks.filter((check) => check.status === 'fail');
  return { ready: failures.length === 0, checks, failures: failures.map(({ id, detail }) => ({ id, detail })) };
}

function command(binary, args = []) {
  try {
    return execFileSync(binary, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

function has(binary) {
  return command('sh', ['-lc', `command -v ${binary}`]) !== null;
}

function read(path) {
  try { return readFileSync(path, 'utf8').trim(); } catch { return null; }
}

function hasSubordinateRange(file, username) {
  const contents = read(file);
  if (!contents) return false;
  return contents.split('\n').some((line) => {
    const [owner, startText, countText] = line.split(':');
    if (owner !== username || !/^\d+$/.test(startText ?? '') || !/^\d+$/.test(countText ?? '')) return false;
    const start = Number(startText);
    const count = Number(countText);
    return Number.isSafeInteger(start) && Number.isSafeInteger(count) && start > 0 && count >= 65536 && start + count <= 2 ** 32;
  });
}

function probeUserNamespace() {
  // Probe the namespace path the selected runtime actually uses. Generic
  // unshare may be restricted by Ubuntu's AppArmor unprivileged_userns
  // transition even when Podman's dedicated AppArmor profile permits it.
  const output = command('podman', [
    '--cgroup-manager=systemd',
    'unshare',
    'sh',
    '-c',
    'printf "uid_map\n"; cat /proc/self/uid_map; printf "gid_map\n"; cat /proc/self/gid_map',
  ]);
  return {
    ok: Boolean(output && output.includes('uid_map') && output.includes('gid_map')),
    detail: output
      ? `podman unshare succeeded; maps=${output.replace(/\s+/g, ' ')}`
      : 'podman unshare failed in this execution context',
  };
}

export function collectSnapshot() {
  const userns = probeUserNamespace();
  const executionUser = command('id', ['-un']);
  const subuid = hasSubordinateRange('/etc/subuid', RUNTIME_USER);
  const subgid = hasSubordinateRange('/etc/subgid', RUNTIME_USER);
  const podmanVersion = command('podman', ['--version']);
  const seccompProfilePath = '/usr/share/containers/seccomp.json';
  const seccompProfile = (() => { try { accessSync(seccompProfilePath, constants.R_OK); return true; } catch { return false; } })();
  const processStatus = read('/proc/self/status') ?? '';
  const noNewPrivilegesMatch = processStatus.match(/^NoNewPrivs:\s+(\d+)$/m);
  const noNewPrivileges = noNewPrivilegesMatch ? noNewPrivilegesMatch[1] === '1' : null;
  const capBnd = processStatus.match(/^CapBnd:\s+([0-9a-f]+)$/mi)?.[1];
  const capBndValue = capBnd ? BigInt(`0x${capBnd}`) : 0n;
  const capSetgid = Boolean(capBndValue & (1n << 6n));
  const capSetuid = Boolean(capBndValue & (1n << 7n));

  const storagePath = join(os.homedir(), '.local', 'share', 'containers');
  let storageWritable = false;
  let storageDetail = `storage=${storagePath}; directory is missing or not writable`;
  try {
    accessSync(storagePath, constants.W_OK);
    storageWritable = true;
    storageDetail = `storage=${storagePath}; writable`;
  } catch { /* reported as a required preflight failure */ }

  let diskAvailableBytes = null;
  const df = command('df', ['-Pk', os.homedir()]);
  if (df) {
    const fields = df.split('\n').at(-1)?.trim().split(/\s+/);
    if (fields?.[3]) diskAvailableBytes = Number(fields[3]) * 1024;
  }

  // Authenticate the fixed transient diagnostics unit, then independently
  // inspect the dedicated user-manager workload slice used by Podman scopes.
  const unitName = process.env.VPS_SANDBOXCTL_UNIT ?? '';
  const invocationId = process.env.INVOCATION_ID ?? '';
  const unitInvocationId = unitName && /^[a-zA-Z0-9_.@-]+$/.test(unitName)
    ? command('systemctl', ['show', unitName, '--property=InvocationID', '--value'])
    : null;
  const hostControlGroup = unitName && /^[a-zA-Z0-9_.@-]+$/.test(unitName)
    ? command('systemctl', ['show', unitName, '--property=ControlGroup', '--value'])
    : null;
  const unitIdentityValid = Boolean(
    invocationId && unitInvocationId === invocationId &&
    hostControlGroup && /^\/system\.slice\/vps-sandboxctl-[a-z]+-[0-9]+\.service$/.test(hostControlGroup)
  );
  const sandboxUid = command('id', ['-u', RUNTIME_USER]);
  const workloadSlice = 'vps-sandbox-workloads.slice';
  const workloadControlGroup = command('systemctl', ['--user', 'show', workloadSlice, '--property=ControlGroup', '--value']);
  const workloadActiveState = command('systemctl', ['--user', 'show', workloadSlice, '--property=ActiveState', '--value']);
  const expectedWorkloadControlGroup = sandboxUid
    ? `/user.slice/user-${sandboxUid}.slice/user@${sandboxUid}.service/vps.slice/vps-sandbox.slice/${workloadSlice}`
    : null;
  const workloadCgroup = workloadControlGroup && workloadControlGroup === expectedWorkloadControlGroup
    ? `/sys/fs/cgroup${workloadControlGroup}` : null;
  const requiredControllers = ['cpu', 'memory', 'pids'];
  const workloadControllers = workloadCgroup
    ? read(`${workloadCgroup}/cgroup.controllers`)?.split(/\s+/).filter(Boolean) ?? [] : [];
  const userManagerCgroup = sandboxUid
    ? `/sys/fs/cgroup/user.slice/user-${sandboxUid}.slice/user@${sandboxUid}.service` : null;
  const userManagerControllers = userManagerCgroup
    ? (read(`${userManagerCgroup}/cgroup.subtree_control`) ?? '').split(/\s+/).filter(Boolean) : [];
  const workloadChildControllers = workloadCgroup
    ? (read(`${workloadCgroup}/cgroup.subtree_control`) ?? '').split(/\s+/).filter(Boolean) : [];
  const managerDelegatesControllers = requiredControllers.every((controller) => userManagerControllers.includes(controller));
  const workloadDelegatesControllers = requiredControllers.every((controller) => workloadChildControllers.includes(controller));
  const effectiveCpuMax = workloadCgroup ? read(`${workloadCgroup}/cpu.max`) : null;
  const effectiveMemoryMax = workloadCgroup ? read(`${workloadCgroup}/memory.max`) : null;
  const effectivePidsMax = workloadCgroup ? read(`${workloadCgroup}/pids.max`) : null;
  const cpuValues = effectiveCpuMax?.split(/\s+/).map(Number) ?? [];
  const finiteCpuLimit = cpuValues.length === 2 && cpuValues.every((value) => Number.isSafeInteger(value) && value > 0);
  const finiteMemoryLimit = Boolean(effectiveMemoryMax && /^\d+$/.test(effectiveMemoryMax) && BigInt(effectiveMemoryMax) > 0n);
  const finitePidsLimit = Boolean(effectivePidsMax && /^\d+$/.test(effectivePidsMax) && Number(effectivePidsMax) > 0);
  const workloadSliceReady = workloadActiveState === 'active' && Boolean(workloadCgroup)
    && requiredControllers.every((controller) => workloadControllers.includes(controller))
    && managerDelegatesControllers && workloadDelegatesControllers && finiteCpuLimit && finiteMemoryLimit && finitePidsLimit;
  const cgroupDelegation = unitIdentityValid && workloadSliceReady;

  return {
    platform: process.platform,
    executionUser,
    cgroup: command('stat', ['-fc', '%T', '/sys/fs/cgroup']),
    cgroupDelegation,
    cgroupDelegationDetail: `diagnostic unit=${hostControlGroup ?? 'unavailable'}; unit identity valid=${unitIdentityValid}; workload slice=${workloadControlGroup ?? 'unavailable'}; active=${workloadActiveState}; controllers=${workloadControllers.join(' ') || 'unavailable'}; user-manager delegation=${managerDelegatesControllers}; workload child controllers=${workloadDelegatesControllers}; cpu.max=${effectiveCpuMax ?? 'unavailable'}; memory.max=${effectiveMemoryMax ?? 'unavailable'}; pids.max=${effectivePidsMax ?? 'unavailable'}`,
    userNamespace: userns.ok,
    userNamespaceDetail: userns.detail,
    subuid,
    subgid,
    newuidmap: has('newuidmap'),
    newgidmap: has('newgidmap'),
    slirp4netns: has('slirp4netns'),
    pasta: has('pasta'),
    fuseOverlayfs: has('fuse-overlayfs'),
    podman: Boolean(podmanVersion),
    podmanVersion,
    seccompProfile,
    seccompProfileDetail: `${seccompProfilePath} ${seccompProfile ? 'is readable' : 'is missing or unreadable'}`,
    noNewPrivileges,
    capSetuid,
    capSetgid,
    storageWritable,
    storageDetail,
    memoryBytes: os.freemem(),
    diskAvailableBytes,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = evaluateSnapshot(collectSnapshot());
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Rootless runtime preflight: ${report.ready ? 'READY' : 'BLOCKED'}`);
    for (const check of report.checks) console.log(`${check.status.toUpperCase().padEnd(7)} ${check.id}: ${check.detail}`);
  }
  if (!report.ready) process.exitCode = 1;
}
