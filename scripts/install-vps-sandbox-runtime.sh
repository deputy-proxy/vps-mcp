#!/usr/bin/env bash
set -Eeuo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run as root: sudo bash scripts/install-vps-sandbox-runtime.sh" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
LIBEXEC=/usr/local/libexec/vps-mcp
SYSTEMD_DIR=/etc/systemd/system
ENV_DIR=/etc/vps-sandbox
QUOTA_SOCKET_SOURCE="$REPO_DIR/systemd/vps-sandbox-quota-broker.socket"
QUOTA_SERVICE_SOURCE="$REPO_DIR/systemd/vps-sandbox-quota-broker.service"
QUOTA_SOCKET="$SYSTEMD_DIR/vps-sandbox-quota-broker.socket"
QUOTA_SERVICE="$SYSTEMD_DIR/vps-sandbox-quota-broker.service"
QUOTA_SERVICE_DROPIN_DIR="${QUOTA_SERVICE}.d"
QUOTA_DEVICE_ALLOW=()
declare -A SEEN_QUOTA_DEVICES=()
PROJECT_ENV_ROOT=/var/lib/vps-mcp/project-environments
PROJECT_ENV_OWNER=vps-mcp
PROJECT_ENV_ROOTS=()
UID_VALUE="$(id -u vps-sandbox)"
RUNTIME_ENV="${ENV_DIR}/runtime.env"
RUNTIME_SERVICE_DROPIN_DIR="${SYSTEMD_DIR}/vps-sandbox-runtime.service.d"

getent passwd vps-sandbox >/dev/null || { echo "Missing vps-sandbox account; provision rootless Podman first." >&2; exit 2; }
getent group vps-mcp >/dev/null || { echo "Missing vps-mcp group." >&2; exit 2; }
loginctl enable-linger vps-sandbox
systemctl start "user@${UID_VALUE}.service"
if [[ -f "${RUNTIME_ENV}" ]]; then
  configured_root="$(sed -n 's/^VPS_SANDBOX_PROJECT_ENV_ROOT=//p' "${RUNTIME_ENV}" | tail -n 1)"
  configured_owner="$(sed -n 's/^VPS_SANDBOX_PROJECT_ENV_OWNER=//p' "${RUNTIME_ENV}" | tail -n 1)"
  configured_roots_json="$(sed -n 's/^VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON=//p' "${RUNTIME_ENV}" | tail -n 1)"
  if [[ "${configured_roots_json}" == '"'*'"' ]]; then
    configured_roots_json="$(ROOTS_VALUE="${configured_roots_json}" node --input-type=module -e '
      const raw = process.env.ROOTS_VALUE;
      let value;
      try { value = JSON.parse(raw); } catch { process.exit(2); }
      if (typeof value !== "string") process.exit(2);
      process.stdout.write(value);
    ')" || { echo "VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON has invalid EnvironmentFile quoting." >&2; exit 2; }
  fi
  [[ -z "${configured_root}" ]] || PROJECT_ENV_ROOT="${configured_root}"
  [[ -z "${configured_owner}" ]] || PROJECT_ENV_OWNER="${configured_owner}"
  [[ -z "${configured_roots_json}" ]] || export VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON="${configured_roots_json}"
fi
if [[ -n "${VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON:-}" ]]; then
  ROOT_CONFIG="$(node --input-type=module -e '
    import path from "node:path";
    let roots;
    try { roots = JSON.parse(process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON); } catch { process.exit(2); }
    if (!Array.isArray(roots) || roots.length < 1 || roots.length > 8) process.exit(2);
    const seen = new Set();
    for (const entry of roots) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.root !== "string" ||
          !path.isAbsolute(entry.root) || path.resolve(entry.root) !== entry.root || entry.root.includes(",") ||
          typeof entry.owner !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(entry.owner) || seen.has(entry.root)) process.exit(2);
      seen.add(entry.root);
      process.stdout.write(entry.root + "\t" + entry.owner + "\n");
    }
  ' )" || { echo "VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON is invalid." >&2; exit 2; }
  while IFS=$'\t' read -r configured_root configured_owner; do
    [[ -n "${configured_root}" && -n "${configured_owner}" ]] || { echo "Invalid project environment root entry." >&2; exit 2; }
    getent passwd "${configured_owner}" >/dev/null || { echo "Missing project environment owner account: ${configured_owner}." >&2; exit 2; }
    install -d -o "${configured_owner}" -g "${configured_owner}" -m 0700 "${configured_root}"
    # The runtime scans every configured root to resolve a project runtime.env.
    # Grant execute-only traversal; never grant directory listing or file access
    # at the root itself. install -d reapplies mode 0700 and would otherwise
    # reduce the ACL mask to --- on every installer run.
    setfacl -m u:vps-sandbox:--x,m::--x "${configured_root}"
    PROJECT_ENV_ROOTS+=("${configured_root}")
  done <<< "${ROOT_CONFIG}"
else
  [[ "${PROJECT_ENV_ROOT}" == /* && "${PROJECT_ENV_ROOT}" != *','* ]] || { echo "VPS_SANDBOX_PROJECT_ENV_ROOT must be an absolute path without commas." >&2; exit 2; }
  [[ "${PROJECT_ENV_OWNER}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "VPS_SANDBOX_PROJECT_ENV_OWNER is invalid." >&2; exit 2; }
  getent passwd "${PROJECT_ENV_OWNER}" >/dev/null || { echo "Missing project environment owner account: ${PROJECT_ENV_OWNER}." >&2; exit 2; }
  install -d -o "${PROJECT_ENV_OWNER}" -g "${PROJECT_ENV_OWNER}" -m 0700 "${PROJECT_ENV_ROOT}"
  setfacl -m u:vps-sandbox:--x,m::--x "${PROJECT_ENV_ROOT}"
  PROJECT_ENV_ROOTS+=("${PROJECT_ENV_ROOT}")
fi
[[ -d "/run/user/${UID_VALUE}" ]] || { echo "Missing /run/user/${UID_VALUE}; enable lingering and the vps-sandbox user manager first." >&2; exit 2; }
[[ -S "/run/user/${UID_VALUE}/bus" ]] || { echo "Missing vps-sandbox user D-Bus socket." >&2; exit 2; }
command -v systemd-analyze >/dev/null || { echo "systemd-analyze is required." >&2; exit 2; }
command -v setfacl >/dev/null || { echo "The acl package (setfacl) is required for per-worktree runtime access." >&2; exit 2; }
command -v find >/dev/null || { echo "find is required for inherited worktree ACLs." >&2; exit 2; }

# Resolve the block devices backing approved workspace roots. The quota broker
# uses DevicePolicy=closed and receives access only to these devices.
for workspace_root in /var/lib/vps-mcp/task-workspaces/worktrees /var/lib/vps-mcp-development/task-workspaces/worktrees /srv/vps-mcp-workspaces "${PROJECT_ENV_ROOTS[@]}"; do
  [[ -d "$workspace_root" ]] || continue

  source_device="$(findmnt -n -o SOURCE -T "$workspace_root")"
  [[ "$source_device" == /dev/* && -b "$source_device" ]] || {
    echo "Cannot safely resolve a block device for workspace root: $workspace_root ($source_device)" >&2
    exit 2
  }

  device="$(readlink -f -- "$source_device")"
  [[ -b "$device" ]] || {
    echo "Workspace backing device is not a block device: $device" >&2
    exit 2
  }

  if [[ -z "${SEEN_QUOTA_DEVICES[$device]+x}" ]]; then
    SEEN_QUOTA_DEVICES["$device"]=1
    QUOTA_DEVICE_ALLOW+=("$device")
  fi
done

((${#QUOTA_DEVICE_ALLOW[@]} > 0)) || {
  echo "No approved workspace root has a resolvable block device." >&2
  exit 2
}

systemd-analyze verify "$REPO_DIR/systemd/vps-sandbox-runtime.socket" "$REPO_DIR/systemd/vps-sandbox-runtime.service" "$REPO_DIR/systemd/vps-sandbox-project-service-recovery.service" "$QUOTA_SOCKET_SOURCE" "$QUOTA_SERVICE_SOURCE"
install -d -o root -g root -m 0755 "${LIBEXEC}" "${ENV_DIR}"
install -d -o root -g vps-sandbox -m 0750 /var/lib/vps-sandbox-mounts
install -o root -g root -m 0755 "${SCRIPT_DIR}/vps-sandbox-runtime.mjs" "${LIBEXEC}/vps-sandbox-runtime.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/project-pod.mjs" "${LIBEXEC}/project-pod.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/project-dependency.mjs" "${LIBEXEC}/project-dependency.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/shared-project-services.mjs" "${LIBEXEC}/shared-project-services.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/project-backup.mjs" "${LIBEXEC}/project-backup.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/executions.mjs" "${LIBEXEC}/executions.mjs"
install -o root -g root -m 0644 "${SCRIPT_DIR}/secret-redaction.mjs" "${LIBEXEC}/secret-redaction.mjs"
install -o root -g root -m 0644 "$SCRIPT_DIR/resource-governance.mjs" "$LIBEXEC/resource-governance.mjs"
install -o root -g root -m 0755 "$SCRIPT_DIR/vps-sandbox-quota-helper.mjs" "$LIBEXEC/vps-sandbox-quota-helper.mjs"
install -o root -g root -m 0755 "$SCRIPT_DIR/vps-sandbox-quota-broker.mjs" "$LIBEXEC/vps-sandbox-quota-broker.mjs"
install -o root -g root -m 0755 "$SCRIPT_DIR/recover-project-services.mjs" "$LIBEXEC/recover-project-services.mjs"

if [[ ! -e "${RUNTIME_ENV}" ]]; then
  umask 027
  cat > "${RUNTIME_ENV}" <<ENV
XDG_RUNTIME_DIR=/run/user/${UID_VALUE}
DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${UID_VALUE}/bus
VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS=
VPS_SANDBOX_ALLOWED_IMAGES=
VPS_SANDBOX_PROJECT_ENV_ROOT=${PROJECT_ENV_ROOT}
VPS_SANDBOX_PROJECT_ENV_OWNER=${PROJECT_ENV_OWNER}
# Resource governance defaults. Blank CPU/memory values use conservative host-derived limits.
VPS_SANDBOX_GLOBAL_CPU_MILLI=
VPS_SANDBOX_GLOBAL_MEMORY_MIB=
VPS_SANDBOX_GLOBAL_PIDS=2048
VPS_SANDBOX_GLOBAL_DISK_MIB=153600
VPS_SANDBOX_MAX_ACTIVE_TASKS=8
VPS_SANDBOX_REPOSITORY_CPU_MILLI=
VPS_SANDBOX_REPOSITORY_MEMORY_MIB=
VPS_SANDBOX_REPOSITORY_PIDS=
VPS_SANDBOX_REPOSITORY_DISK_MIB=102400
VPS_SANDBOX_DISK_WARNING_BYTES=16106127360
VPS_SANDBOX_DISK_RESERVE_BYTES=5368709120
VPS_SANDBOX_TASK_RETENTION_MS=604800000
VPS_SANDBOX_LOCK_TIMEOUT_MS=180000
VPS_SANDBOX_STALE_LOCK_MS=60000
VPS_SANDBOX_TEMP_FILE_RETENTION_MS=600000
# Cleanup is opt-in. Review retention and enable manually after rollout acceptance.
VPS_SANDBOX_CLEANUP_ENABLED=false
ENV
  chown root:vps-sandbox "${RUNTIME_ENV}"
  chmod 0640 "${RUNTIME_ENV}"
else
  echo "Preserving existing ${RUNTIME_ENV}; inspect its D-Bus and workspace-root values manually."
fi

# The development MCP has its own registered worktree root. Add it only when
# task workspace mounting is already explicitly enabled; never enable an empty
# allowlist or accept arbitrary paths from the environment file.
CURRENT_WORKSPACE_ROOTS="$(sed -n 's/^VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS=//p' "${RUNTIME_ENV}" | tail -n 1)"
if [[ -n "${CURRENT_WORKSPACE_ROOTS}" ]]; then
  IFS=, read -r -a CONFIGURED_WORKSPACE_ROOTS <<< "${CURRENT_WORKSPACE_ROOTS}"
  for configured_workspace_root in "${CONFIGURED_WORKSPACE_ROOTS[@]}"; do
    case "${configured_workspace_root}" in
      /var/lib/vps-mcp/task-workspaces/worktrees|/var/lib/vps-mcp-development/task-workspaces/worktrees|/srv/vps-mcp-workspaces) ;;
      *) echo "Unsupported VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS entry: ${configured_workspace_root}" >&2; exit 2 ;;
    esac
  done
  case ",${CURRENT_WORKSPACE_ROOTS}," in
    *,/var/lib/vps-mcp-development/task-workspaces/worktrees,*) ;;
    *)
      UPDATED_WORKSPACE_ROOTS="${CURRENT_WORKSPACE_ROOTS},/var/lib/vps-mcp-development/task-workspaces/worktrees"
      RUNTIME_ENV_TMP="$(mktemp "${RUNTIME_ENV}.XXXXXX")"
      awk '!/^VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS=/' "${RUNTIME_ENV}" > "${RUNTIME_ENV_TMP}"
      printf 'VPS_SANDBOX_ALLOWED_WORKSPACE_ROOTS=%s\n' "${UPDATED_WORKSPACE_ROOTS}" >> "${RUNTIME_ENV_TMP}"
      chown root:vps-sandbox "${RUNTIME_ENV_TMP}"
      chmod 0640 "${RUNTIME_ENV_TMP}"
      mv -f "${RUNTIME_ENV_TMP}" "${RUNTIME_ENV}"
      ;;
  esac
fi

# Keep the host image allowlist in sync with the immutable images approved by
# the checked-in project dependency policy. Preserve other valid, explicitly
# configured task images; discard malformed digest entries that runtime policy
# would reject anyway.
APPROVED_PROJECT_IMAGES="$(REPO_DIR="${REPO_DIR}" /usr/bin/node --input-type=module -e '
  import path from "node:path";
  import { pathToFileURL } from "node:url";
  const policy = await import(pathToFileURL(path.join(process.env.REPO_DIR, "scripts/project-dependency.mjs")));
  const images = [...new Set([...policy.APPROVED_PROJECT_SERVICE_IMAGES, ...policy.APPROVED_PROJECT_DEPENDENCY_IMAGES])];
  if (images.some((image) => !/^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/i.test(image))) process.exit(2);
  process.stdout.write(images.join(","));
')"
CURRENT_ALLOWED_IMAGES="$(sed -n 's/^VPS_SANDBOX_ALLOWED_IMAGES=//p' "${RUNTIME_ENV}" | tail -n 1)"
IFS=, read -r -a CONFIGURED_IMAGES <<< "${CURRENT_ALLOWED_IMAGES}"
UPDATED_ALLOWED_IMAGES=""
append_allowed_image() {
  local candidate="$1"
  [[ "${candidate}" =~ ^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$ ]] || return 0
  case ",${UPDATED_ALLOWED_IMAGES}," in
    *,"${candidate}",*) ;;
    *) UPDATED_ALLOWED_IMAGES="${UPDATED_ALLOWED_IMAGES:+${UPDATED_ALLOWED_IMAGES},}${candidate}" ;;
  esac
}
for configured_image in "${CONFIGURED_IMAGES[@]}"; do append_allowed_image "${configured_image}"; done
IFS=, read -r -a APPROVED_IMAGES <<< "${APPROVED_PROJECT_IMAGES}"
for approved_image in "${APPROVED_IMAGES[@]}"; do append_allowed_image "${approved_image}"; done
if [[ "${UPDATED_ALLOWED_IMAGES}" != "${CURRENT_ALLOWED_IMAGES}" ]]; then
  RUNTIME_ENV_TMP="$(mktemp "${RUNTIME_ENV}.XXXXXX")"
  awk '!/^VPS_SANDBOX_ALLOWED_IMAGES=/' "${RUNTIME_ENV}" > "${RUNTIME_ENV_TMP}"
  printf 'VPS_SANDBOX_ALLOWED_IMAGES=%s\n' "${UPDATED_ALLOWED_IMAGES}" >> "${RUNTIME_ENV_TMP}"
  chown root:vps-sandbox "${RUNTIME_ENV_TMP}"
  chmod 0640 "${RUNTIME_ENV_TMP}"
  mv -f "${RUNTIME_ENV_TMP}" "${RUNTIME_ENV}"
fi

# Rootless Podman uses the systemd cgroup manager beneath the delegated user manager.
# The dedicated workload slice is the stable parent for all managed containers
# and pods, with its own ceilings nested beneath the VPS aggregate limit.
read_runtime_setting() {
  local key="$1" value
  value="$(sed -n "s/^${key}=//p" "${RUNTIME_ENV}" | tail -n 1)"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "$value"
}
read -r CPU_COUNT TOTAL_MEMORY_MIB < <(node --input-type=module -e 'import os from "node:os"; process.stdout.write(`${os.cpus().length} ${Math.floor(os.totalmem() / 1024 ** 2)}\n`);')
GLOBAL_CPU_MILLI="$(read_runtime_setting VPS_SANDBOX_GLOBAL_CPU_MILLI)"
GLOBAL_MEMORY_MIB="$(read_runtime_setting VPS_SANDBOX_GLOBAL_MEMORY_MIB)"
GLOBAL_PIDS="$(read_runtime_setting VPS_SANDBOX_GLOBAL_PIDS)"
[[ -n "$GLOBAL_CPU_MILLI" ]] || GLOBAL_CPU_MILLI="$((CPU_COUNT * 700))"
[[ -n "$GLOBAL_MEMORY_MIB" ]] || GLOBAL_MEMORY_MIB="$((TOTAL_MEMORY_MIB * 70 / 100))"
(( GLOBAL_MEMORY_MIB >= 128 )) || GLOBAL_MEMORY_MIB=128
[[ -n "$GLOBAL_PIDS" ]] || GLOBAL_PIDS=2048
for setting in GLOBAL_CPU_MILLI GLOBAL_MEMORY_MIB GLOBAL_PIDS; do
  value="${!setting}"
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || { echo "Invalid VPS_SANDBOX_${setting}: expected a positive integer." >&2; exit 2; }
done
CPU_QUOTA="$(awk -v milli="$GLOBAL_CPU_MILLI" 'BEGIN { printf "%g", milli / 10 }')%"
USER_UNIT_DIR="/var/lib/vps-sandbox/.config/systemd/user"
install -d -o root -g root -m 0755 "$USER_UNIT_DIR"
slice_tmp_dir="$(mktemp -d)"
vps_slice_tmp="${slice_tmp_dir}/vps.slice"
workload_slice_tmp="${slice_tmp_dir}/vps-sandbox-workloads.slice"
sed \
  -e "s/@@CPU_QUOTA@@/${CPU_QUOTA}/g" \
  -e "s/@@MEMORY_MAX@@/${GLOBAL_MEMORY_MIB}M/g" \
  -e "s/@@GLOBAL_PIDS@@/${GLOBAL_PIDS}/g" \
  "$REPO_DIR/systemd/user/vps.slice.in" > "$vps_slice_tmp"
sed \
  -e "s/@@CPU_QUOTA@@/${CPU_QUOTA}/g" \
  -e "s/@@MEMORY_MAX@@/${GLOBAL_MEMORY_MIB}M/g" \
  -e "s/@@GLOBAL_PIDS@@/${GLOBAL_PIDS}/g" \
  "$REPO_DIR/systemd/user/vps-sandbox-workloads.slice.in" > "$workload_slice_tmp"
systemd-analyze verify "$vps_slice_tmp" "$REPO_DIR/systemd/user/vps-sandbox.slice" "$workload_slice_tmp"
install -o root -g root -m 0644 "$vps_slice_tmp" "$USER_UNIT_DIR/vps.slice"
install -o root -g root -m 0644 "$REPO_DIR/systemd/user/vps-sandbox.slice" "$USER_UNIT_DIR/vps-sandbox.slice"
install -o root -g root -m 0644 "$workload_slice_tmp" "$USER_UNIT_DIR/vps-sandbox-workloads.slice"
rm -rf "$slice_tmp_dir"
install -d -o root -g root -m 0755 "$USER_UNIT_DIR/default.target.wants"
ln -sfn ../vps-sandbox-workloads.slice "$USER_UNIT_DIR/default.target.wants/vps-sandbox-workloads.slice"
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user daemon-reload
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user set-property --runtime vps.slice CPUWeight=100 "CPUQuota=${CPU_QUOTA}" "MemoryMax=${GLOBAL_MEMORY_MIB}M" "TasksMax=${GLOBAL_PIDS}"
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user set-property --runtime vps-sandbox.slice CPUWeight=100
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user set-property --runtime vps-sandbox-workloads.slice "CPUQuota=${CPU_QUOTA}" "MemoryMax=${GLOBAL_MEMORY_MIB}M" "TasksMax=${GLOBAL_PIDS}"
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user start vps.slice
sudo -u vps-sandbox -H env HOME=/var/lib/vps-sandbox XDG_RUNTIME_DIR="/run/user/${UID_VALUE}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${UID_VALUE}/bus" systemctl --user start vps-sandbox-workloads.slice
printf 'Dedicated workload slice: CPU=%s, memory=%s MiB, PIDs=%s\n' "$GLOBAL_CPU_MILLI" "$GLOBAL_MEMORY_MIB" "$GLOBAL_PIDS"

install -o root -g root -m 0644 "$REPO_DIR/systemd/vps-sandbox-runtime.socket" "$SYSTEMD_DIR/vps-sandbox-runtime.socket"
install -o root -g root -m 0644 "$QUOTA_SOCKET_SOURCE" "$QUOTA_SOCKET"
install -o root -g root -m 0644 "$QUOTA_SERVICE_SOURCE" "$QUOTA_SERVICE"

install -d -o root -g root -m 0755 "$QUOTA_SERVICE_DROPIN_DIR"
dropin_tmp="$(mktemp)"
{
  printf '[Service]\n'
  for device in "${QUOTA_DEVICE_ALLOW[@]}"; do
    printf 'DeviceAllow=%s rw\n' "$device"
  done
} > "$dropin_tmp"
install -o root -g root -m 0644 "$dropin_tmp" "$QUOTA_SERVICE_DROPIN_DIR/device-access.conf"
rm -f "$dropin_tmp"
install -o root -g root -m 0644 "${REPO_DIR}/systemd/vps-sandbox-runtime.service" "${SYSTEMD_DIR}/vps-sandbox-runtime.service"
install -o root -g root -m 0644 "${REPO_DIR}/systemd/vps-sandbox-project-service-recovery.service" "${SYSTEMD_DIR}/vps-sandbox-project-service-recovery.service"

# Podman needs its per-user runtime directory writable inside the service sandbox.
install -d -o root -g root -m 0755 "${RUNTIME_SERVICE_DROPIN_DIR}"
runtime_dropin_tmp="$(mktemp)"
printf '[Service]\nReadWritePaths=/run/user/%s\n' "${UID_VALUE}" > "$runtime_dropin_tmp"
install -o root -g root -m 0644 "$runtime_dropin_tmp" "${RUNTIME_SERVICE_DROPIN_DIR}/runtime-directory.conf"
rm -f "$runtime_dropin_tmp"
systemctl stop vps-sandbox-runtime.socket vps-sandbox-runtime.service vps-sandbox-quota-broker.socket vps-sandbox-quota-broker.service 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now vps-sandbox-runtime.socket vps-sandbox-quota-broker.socket
systemctl enable --now vps-sandbox-project-service-recovery.service
systemctl is-active --quiet vps-sandbox-quota-broker.socket
systemctl is-active --quiet vps-sandbox-runtime.socket
printf 'Installed rootless workload runtime agent.\n'
printf 'Socket: /run/vps-sandbox-runtime.sock (vps-sandbox:vps-mcp 0660)\n'
printf 'Agent: vps-sandbox, bounded capability set, delegated CPU/memory/PID cgroups.\n'
printf 'No public vps-mcp.service settings were changed.\n'
printf 'Workload creation remains unavailable until the workspace mount roots and live acceptance are approved.\n'
