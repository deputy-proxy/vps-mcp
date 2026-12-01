#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash $0" >&2; exit 2; }
ENV_FILE=/etc/vps-mcp/vps-mcp.env
rm -f /etc/vps-mcp/admin-broker.env
systemctl disable --now vps-mcp-admin-broker.socket 2>/dev/null || true
systemctl stop vps-mcp-admin-broker.service 2>/dev/null || true
rm -f /etc/systemd/system/vps-mcp-admin-broker.socket /etc/systemd/system/vps-mcp-admin-broker.service
rm -f /usr/local/libexec/vps-mcp/vps-mcp-admin-broker.mjs /etc/logrotate.d/vps-mcp-admin-broker /etc/vps-mcp/admin-execution.disabled
if [[ -f "$ENV_FILE" ]]; then
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  awk '!/^MCP_ADMIN_ALLOWED_CLIENT_IDS=/ && !/^MCP_ADMIN_ALLOWED_SUBJECTS=/' "$ENV_FILE" > "$tmp"
  chown --reference="$ENV_FILE" "$tmp"
  chmod --reference="$ENV_FILE" "$tmp"
  mv -f "$tmp" "$ENV_FILE"
fi
if getent group vps-mcp-admin >/dev/null; then
  gpasswd -d vps-mcp vps-mcp-admin >/dev/null 2>&1 || true
  remaining_members="$(getent group vps-mcp-admin | awk -F: '{print $4}')"
  if [[ -z "$remaining_members" ]]; then groupdel vps-mcp-admin; else echo "Preserving vps-mcp-admin group because it still has members: $remaining_members"; fi
fi
systemctl daemon-reload
systemctl restart vps-mcp.service
systemctl reset-failed vps-mcp-admin-broker.service 2>/dev/null || true
echo "Privileged MCP broker removed. Existing MCP data and audit log were preserved."
