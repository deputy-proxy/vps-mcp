#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash $0" >&2; exit 2; }
rm -f /etc/vps-mcp/admin-execution.disabled
systemctl enable --now vps-mcp-admin-broker.socket
systemctl is-active --quiet vps-mcp-admin-broker.socket
echo "Privileged MCP execution enabled."
