#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run as root: sudo bash $0 --environment development|production --client-id <exact-client-id> [--subject <exact-user-subject>]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
LIBEXEC=/usr/local/libexec/vps-mcp
SYSTEMD_DIR=/etc/systemd/system
ENV_FILE=/etc/vps-mcp/vps-mcp.env
BROKER_ENV_FILE=/etc/vps-mcp/admin-broker.env
CLIENT_IDS=()
SUBJECTS=()
ENVIRONMENT=""

while (($#)); do
  case "$1" in
    --client-id)
      (($# >= 2)) || { echo "--client-id requires a value" >&2; exit 2; }
      CLIENT_IDS+=("$2")
      shift 2
      ;;
    --environment)
      (($# >= 2)) || { echo "--environment requires development or production" >&2; exit 2; }
      ENVIRONMENT="$2"
      shift 2
      ;;
    --subject)
      (($# >= 2)) || { echo "--subject requires a value" >&2; exit 2; }
      SUBJECTS+=("$2")
      shift 2
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

[[ "$ENVIRONMENT" == "development" || "$ENVIRONMENT" == "production" ]] || { echo "--environment development|production is required" >&2; exit 2; }
((${#CLIENT_IDS[@]} == 1)) || { echo "Exactly one --client-id is required; use the exact value returned by admin.status" >&2; exit 2; }
for client_id in "${CLIENT_IDS[@]}"; do
  [[ "$client_id" =~ ^[A-Za-z0-9._:/@_+-]+$ ]] || { echo "Invalid client ID characters: ${client_id}" >&2; exit 2; }
done
if [[ "${CLIENT_IDS[0]}" == "token-authenticated" ]]; then
  ((${#SUBJECTS[@]} == 0)) || { echo "Do not pass --subject in bearer-token mode" >&2; exit 2; }
else
  ((${#SUBJECTS[@]} == 1)) || { echo "OAuth mode requires exactly one --subject copied from admin.status" >&2; exit 2; }
fi
for subject in "${SUBJECTS[@]}"; do
  [[ "$subject" =~ ^[A-Za-z0-9._:@_+-]+$ ]] || { echo "Invalid subject characters" >&2; exit 2; }
done

BROKER_SOURCE="${SCRIPT_DIR}/vps-mcp-admin-broker.mjs"
SOCKET_UNIT_SOURCE="${REPO_DIR}/systemd/vps-mcp-admin-broker.socket"
SERVICE_UNIT_SOURCE="${REPO_DIR}/systemd/vps-mcp-admin-broker.service"
LOGROTATE_SOURCE="${REPO_DIR}/systemd/vps-mcp-admin-broker.logrotate"
for file in "$BROKER_SOURCE" "$SOCKET_UNIT_SOURCE" "$SERVICE_UNIT_SOURCE" "$LOGROTATE_SOURCE"; do
  [[ -f "$file" ]] || { echo "Missing required source file: $file" >&2; exit 2; }
done
getent passwd vps-mcp >/dev/null || { echo "Missing vps-mcp account" >&2; exit 2; }
getent group vps-mcp >/dev/null || { echo "Missing vps-mcp group" >&2; exit 2; }
command -v systemd-analyze >/dev/null || { echo "systemd-analyze is required" >&2; exit 2; }
[[ -x /usr/bin/node ]] || { echo "/usr/bin/node is required" >&2; exit 2; }
/usr/bin/node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' || { echo "Node.js 22 or newer is required" >&2; exit 2; }
[[ -f "$ENV_FILE" ]] || { echo "Missing MCP environment file: $ENV_FILE" >&2; exit 2; }
systemd-analyze verify "$SOCKET_UNIT_SOURCE" "$SERVICE_UNIT_SOURCE"
systemctl is-active --quiet vps-mcp.service || { echo "vps-mcp.service must be active before installing the privileged broker" >&2; exit 2; }
command -v groupadd >/dev/null && command -v usermod >/dev/null || { echo "groupadd and usermod are required" >&2; exit 2; }
if getent group vps-mcp-admin >/dev/null; then
  ADMIN_GROUP_MEMBERS="$(getent group vps-mcp-admin | awk -F: '{print $4}')"
  [[ -z "$ADMIN_GROUP_MEMBERS" || "$ADMIN_GROUP_MEMBERS" == "vps-mcp" ]] || { echo "Existing vps-mcp-admin group has unexpected members: $ADMIN_GROUP_MEMBERS" >&2; exit 2; }
else
  groupadd --system vps-mcp-admin
fi
usermod -a -G vps-mcp-admin vps-mcp

# Back up and atomically update the MCP identity allowlists before activation.
ENV_BACKUP="${ENV_FILE}.pre-admin.$(date -u +%Y%m%dT%H%M%SZ)"
cp -a "$ENV_FILE" "$ENV_BACKUP"
CLIENT_ID_VALUE="${CLIENT_IDS[0]}"
SUBJECT_VALUE="${SUBJECTS[0]:-}"
ENV_TMP="$(mktemp "${ENV_FILE}.XXXXXX")"
trap 'rm -f "$ENV_TMP"' EXIT
awk '!/^MCP_ADMIN_ALLOWED_CLIENT_IDS=/ && !/^MCP_ADMIN_ALLOWED_SUBJECTS=/' "$ENV_FILE" > "$ENV_TMP"
printf '\nMCP_ADMIN_ALLOWED_CLIENT_IDS=%s\nMCP_ADMIN_ALLOWED_SUBJECTS=%s\n' "$CLIENT_ID_VALUE" "$SUBJECT_VALUE" >> "$ENV_TMP"
chown root:root "$ENV_TMP"
chmod 0600 "$ENV_TMP"
mv -f "$ENV_TMP" "$ENV_FILE"
trap - EXIT

install -d -o root -g root -m 0755 "$LIBEXEC"
install -o root -g root -m 0755 "$BROKER_SOURCE" "$LIBEXEC/vps-mcp-admin-broker.mjs"
install -o root -g root -m 0644 "$SOCKET_UNIT_SOURCE" "$SYSTEMD_DIR/vps-mcp-admin-broker.socket"
install -o root -g root -m 0644 "$SERVICE_UNIT_SOURCE" "$SYSTEMD_DIR/vps-mcp-admin-broker.service"
install -o root -g root -m 0644 "$LOGROTATE_SOURCE" /etc/logrotate.d/vps-mcp-admin-broker
install -d -o root -g root -m 0700 /var/log/vps-mcp
if [[ ! -e /var/log/vps-mcp/admin-execution.jsonl ]]; then
  install -o root -g root -m 0600 /dev/null /var/log/vps-mcp/admin-execution.jsonl
else
  chown root:root /var/log/vps-mcp/admin-execution.jsonl
  chmod 0600 /var/log/vps-mcp/admin-execution.jsonl
fi
install -d -o root -g root -m 0755 /etc/vps-mcp
BROKER_ENV_TMP="$(mktemp "${BROKER_ENV_FILE}.XXXXXX")"
trap 'rm -f "$BROKER_ENV_TMP"' EXIT
if [[ -f "$BROKER_ENV_FILE" ]]; then cp -a "$BROKER_ENV_FILE" "${BROKER_ENV_FILE}.pre-admin.$(date -u +%Y%m%dT%H%M%SZ)"; fi
echo "VPS_MCP_ENVIRONMENT=$ENVIRONMENT" > "$BROKER_ENV_TMP"
chown root:root "$BROKER_ENV_TMP"
chmod 0600 "$BROKER_ENV_TMP"
mv -f "$BROKER_ENV_TMP" "$BROKER_ENV_FILE"
trap - EXIT
chown root:root "$BROKER_ENV_FILE"
chmod 0600 "$BROKER_ENV_FILE"
systemctl daemon-reload
systemctl restart vps-mcp.service
systemctl enable --now vps-mcp-admin-broker.socket
# Reload the already-running socket-activated process so it uses the new binary and environment.
systemctl restart vps-mcp-admin-broker.service
systemctl is-active --quiet vps-mcp.service
systemctl is-active --quiet vps-mcp-admin-broker.socket
systemctl is-active --quiet vps-mcp-admin-broker.service

printf 'Installed root-owned VPS MCP admin broker.\n'
printf 'Allowed MCP client ID: %s\n' "$CLIENT_ID_VALUE"
printf 'Allowed MCP subject: %s\n' "${SUBJECT_VALUE:-not used in bearer-token mode}"
printf 'Broker socket: /run/vps-mcp-admin.sock (root:vps-mcp-admin 0660)\n'
printf 'Audit log: /var/log/vps-mcp/admin-execution.jsonl (root-only)\n'
printf 'Emergency disable: sudo bash %s/disable-vps-mcp-admin.sh\n' "$SCRIPT_DIR"
printf 'Environment backup: %s\n' "$ENV_BACKUP"
if [[ -e /etc/vps-mcp/admin-execution.disabled ]]; then printf 'Broker remains emergency-disabled; use enable-vps-mcp-admin.sh to re-enable explicitly.\n'; else printf 'Broker is enabled.\n'; fi
printf 'The public vps-mcp.service remains unprivileged.\n'
