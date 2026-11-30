# ADR-0002: Separate root-equivalent broker for approved agent administration

- Status: **Proposed for review**
- Date: 2026-11-30

## Context

The MCP service runs as unprivileged `vps-mcp`. Its public systemd unit has `NoNewPrivileges=true`, an empty capability bounding set and filesystem/kernel restrictions. `terminal.execute` runs as this identity. A separate diagnostics broker exists for fixed rootless-runtime operations.

The operator wants the authenticated agent to perform general VPS administration directly through MCP. This requires root-equivalent host operations, not a growing command allowlist. It must not turn the public MCP Node process into root or grant it unrestricted sudo.

The existing AuthKit CIMD/DCR deployment does not support per-client custom OAuth scopes. A made-up `vps:admin` scope would not create an authorization boundary.

## Decision

Introduce a separate root-owned, systemd socket-activated administrative broker. Keep the public MCP service unprivileged and unchanged. The broker accepts status, prepare and execute actions. `prepare` records the exact command, working directory, timeout and output limit and issues a random single-use token with a five-minute expiry. `execute` requires that token and `confirm: true`, consumes it before execution and runs one root shell command at a time.

MCP tools are protected by exact verified OAuth client-ID and user-subject allowlists (`MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS`). In bearer-token mode, the explicit `token-authenticated` identifier can be allowlisted; doing so grants the capability to every holder of the shared bearer token. Unauthenticated mode cannot enable privileged tools. `admin.status` reveals the caller client ID, subject and allowlist status to support deliberate bootstrap.

The broker is intentionally not sandboxed from host filesystem, kernel, devices, capabilities or networking because commands need actual root-equivalent host semantics. This is a distinct, high-trust process reachable only through a Unix socket owned by `root:vps-mcp-admin` with mode `0660`; this dedicated group contains only the `vps-mcp` service account, not the broader pre-existing `vps-mcp` group.

The agent must show the exact prepared command and wait for explicit user approval in a separate conversation turn before calling execute. The token binds the request and prevents substitution/replay, but it does not cryptographically prove human approval. A hard human-in-the-loop guarantee against a compromised/noncompliant MCP client requires an out-of-band approval service or signed approval mechanism and is outside this ADR.

## Audit and emergency controls

Record prepare, execution and failure events to a root-only JSONL audit file and the systemd journal, including command, working directory, request digest, timestamp, duration, exit status and bounded output. This is an operational audit trail, not immutable evidence against root; a root command can tamper with local logs. Remote log forwarding is required for forensic tamper resistance.

A root-owned emergency-disable marker causes all new prepare/execute requests to fail closed. The disable script also stops the broker service, killing any active command process group while leaving the socket active for status reporting. Re-enable requires a separate root command. An uninstall script removes only this broker and its allowlist configuration while preserving audit records.

## Consequences

- General administration is available without granting sudo or capabilities to the public MCP process.
- Every root command has bounded execution time/output and a one-time request token.
- Any allowlisted MCP client can prepare and execute arbitrary root commands after the required approval interaction. Keep the client-ID allowlist narrow.
- A malicious or compromised allowlisted MCP client can bypass the conversational approval policy by invoking execute itself. The broker token is not an independent human authentication factor.
- Root commands can modify the entire host and tamper with local logs. This is an intended consequence of root-equivalent access.
- One-time root bootstrap is unavoidable because the current connection cannot self-elevate. The installer configures the client allowlist and activates the socket.
- ADR-0001's prohibition on unrestricted sudo and broad privileges for the public MCP process remains in force. This ADR introduces a separate privileged administrative plane and does not alter the rootless sandbox runtime boundary.
