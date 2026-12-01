# Shared project infrastructure services

## Status

Current target architecture for Issue #215. New development and staging environments use shared MySQL only. Live acceptance and profile promotion remain gated on the runtime image rebuild and the disposable two-project acceptance suite.

## Decision

Run one centrally managed MySQL service per VPS. Each registered project receives its own database, least-privilege database user, generated credential, connection limit and storage quota. Laravel application runtimes remain separate per repository.

Redis is not part of the development/staging baseline. New environments must not provision Redis, pull or scan a Redis image, create Redis credentials or routes, reserve Redis resources, or perform Redis readiness checks. Laravel defaults are file/database cache, file/database sessions and database queues. A future Redis requirement needs a separate approved project-scoped feature and acceptance plan.

## MySQL service boundary

The shared MySQL service is infrastructure-owned, not owned by any one project environment. Its lifecycle, image digest, resource reservation, health checks, upgrades, recovery and service-level backup are managed centrally.

Project lifecycle operations may create, inspect, back up, restore or revoke only the requesting project's database identity and database. Deprovisioning one project must never stop, remove or alter the shared MySQL service or another project's database.

Application containers never receive administrative credentials. A project identity is restricted to its own database and cannot grant privileges, enumerate other databases, or access administrative schemas.

Resource governance charges the MySQL service's CPU, memory, PIDs and host disk once. Project records separately account for database storage quotas and maximum connections. No Redis capacity is reserved in the baseline.

## MySQL connection and network isolation

The selected connection mechanism is a Unix socket, not a shared application network or TCP gateway:

- The one MySQL container runs with no network, no published ports and skip-networking enabled. It listens only on a Unix socket in the shared service socket directory.
- Each project application container receives a read-only bind mount of that socket directory at /run/mysql. Laravel uses DB_SOCKET=/run/mysql/mysqld.sock and its own database username/password.
- The application container remains in its existing project-private pod/network namespace. No MySQL network interface, host networking, shared bridge, proxy sidecar or cross-project route is introduced.
- The root-only MySQL client configuration and root password are mounted only into the shared MySQL container. They are never mounted into application containers or returned by MCP operations.
- The socket directory is owned by the rootless runtime identity and is not writable from application containers. The read-only bind mount prevents an application from replacing or unlinking the socket.
- Every application receives the same socket endpoint but only its own generated database identity. MySQL grants are restricted to that one schema; database visibility is filtered by MySQL privileges.

This avoids creating a lateral network between project environments. The effective mount flags, socket ownership, container network mode, and MySQL grants are inspected and tested at runtime.

## Project-private networking

Every project has its own private application network boundary. Project workloads cannot reach another project's application, task sandbox, storage or private services. Task sandboxes do not inherit project-private database access. Shared MySQL is the explicit exception, exposed only through each project's constrained read-only socket mount; this does not create lateral network reachability.

## Resource and database quotas

The shared MySQL service reserves 1,000 millicores, 2,048 MiB RAM, 256 PIDs and 38,912 MiB disk exactly once in global capacity accounting. That disk reservation is the sum of a 20,480 MiB hard ext4 project quota for shared MySQL service data and 18,432 MiB of separately tracked per-project database quota capacity. The container is non-root, read-only, capability-dropped, seccomp-confined, no-new-privileges, and has no network.

Each project database receives a distinct ext4 project quota of 1,536 MiB and a MySQL per-account connection cap of 12. Database directories use InnoDB file-per-table so table data is charged to the owning schema directory. The shared-service data quota covers InnoDB system data, logs and service overhead. Quota admission counts retained databases too; revoking access does not release their disk allocation. Explicit retirement drops only that database and its user.

The MySQL service resource vector is reserved once globally and is not included in each project's reservation. Projects reserve only their application and project-owned storage resources.

## Backups and retention

MySQL logical backups are scoped to one project database and encrypted with that project's backup key. The project backup manifest binds the artifact to its repository and environment identity. Restore verifies that identity, validates the database name and dump contents, creates a safety backup when a prior database exists, restores only the selected schema, reapplies the least-privilege user and quota, and rolls back on failure. Redis cache state is not backed up because no Redis service exists in the baseline.

Project deprovisioning revokes the project's DB user and connection path. Database retirement follows an explicit retention policy; it is not an implicit side effect of removing an application runtime. The shared MySQL service is never removed by a project-level deprovision operation.

## Migration and legacy compatibility

The legacy implementation created one MySQL workload and optionally one Redis workload per project. New project-service creation is blocked for those dependency-container paths. Historical Redis records may be inspected, stopped and removed as part of a deliberate migration; they must not be restarted or newly created. Their project-scoped secrets are not deleted by broad host cleanup.

## Acceptance checklist

- [x] Introduce a durable shared-service identity and centrally managed MySQL lifecycle.
- [x] Implement idempotent per-project database/user provisioning and revocation.
- [x] Implement the read-only Unix-socket connection path without shared project networks.
- [x] Change service profiles and resource accounting so MySQL is reserved once, with database quotas tracked separately.
- [x] Adapt project-level encrypted backup/restore to target one database on the shared service.
- [x] Remove Redis from the current baseline profile, registration API, runtime image and acceptance path.
- [x] Keep historical Redis records inspectable and safely removable without permitting new provisioning.
- [ ] Complete live two-project isolation, restart, backup/restore, deprovision and task-sandbox denial tests on disposable development repositories.

## Acceptance matrix

| Capability | Project A | Project B | Expected result |
|---|---|---|---|
| MySQL server | Shared service | Shared service | Exactly one service workload |
| Database | A-owned database | B-owned database | Separate data and least-privilege users |
| Credentials | A-only | B-only | No cross-project credential access |
| Connection path | Read-only shared Unix socket mount | Read-only shared Unix socket mount | No shared network or lateral routing |
| Redis | Not provisioned | Not provisioned | No workloads, credentials, routes or resource reservations |
| Laravel cache/sessions/queues | File/database | File/database | No Redis dependency; database queues |
| Backup/restore | A database | B database | Scoped, encrypted, identity-checked |
| Deprovision | Revoke A only | Unchanged | Shared MySQL and B remain available |
