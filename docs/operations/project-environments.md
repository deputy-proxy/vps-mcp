# Persistent project environment operations

## Safety gates

- Confirm the repository is registered and branch governance is compliant.
- Confirm the canonical remote has a `development` branch.
- Inspect resource capacity and reserve the planned CPU, memory, PID and disk vector before provisioning.
- Use a disposable repository for acceptance tests. Never use production credentials, databases, storage, uploads, or secrets.
- Do not expose a service publicly until its authenticated development route and network policy have been reviewed.
- Never run a migration or seeder against production.

## Promotion authorization

The project-environment.profile.promote tool is gated independently from ordinary MCP access. Set VPS_SERVICE_PROFILE_PROMOTION_ENABLED=true to enable the operation. For OAuth authentication, the verified access token must also contain the exact vps:admin scope. After the authorization provider is configured to grant vps:admin only to administrators, advertise it through OAUTH_SUPPORTED_SCOPES. Do not add it to OAUTH_REQUIRED_SCOPES; ordinary MCP operations must not require administrator privileges. The MCP authentication middleware passes only verified token metadata to tool handlers. Never trust scope values supplied in tool arguments or unverified request headers.

Promotion changes profile readiness only. It does not provision, start, or deploy a project workload. Keep the feature flag disabled until the disposable-project acceptance plan is ready.

## Intended lifecycle

1. Register and validate the repository; fetch its bare cache.
2. Select an approved, versioned service profile. Laravel v6 is the current baseline and uses shared MySQL only; Redis is not supported.
3. Register the environment. Registration reserves the application resource vector through resource.reserve. Shared MySQL capacity is reserved once globally; each project database receives its own quota and connection cap. The MCP registration schema accepts MySQL only. If admission fails, the metadata record remains visible with a reservation error.
4. Provision isolated project directories, protected secret files, the private Podman pod, and a stopped application container. Only the pod infra container has an automatic restart policy; workload containers use `restart=no` so ordered recovery controls startup.
5. Resolve the current remote `development` commit and prepare an immutable candidate release.
6. Build and validate the candidate release without changing the active release.
7. Select the candidate release, verify the shared MySQL service, project database grant and socket mount, then start PHP-FPM and verify application health.
8. Commit the release only after health checks pass; otherwise restore the previous release pointer.
9. Reconcile desired and observed state after MCP restart and host reboot.

## Data and credentials

Environment records contain metadata only. Store secrets in a dedicated protected secret mechanism with least-privilege access; never write secret values to repository metadata, release manifests, logs, audit events, backups manifests, or tool responses. Use separate database credentials and storage paths for every project. Backups must be encrypted or stored in an equivalently protected location and must never share production credentials.

After starting a Laravel project service, verify that the runtime reports health.status=healthy with the php-fpm check. The runtime probes 127.0.0.1:9000 inside the container as UID/GID 10001, retries for a bounded startup window, and stops the project pod if the service never becomes healthy. The PHP-FPM container joins a repository-specific Podman pod whose network namespace is `none`; only the pod's network namespace is shared, with no host network or published ports. Re-run runtime inspection to refresh the persisted health observation.

## Recovery and retirement

Inspect status and health before restart or restore. Preserve unknown workloads and data for operator review. An explicit provisioning retry may reconcile an `unknown` project-service record only after the runtime verifies that no container exists by workload identity or deterministic name and the repository-private pod is empty; it removes only the stale runtime record and broker-staged mounts, never the persistent project release or data directories. Boot recovery itself continues to leave unknown workloads for operator review. Stop services before backup restore. Verify backup identity and checksums, restore into staging, and switch only after validation. Deprovisioning must stop/remove project-service workloads, preserve or explicitly retire backups and data, remove registered environment paths only after verification, and release resource reservations last.

## Acceptance evidence

Record the disposable repository identity, development commit SHA, profile version, reserved resource vector, isolated data paths (not secret values), deployment/rollback result, health results, restart/reboot recovery results, and proof that task cleanup did not affect the persistent environment.


## Service profiles

Use project-environment.profile.list to inspect available versioned service profiles. Laravel profiles v1–v5 are immutable historical contracts. Version 6 is the current shared-MySQL-only development/staging baseline. Queue workers and scheduler remain disabled until multi-process project-service supervision is implemented.

Version 3 pins `ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:10a7f5152d0bea6be3bde3ea3c6697154f20245128372833629a6d547e298b72`; version 2 remains unchanged with its original digest. PR #196 records the published immutable digest, BuildKit SBOM (SPDX 2.3), SLSA provenance resolving to development commit `b947b4b1e7215afcda5779a3a5ca0eab375b6d3a`, and a Trivy result with zero HIGH/CRITICAL findings. The digest is pullable from GHCR. The 31/31 rootless runtime acceptance result validates the runtime foundation, not the project-service contract. This is artifact evidence only, not administrator approval or authorization to provision. Version 3 remains definition-only and project-environment.register must not be used to provision a live service until the remaining project-service acceptance gates pass.

The storage/logs mounts are deliberately nested. The storage mount is applied first at `/app/storage`; the dedicated project logs mount overlays `/app/storage/logs`. Cache is mounted separately at `/app/bootstrap/cache`. Do not reorder or collapse these mounts without changing the profile contract and its tests.

For installations with separate production and development service accounts, configure the same VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON root/owner map in the runtime and each MCP service environment. The quota broker must forward that map to its privileged helper. The broker selects exactly one root containing the repository and enforces its configured owner; the runtime verifies every staged mount source against the complete configured root list. Keep the legacy single-root variables only for installations that do not use a root map.

On this VPS, the target root map is /var/lib/vps-mcp/project-environments owned by vps-mcp and /var/lib/vps-mcp-development/project-environments owned by vps-mcp-development. Review the host configuration with sudo bash scripts/configure-development-project-environment-root.sh (dry-run). Applying it requires explicit operator approval: sudo bash scripts/configure-development-project-environment-root.sh --apply. The script preserves existing root contents and environment-file ownership/modes, refuses non-canonical roots or unexpected directory ownership/permissions, and refuses to run while rootless containers are active. It writes the same root map to both MCP service environment files and the rootless runtime environment, reinstalls the merged runtime/quota-broker files, and restarts the production and development MCP services. It does not create or start a project workload. Run the rootless acceptance suite and inspect the registered project environment after the restart; do not promote the Laravel profile as part of this operation.

`project-environment.register` validates the profile ID and version, derives the application resource vector and reserves it through the #36 resource-governance API. Shared MySQL is reserved once globally; project database quotas and connection caps are tracked separately. Registration does not build images, run migrations, create databases or start containers. Provisioning creates a repository-specific no-egress Podman pod. The Laravel v6 profile has a pinned, CI-verified Redis-free runtime image but remains definition-only until the #215 live acceptance gates pass. Repeated registration is safe; a changed reservation is rejected while project-service workloads are active. An existing environment may move to a new profile version only with an explicit version and complete resource vector and only when it has no registered workloads.

Migrations are disabled by default and seeders are disabled with an empty allowlist. Do not enable either until the deployment path proves that the target database is the repository's isolated development database. Production credentials and endpoints must never be available to profile hooks.

### Disposable project-service acceptance profile

The project-dependency-acceptance@4 profile exists only to exercise shared MySQL and project isolation on the two registered disposable repositories. It uses shared MySQL only, no Redis, performs no build, migration or seeding, and is rejected for every other repository ID. It is deployable only on the two allowlisted disposable repositories; the general Laravel v6 profile remains definition-only pending live acceptance.


## Laravel v6 dependencies

- MySQL 8.4.13 is provided by the single VPS-level shared service. Each environment receives its own database and least-privilege credentials, plus a read-only Unix-socket mount.
- Redis is not provisioned. Laravel uses file/database cache and sessions and database queues. A Redis requirement must be proposed as a separately approved project-scoped feature.
- The application runtime uses a rootless Podman container, read-only root filesystem, no host networking, no published ports and the repository-private pod.
- The PHP-FPM container receives a protected read-only runtime `.env` file. Never copy its contents into issue comments, audit logs, or MCP output.
- Dependency selection is immutable after registration. To change it, deprovision and register a new environment after preserving the required data and backups.

## Backup and restore

Create a backup with `project-environment.backup` and `confirm: true`. The operation briefly stops PHP-FPM, takes a single-transaction MySQL logical dump, archives project storage, encrypts both artifacts with AES-256-GCM, signs the manifest, and restarts the application if it was running. The returned backup ID is the only identifier needed for restore. Each artifact is limited to 256 MiB; the backup consumes the environment's reserved disk quota. Backups are local to the VPS and are not off-host replicated.

Restore with `project-environment.restore`, the returned `backupId`, and `confirm: true`. Restore is restricted to the exact repository, environment, profile version and enabled dependency selection. The runtime verifies the manifest HMAC and encrypted artifact checksums, creates a new safety backup automatically, restores database and storage, and verifies application health. On failure it restores the safety database and storage snapshot. Retain the returned safety backup ID for incident review. No Redis cache state exists in the baseline.

Do not delete the per-environment backup key or secret directory while backups must remain restorable. Deprovisioning removes containers and staged mounts but retains the database, storage, secret key and backups. Off-host replication and key escrow are separate operational requirements and are not provided by this local-backup implementation.

## Recovery ordering

A project-service record persists its environment ID, desired state and shared database identity. Recovery verifies the shared MySQL service and project database grant before starting PHP-FPM. A stopped or deprovisioning application remains stopped; shared MySQL is managed independently. Missing or identity-mismatched workloads remain visible for operator review.


## Current baseline decision (2026-12-01)

Use Laravel profile v6 for new development and staging environments. It includes shared MySQL only. Do not select or enable Redis; the MCP registration schema rejects Redis as a dependency. Configure Laravel to use file/database cache and sessions and database queues. Existing historical Redis workloads, if any, must be inspected and retired through their owning environment lifecycle rather than deleted by broad host cleanup.
