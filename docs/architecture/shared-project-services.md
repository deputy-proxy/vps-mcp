# Shared project infrastructure services

## Status

Target architecture and implementation contract for Issue #215. The feature branch implements this model; deployment and disposable live acceptance remain required before profile promotion.

## Decision

Run one centrally managed MySQL service per VPS. Each registered project receives its own database, least-privilege database user, generated credential, connection limit and storage quota. Laravel application runtimes remain separate per repository.

Redis is optional per project. A disabled project receives no Redis credentials, connection route or resource allocation. The platform must not require Redis for a project to provision or run.

## MySQL service boundary

The shared MySQL service is infrastructure-owned, not owned by any one project environment. Its lifecycle, image digest, resource reservation, health checks, upgrades, recovery and service-level backup are managed centrally.

Project lifecycle operations may create, inspect, back up, restore or revoke only the requesting project's database identity and database. Deprovisioning one project must never stop, remove or alter the shared MySQL service or another project's database.

Application containers never receive administrative credentials. A project identity is restricted to its own database and cannot grant privileges, enumerate other databases, or access administrative schemas.

Resource governance charges the MySQL service's CPU, memory, PIDs and host disk once. Project records separately account for database storage quotas and maximum connections. Disabled optional services consume no project reservation.

## MySQL connection and network isolation

The selected connection mechanism is a Unix socket, not a shared application network or TCP gateway:

- The one MySQL container runs with \`--network=none\`, no published ports and \`--skip-networking\`. It listens only on a Unix socket in the shared service socket directory.
- Each project application container receives a read-only bind mount of that socket directory at \`/run/mysql\`. Laravel uses \`DB_SOCKET=/run/mysql/mysqld.sock\` and its own database username/password.
- The application container remains in its existing project-private pod/network namespace. No MySQL network interface, host networking, shared bridge, proxy sidecar or cross-project route is introduced.
- The root-only MySQL client configuration and root password are mounted only into the shared MySQL container. They are never mounted into application containers or returned by MCP operations.
- The socket directory is owned by the rootless runtime identity and is not writable from application containers. The read-only bind mount prevents an application from replacing or unlinking the socket.
- Every application receives the same socket endpoint but only its own generated database identity. MySQL grants are restricted to that one schema; database visibility is filtered by MySQL privileges.

This removes the need for a gateway with two network interfaces and avoids creating a lateral network between project environments. The effective mount flags, socket ownership, container network mode, and MySQL grants are inspected and tested at runtime.

## Resource and database quotas

The shared MySQL service reserves 1,000 millicores, 2,048 MiB RAM, 256 PIDs and 38,912 MiB disk exactly once in global capacity accounting. That disk reservation is the sum of a 20,480 MiB hard ext4 project quota for shared MySQL service data and 18,432 MiB of separately tracked per-project database quota capacity. The container is non-root, read-only, capability-dropped, seccomp-confined, `no-new-privileges`, and has no network.

Each project database receives a distinct ext4 project quota of 1,536 MiB and a MySQL per-account connection cap of 12. Database directories use InnoDB file-per-table so table data is charged to the owning schema directory. The shared-service data quota covers InnoDB system data, logs and service overhead. The separate project quotas provide up to twelve 1,536 MiB database allocations. Quota admission counts retained databases too; revoking access does not release their disk allocation. Explicit retirement drops only that database and its user. Resource inspection reports the allocated database quotas and connection caps separately from the single shared-service reservation.

The MySQL service resource vector is not included in each project's reservation. Optional Redis remains project-scoped and is charged only when enabled.

## Redis

Redis remains independently optional and project-scoped. The current implementation creates one isolated Redis workload for each project that enables it; no Redis workload is created for a disabled project. Each enabled workload has its own ACL secret and project-private pod. Key prefixes alone are insufficient. Both enabled and disabled paths are tested. A disabled project receives no Redis secrets, connection settings, network access or resource reservation.

## Backups and retention

MySQL logical backups are scoped to one project database and encrypted with that project’s backup key. The project backup manifest binds the artifact to its repository and environment identity. Restore verifies that identity, validates the database name and dump contents, creates a safety backup when a prior database exists, restores only the selected schema, reapplies the least-privilege user and quota, and rolls back on failure. A single all-project dump is deliberately avoided: the recovery unit is each independently encrypted project database backup plus the protected shared-service record, project database registry and per-project secret files. Boot recovery starts the shared service first and verifies every registered database before project applications are restarted.

Project deprovisioning revokes the project's DB user and connection path. Database retirement follows an explicit retention policy; it is not an implicit side effect of removing an application runtime. The shared MySQL service is never removed by a project-level deprovision operation.

## Migration from the old model

The legacy deployed implementation creates one MySQL workload, data directory and root/application credential pair per project. That path is now blocked for new workload creation and must not be used for the new acceptance run.

Implementation checklist before enabling the new Laravel profile for general repositories:

- [x] Introduce a durable shared-service identity and centrally managed MySQL lifecycle.
- [x] Implement idempotent per-project database/user provisioning and revocation.
- [x] Implement the read-only Unix-socket connection path without shared project networks.
- [x] Change service profiles and resource accounting so MySQL is reserved once, with database quotas tracked separately.
- [x] Adapt project-level encrypted backup/restore to target one database on the shared service.
- [x] Keep Redis independently optional and implement both enabled and disabled paths.
- [x] Make new provisioning and boot recovery fail closed for legacy per-project MySQL workloads; retain safe inspect, stop and deprovision operations.
- [ ] Complete live two-project isolation, restart, backup/restore, deprovision and task-sandbox denial tests on disposable development repositories.

The existing disposable MySQL-only environments are metadata fixtures from the old model. They have no valid running dependency workloads and must be re-registered or migrated deliberately under the new profile contract before use.

## Acceptance matrix

| Capability | Project A | Project B | Expected result |
|---|---|---|---|
| MySQL server | Shared service | Shared service | Exactly one service workload |
| Database | A-owned database | B-owned database | Separate data and least-privilege users |
| Credentials | A-only | B-only | No cross-project credential access |
| Connection path | Read-only shared Unix socket mount | Read-only shared Unix socket mount | No shared network or lateral routing |
| Redis | Disabled | Enabled | A receives no Redis allocation; B receives isolated authenticated access |
| Backup/restore | A database | B database | Scoped, encrypted, identity-checked |
| Deprovision | Revoke A only | Unchanged | Shared MySQL and B remain available |
