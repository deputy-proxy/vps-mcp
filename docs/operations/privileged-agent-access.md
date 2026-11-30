# Privileged agent administration

## Design

The public `vps-mcp.service` continues to run as the unprivileged `vps-mcp` account with its existing `NoNewPrivileges=true`, empty capability bounding set and filesystem restrictions. It is not granted sudo and is not changed to run as root.

Root-equivalent host administration is provided by a separate root-owned, systemd socket-activated process:

- Socket: `/run/vps-mcp-admin.sock`, owner `root:vps-mcp-admin`, mode `0660`. This is a dedicated group containing only the `vps-mcp` service account, not the broader existing `vps-mcp` group..
- Broker: `/usr/local/libexec/vps-mcp/vps-mcp-admin-broker.mjs`.
- Service: `vps-mcp-admin-broker.service`.
- Audit file: `/var/log/vps-mcp/admin-execution.jsonl`, owner `root:root`, mode `0600`.
- Emergency-disable marker: `/etc/vps-mcp/admin-execution.disabled`.

The broker deliberately has host-root semantics. It is not sandboxed with `ProtectSystem`, `ProtectHome`, an empty capability set, or a restricted syscall/address-family set because those would prevent legitimate host administration. Commands can alter or destroy any host resource available to root. The public MCP process remains unprivileged, but the broker is intentionally root-equivalent.

## MCP caller authorization

`admin.status` is available to authenticated MCP callers and reports the verified OAuth `clientId`, user `sub` (subject), and whether that exact identity is allowlisted. OAuth requires both client ID and subject to match because an OAuth client ID identifies the app, not the human user. Bearer-token mode reports `token-authenticated`. `admin.command.prepare` and `admin.command.execute` fail closed unless the exact client ID is present in `MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS`.

For AuthKit OAuth, this is a client-ID allowlist, not a fabricated `vps:admin` scope. The current CIMD/DCR configuration does not support assigning a custom administrative scope per client. Keep the allowlist narrow and only allowlist the intended ChatGPT connector client. In token mode, allowlisting `token-authenticated` grants privileged capability to every holder of the shared MCP bearer token. `MCP_AUTH_MODE=none` cannot authorize privileged administration.

## Command approval protocol

1. Call `admin.command.prepare` with the exact command, absolute working directory, timeout and output limit.
2. Show the complete returned command, working directory, timeout and request digest to the user.
3. Stop and wait for explicit approval in a separate conversation turn. A general request to work on the VPS is not approval for every future root command.
4. Only after that approval, call `admin.command.execute` with the returned token and `confirm: true`.

The broker binds a random 256-bit token to the exact command, working directory and authenticated requester identity, expires it after five minutes, and consumes it before execution. Tokens are single-use. The broker permits one privileged command at a time. This prevents request substitution and replay; **the broker cannot cryptographically prove that the separate conversational approval came from a human**. Approval is an agent/client interaction policy, not a cryptographic authorization factor. A hard human-in-the-loop guarantee against a compromised or noncompliant MCP client requires a separate approval service or out-of-band signed approval mechanism.

Commands run as UID 0 through `/bin/bash -lc` with a minimal environment, a caller-selected existing directory, a maximum 15-minute timeout and a maximum 1 MiB combined output. The broker terminates the command process group on timeout. Root commands may invoke services, modify packages, edit users, change firewall rules or reboot the host.

## Audit and limitations

The broker records prepare, execution and failure events, including timestamp, verified requester client ID and subject, command, working directory, request digest, duration, exit status, timeout/truncation flags and bounded stdout/stderr. Records are appended to a root-only JSONL file and emitted to the systemd journal. Log rotation retains 12 weekly rotations.

This is an operational audit trail, **not immutable or tamper-proof evidence against root**. A root command can alter the host, including the local audit file and journal. If the post-execution audit write fails, the tool reports `auditRecorded: false` alongside the command result rather than hiding the fact that the command already ran. Forward records to a separately administered remote logging system for stronger forensic guarantees. Avoid putting passwords, access tokens or other secrets directly in command arguments or output because they are recorded.

## Install / bootstrap

After the application release containing these tools is deployed:

1. Call `admin.status`. Copy the exact `callerClientId` value. The broker may not yet be installed; this is expected.
2. On the VPS, from the deployed repository checkout, run:

   ```bash
   sudo bash scripts/install-vps-mcp-admin.sh --client-id '<exact-callerClientId>' --subject '<exact-callerSubject>'
   ```

The installer requires root, creates the dedicated `vps-mcp-admin` group (refusing unexpected existing members), adds only `vps-mcp` to it, verifies systemd units and Node.js 22+, backs up `/etc/vps-mcp/vps-mcp.env`, adds the exact OAuth client ID and user subject to `MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS`, installs root-owned broker/unit files and a root-only audit log, restarts `vps-mcp.service` to load the allowlist, and activates the broker socket. It does not change the public MCP service's privilege or hardening settings. It restarts the public service so the new supplementary group is active. In bearer-token mode, use only `--client-id 'token-authenticated'` and omit `--subject`.


Verify with `admin.status`; it should report `installed: true`, `enabled: true` and `callerAuthorized: true`. Then prepare a harmless command such as `id` and explicitly approve it before executing. The result should report UID 0.

## Emergency disable and re-enable

Disable privileged execution immediately:

```bash
sudo bash scripts/disable-vps-mcp-admin.sh
```

This creates the root-owned disable marker and stops the broker service, killing any active command in its service cgroup. The socket remains available so `admin.status` can report `enabled: false`; all prepare/execute requests fail closed.

Re-enable only after investigating the cause:

```bash
sudo bash scripts/enable-vps-mcp-admin.sh
```

## Rollback / uninstall

```bash
sudo bash scripts/uninstall-vps-mcp-admin.sh
```

This disables and removes the broker socket/service, executable, logrotate rule and client allowlist entry, then restarts the public MCP service. It preserves `/var/log/vps-mcp/admin-execution.jsonl` and rotated logs. It does not alter the existing sandbox diagnostics broker or project data.
