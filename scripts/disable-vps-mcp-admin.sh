#!/usr/bin/env bash
set -Eeuo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash $0" >&2; exit 2; }
install -d -o root -g root -m 0755 /etc/vps-mcp
install -o root -g root -m 0600 /dev/null /etc/vps-mcp/admin-execution.disabled
systemctl stop vps-mcp-admin-broker.service 2>/dev/null || true
systemctl is-active --quiet vps-mcp-admin-broker.socket || { echo "Admin socket is not active; start it before relying on MCP status reporting" >&2; exit 1; }
echo "Privileged MCP execution disabled; active broker process and its command cgroup have been stopped."
