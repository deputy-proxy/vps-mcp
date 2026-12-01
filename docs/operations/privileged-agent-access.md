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

`admin.status` is available to authenticated MCP callers and reports the verified OAuth `clientId`, user `sub` (subject), and whether that exact identity is allowlisted. OAuth requires both client ID and subject to match because an OAuth client ID identifies the app, not the human user. Bearer-token mode reports `token-authenticated`. `admin.command.*` and `admin.task.*` fail closed unless the exact client ID is present in `MCP_ADMIN_ALLOWED_CLIENT_IDS` and, for OAuth, the subject is present in `MCP_ADMIN_ALLOWED_SUBJECTS`.

For AuthKit OAuth, this is a client-ID allowlist, not a fabricated `vps:admin` scope. The current CIMD/DCR configuration does not support assigning a custom administrative scope per client. Keep the allowlist narrow and only allowlist the intended ChatGPT connector client. In token mode, allowlisting `token-authenticated` grants privileged capability to every holder of the shared MCP bearer token. `MCP_AUTH_MODE=none` cannot authorize privileged administration.

## Task-scoped authorization protocol

The preferred workflow is a single explicit approval for a bounded task, rather than a confirmation for every shell command:

1. Define a task ID, a human-readable scope, the target environment (`development` or `production`), an expiry (60 seconds to 24 hours), and the complete command manifest.
2. Show the user the entire manifest, including every exact command, working directory, timeout, output ceiling and maximum execution count. Obtain explicit approval before calling `admin.task.authorize`.
3. The broker binds the grant to the authenticated client ID and OAuth subject, the broker's independently configured environment, the task ID, and the exact manifest. The grant is random, expires automatically and is limited to 64 manifest entries.
4. Execute only by manifest index through `admin.task.execute`. The caller cannot supply or alter command text, arguments, working directory or limits at execution time.
5. Revoke early with `admin.task.revoke`. All grants are also revoked when the broker process restarts. A grant is consumed after all manifest execution allowances are used.

The broker rejects a grant whose requested environment differs from `VPS_MCP_ENVIRONMENT` loaded from the root-only `/etc/vps-mcp/admin-broker.env`. Development grants therefore cannot be replayed on a production broker. The human-readable scope is audit metadata; the enforceable boundary is the exact command manifest, host environment, authenticated identity, expiry and per-command execution limits. A manifest entry is still a root command, so the complete command list must be reviewed before approval. Legacy `admin.command.prepare` / `admin.command.execute` remain available for one-off commands.

As with the legacy flow, the broker cannot cryptographically prove that conversational approval came from a human. The task authorization tool is the explicit approval point in the MCP client workflow, not an out-of-band cryptographic approval service. A hard guarantee against a compromised or noncompliant MCP client requires a separate approval service or signed out-of-band approval mechanism.

Commands run as UID 0 through `/bin/bash -c` with a minimal environment, a caller-selected existing directory, a maximum 15-minute timeout and a maximum 1 MiB combined output. The broker terminates the command process group on timeout. Root commands may alter any host resource available to root; exact manifests reduce accidental scope but do not sandbox root.

## Audit and limitations

The broker records task grant, revocation, execution and failure events, including timestamp, verified requester client ID and subject, task ID, scope label, host environment, manifest digest, command, working directory, duration, exit status, timeout/truncation flags and bounded stdout/stderr. Legacy one-off prepare/execute events are also recorded. Records are appended to a root-only JSONL file and emitted to the systemd journal. Log rotation retains 12 weekly rotations.

This is an operational audit trail, **not immutable or tamper-proof evidence against root**. A root command can alter the host, including the local audit file and journal. If the post-execution audit write fails, the tool reports `auditRecorded: false` alongside the command result rather than hiding the fact that the command already ran. Forward records to a separately administered remote logging system for stronger forensic guarantees. Avoid putting passwords, access tokens or other secrets directly in command arguments or output because they are recorded.

## Install / bootstrap

After the application release containing these tools is deployed:

1. Call `admin.status`. Copy the exact `callerClientId` value. The broker may not yet be installed; this is expected.
2. On the VPS, from the deployed repository checkout, run:

   ```bash
   sudo bash scripts/install-vps-mcp-admin.sh --environment development --client-id '<exact-callerClientId>' --subject '<exact-callerSubject>'
   ```

The installer requires an explicit `--environment development|production`, stores it in root-only `/etc/vps-mcp/admin-broker.env`, creates the dedicated `vps-mcp-admin` group (refusing unexpected existing members), adds only `vps-mcp` to it, verifies systemd units and Node.js 22+, backs up `/etc/vps-mcp/vps-mcp.env`, adds the exact OAuth client ID and user subject to `MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS`, installs root-owned broker/unit files and a root-only audit log, restarts `vps-mcp.service` to load the allowlist, and activates the broker socket. It does not change the public MCP service's privilege or hardening settings. It restarts the public service so the new supplementary group is active. In bearer-token mode, use only `--client-id 'token-authenticated'` and omit `--subject`.


Verify with `admin.status`; it should report `installed: true`, `enabled: true` and `callerAuthorized: true`. Then authorize a harmless one-command development task manifest such as `id`, review the exact manifest and approve the grant before execution. The result should report UID 0.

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
