# AuthKit scopes and VPS authorization

## AuthKit scopes currently advertised

The configured AuthKit authorization-server metadata advertises the standard OpenID Connect scopes:

- `openid`
- `profile`
- `email`
- `offline_access`

For MCP clients registered through Client ID Metadata Document (CIMD) or Dynamic Client Registration (DCR), WorkOS documents these standard scopes as the default. They provide identity information and, when `offline_access` is requested, refresh-token access. They are not permissions to run VPS commands or read/write files.

WorkOS does not allow scopes to be assigned individually to CIMD/DCR-registered clients. Additional permission scopes require an environment-wide default configured with WorkOS support. Therefore this deployment must not invent a required scope such as `mcp` or `vps:admin`.

## Resource authorization

The resource indicator is:

```text
https://194.163.133.147/mcp
```

AuthKit puts the requested resource indicator in the access token's `aud` claim. The server validates the token signature, exact issuer, audience and expiry. With `OAUTH_REQUIRED_SCOPES=`, it does not require an additional scope claim. This is the intended configuration for the current AuthKit CIMD/DCR setup.

Keep the AuthKit resource indicator, `MCP_PUBLIC_URL`, and `OAUTH_AUDIENCE` identical. The resource indicator must be configured in WorkOS; otherwise AuthKit may issue its environment client ID as `aud`, and this server will correctly reject the token.

## Important authorization boundary

The general MCP toolset still shares one authentication boundary and does not map users, organizations, roles or scopes to individual ordinary tools. Any user who completes AuthKit authorization and receives a token for this resource can access ordinary tools, including unprivileged shell execution and filesystem writes, within the operating-system and configured-root restrictions of the service account.

The new root-equivalent administrative tools are an exception: they require both the verified OAuth client ID and verified user subject to match the explicit `MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS` allowlists. This does not change authorization for the other tools.

The standard OIDC scopes do not change those permission levels. Do not treat `openid`, `profile`, `email` or `offline_access` as administrative authorization scopes. Do not merely add an arbitrary string to `OAUTH_REQUIRED_SCOPES`.

## Separate root-equivalent administrative tools

The root-equivalent admin tools do not rely on a custom `vps:admin` scope because the current AuthKit CIMD/DCR configuration cannot assign that scope per client. Instead, the MCP server checks the verified OAuth `clientId` against the exact `MCP_ADMIN_ALLOWED_CLIENT_IDS` and `MCP_ADMIN_ALLOWED_SUBJECTS` environment allowlists. Both the verified OAuth client ID and user subject must match. `admin.status` reports the caller's client ID, user subject and whether that exact identity is allowlisted. Only allowlist that exact ChatGPT connector client. In bearer-token mode, `token-authenticated` may be allowlisted, which grants the tools to every holder of the shared bearer token. The unauthenticated mode cannot authorize privileged tools.

This client allowlist is a separate authorization layer, not a replacement for the user's per-command approval. See [privileged agent administration](docs/operations/privileged-agent-access.md) for the prepare/review/execute workflow and its limitations.
