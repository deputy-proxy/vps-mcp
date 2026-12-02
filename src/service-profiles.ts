import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";

export type ServiceProfileReadiness = "definition-only" | "deployable";
export type ServiceProfileResourceVector = { cpuMilli: number; memoryMiB: number; pids: number; diskMiB: number };
export function serviceProfileReservationResources(profile: Pick<ServiceProfile, "resources" | "dependencies">, enabledDependencies?: readonly string[]): ServiceProfileResourceVector {
  const enabled = enabledDependencies === undefined ? null : new Set(enabledDependencies);
  return profile.dependencies.filter((dependency) => dependency.scope !== "shared" && (enabled === null || enabled.has(dependency.name))).reduce((total, dependency) => ({
    cpuMilli: total.cpuMilli + dependency.resources.cpuMilli,
    memoryMiB: total.memoryMiB + dependency.resources.memoryMiB,
    pids: total.pids + dependency.resources.pids,
    diskMiB: total.diskMiB + dependency.resources.diskMiB,
  }), { ...profile.resources });
}

export type ServiceProfile = {
  id: string;
  version: number;
  displayName: string;
  family: string;
  readiness: ServiceProfileReadiness;
  /** Restricts temporary acceptance profiles to one registered disposable repository. */
  acceptanceRepositoryId?: string;
  /** Restricts disposable multi-repository acceptance profiles to an explicit allowlist. */
  acceptanceRepositoryIds?: string[];
  runtime: { imageDigest: string | null; toolchain: Record<string, string>; user: "non-root" };
  processes: {
    web: { command: string[]; port: number; protocol: "tcp" };
    workers: Array<{ name: string; command: string[]; replicas: number }>;
    scheduler: { enabled: boolean; command: string[] | null };
  };
  healthChecks: Array<{ name: string; type: "tcp" | "http" | "process"; target: string; intervalSeconds: number; timeoutSeconds: number }>;
  mounts: Array<{ name: string; source: "project-storage" | "project-cache" | "project-logs"; target: string; readOnly: boolean }>;
  dependencies: Array<{ name: "mysql" | "redis"; version: string; required: boolean; imageDigest: string | null; resources: ServiceProfileResourceVector; scope?: "project" | "shared"; databaseQuotaMiB?: number; maxConnections?: number; credentialMode: "mounted-secret-file" | "project-database-user"; isolation: "project-private-network-and-instance" | "shared-service-unix-socket"; restartPolicy?: "no" | "unless-stopped" }>;
  resources: ServiceProfileResourceVector;
  restartPolicy: "no" | "always" | "unless-stopped";
  deployment: {
    buildCommands: string[][];
    migrationCommand: string[];
    migrations: "disabled" | "development-database-only";
    seeders: { enabled: boolean; allowlist: string[] };
  };
  backup: { includes: string[]; restoreRequiresIdentityMatch: true };
};

const PROFILES: ServiceProfile[] = [
  {
    id: "laravel-php",
    version: 1,
    displayName: "Laravel / PHP 8.4",
    family: "php",
    readiness: "definition-only",
    runtime: { imageDigest: null, toolchain: { php: "8.4", composer: "2", node: "22" }, user: "non-root" },
    processes: {
      web: { command: ["php-fpm", "--nodaemonize"], port: 9000, protocol: "tcp" },
      workers: [],
      scheduler: { enabled: false, command: null },
    },
    healthChecks: [
      { name: "php-fpm", type: "tcp", target: "127.0.0.1:9000", intervalSeconds: 15, timeoutSeconds: 3 },
    ],
    mounts: [
      { name: "storage", source: "project-storage", target: "/app/storage", readOnly: false },
      { name: "cache", source: "project-cache", target: "/app/bootstrap/cache", readOnly: false },
      { name: "logs", source: "project-logs", target: "/app/storage/logs", readOnly: false },
    ],
    dependencies: [
      { name: "mysql", version: "8", required: true, imageDigest: null, resources: { cpuMilli: 500, memoryMiB: 768, pids: 128, diskMiB: 10240 }, credentialMode: "mounted-secret-file", isolation: "project-private-network-and-instance" },
      { name: "redis", version: "7", required: false, imageDigest: null, resources: { cpuMilli: 200, memoryMiB: 256, pids: 64, diskMiB: 1024 }, credentialMode: "mounted-secret-file", isolation: "project-private-network-and-instance" },
    ],
    resources: { cpuMilli: 500, memoryMiB: 1024, pids: 128, diskMiB: 10240 },
    restartPolicy: "unless-stopped",
    deployment: {
      buildCommands: [
        ["composer", "install", "--no-interaction", "--prefer-dist", "--no-dev"],
        ["npm", "ci"],
        ["npm", "run", "build"],
      ],
      migrationCommand: ["php", "artisan", "migrate", "--force"],
      migrations: "disabled",
      seeders: { enabled: false, allowlist: [] },
    },
    backup: { includes: ["project-database", "project-storage"], restoreRequiresIdentityMatch: true },
  },
  {
    id: "laravel-php",
    version: 2,
    displayName: "Laravel / PHP 8.4 (candidate)",
    family: "php",
    readiness: "definition-only",
    runtime: {
      imageDigest: "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:07022280f3b8e1a1be9abed133870af82a85912d78e4300144b1a3e38933a9da",
      toolchain: { php: "8.4.28", composer: "2.9.2", node: "22.23.0" },
      user: "non-root",
    },
    processes: {
      web: { command: ["php-fpm", "--nodaemonize"], port: 9000, protocol: "tcp" },
      workers: [],
      scheduler: { enabled: false, command: null },
    },
    healthChecks: [
      { name: "php-fpm", type: "tcp", target: "127.0.0.1:9000", intervalSeconds: 15, timeoutSeconds: 3 },
    ],
    mounts: [
      { name: "storage", source: "project-storage", target: "/app/storage", readOnly: false },
      { name: "cache", source: "project-cache", target: "/app/bootstrap/cache", readOnly: false },
      { name: "logs", source: "project-logs", target: "/app/storage/logs", readOnly: false },
    ],
    dependencies: [
      { name: "mysql", version: "8", required: true, imageDigest: null, resources: { cpuMilli: 500, memoryMiB: 768, pids: 128, diskMiB: 10240 }, credentialMode: "mounted-secret-file", isolation: "project-private-network-and-instance" },
      { name: "redis", version: "7", required: false, imageDigest: null, resources: { cpuMilli: 200, memoryMiB: 256, pids: 64, diskMiB: 1024 }, credentialMode: "mounted-secret-file", isolation: "project-private-network-and-instance" },
    ],
    resources: { cpuMilli: 500, memoryMiB: 1024, pids: 128, diskMiB: 10240 },
    restartPolicy: "unless-stopped",
    deployment: {
      buildCommands: [
        ["composer", "install", "--no-interaction", "--prefer-dist", "--no-dev"],
        ["npm", "ci"],
        ["npm", "run", "build"],
      ],
      migrationCommand: ["php", "artisan", "migrate", "--force"],
      migrations: "disabled",
      seeders: { enabled: false, allowlist: [] },
    },
    backup: { includes: ["project-database", "project-storage"], restoreRequiresIdentityMatch: true },
  },
 ];

// Profile versions are immutable contracts. The newer published image is a
// separate candidate version rather than an in-place rewrite of version 2.
const laravelPhpV3 = structuredClone(PROFILES[1]!);
laravelPhpV3.version = 3;
laravelPhpV3.displayName = "Laravel / PHP 8.4 (candidate, image refresh)";
laravelPhpV3.runtime.imageDigest = "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:10a7f5152d0bea6be3bde3ea3c6697154f20245128372833629a6d547e298b72";
PROFILES.push(laravelPhpV3);

// Laravel v4 pins the approved DHI dependency images. It remains definition-only
// until the dependency lifecycle, secret mounts, recovery and live isolation
// acceptance gates have all passed. Earlier profile versions stay immutable.
const laravelPhpV4 = structuredClone(laravelPhpV3);
laravelPhpV4.version = 4;
laravelPhpV4.displayName = "Laravel / PHP 8.4 (MySQL 8.4 + Redis 8)";
laravelPhpV4.readiness = "definition-only";
// The Laravel v3 and v4 profiles share the same PHP-FPM runtime contract.
// The already-published v3 image includes the Redis PHP extension and has
// passed the exact-digest smoke test and vulnerability scan. Redis itself
// remains an optional, separately pinned dependency and is not enabled here.
laravelPhpV4.runtime.imageDigest = laravelPhpV3.runtime.imageDigest;
laravelPhpV4.restartPolicy = "no";
laravelPhpV4.dependencies = laravelPhpV4.dependencies.map((dependency) => dependency.name === "mysql"
  ? { ...dependency, version: "8.4.13", imageDigest: "dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1", restartPolicy: "no" }
  : { ...dependency, version: "8.10.3", imageDigest: "dhi.io/redis@sha256:0c2f0621ffd277410b03ac735a0f6d33887c925eae8665133d47836ff98f1eae", restartPolicy: "no" });
PROFILES.push(laravelPhpV4);

// Laravel v5 changes MySQL to one VPS-level service with per-project databases.
// Shared MySQL resources are reserved once globally, never per project.
const laravelPhpV5 = structuredClone(laravelPhpV4);
laravelPhpV5.version = 5;
laravelPhpV5.displayName = "Laravel / PHP 8.4 (shared MySQL, optional Redis)";
laravelPhpV5.readiness = "definition-only";
laravelPhpV5.dependencies = laravelPhpV5.dependencies.map((dependency) => {
  if (dependency.name !== "mysql") return { ...dependency, scope: "project", isolation: "project-private-network-and-instance" };
  const { restartPolicy: _restartPolicy, ...sharedDependency } = dependency;
  return { ...sharedDependency, scope: "shared", credentialMode: "project-database-user", isolation: "shared-service-unix-socket", databaseQuotaMiB: 1536, maxConnections: 12, resources: { cpuMilli: 0, memoryMiB: 0, pids: 0, diskMiB: 0 } };
});
PROFILES.push(laravelPhpV5);

// Laravel v6 is the current development/staging baseline: shared MySQL only.
// Historical profile versions remain readable for existing environment records.
const laravelPhpV6 = structuredClone(laravelPhpV5);
laravelPhpV6.version = 6;
laravelPhpV6.displayName = "Laravel / PHP 8.4 (shared MySQL, no Redis)";
laravelPhpV6.dependencies = laravelPhpV6.dependencies.filter((dependency) => dependency.name === "mysql");
laravelPhpV6.runtime.imageDigest = "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:455b0e88a958e5a848bc1a13c946ae5060c5e37710ae12f1959f5878954045dc";
PROFILES.push(laravelPhpV6);


// This profile exercises the persistent project-service runtime without
// enabling Laravel's MySQL/Redis dependency contract. It is intentionally
// restricted to the disposable VPS acceptance repository.
PROFILES.push({
  id: "project-service-acceptance",
  version: 1,
  displayName: "Project-service acceptance (PHP-FPM only)",
  family: "php",
  readiness: "deployable",
  acceptanceRepositoryId: "deputy-proxy-toti-invatam-org-44fadec4d6",
  runtime: {
    imageDigest: "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:10a7f5152d0bea6be3bde3ea3c6697154f20245128372833629a6d547e298b72",
    toolchain: { php: "8.4.28", composer: "2.9.2", node: "22.23.0" },
    user: "non-root",
  },
  processes: {
    web: { command: ["php-fpm", "--nodaemonize"], port: 9000, protocol: "tcp" },
    workers: [],
    scheduler: { enabled: false, command: null },
  },
  healthChecks: [
    { name: "php-fpm", type: "tcp", target: "127.0.0.1:9000", intervalSeconds: 15, timeoutSeconds: 3 },
  ],
  mounts: [
    { name: "storage", source: "project-storage", target: "/app/storage", readOnly: false },
    { name: "cache", source: "project-cache", target: "/app/bootstrap/cache", readOnly: false },
    { name: "logs", source: "project-logs", target: "/app/storage/logs", readOnly: false },
  ],
  dependencies: [],
  resources: { cpuMilli: 500, memoryMiB: 1024, pids: 128, diskMiB: 10240 },
  restartPolicy: "unless-stopped",
  deployment: {
    buildCommands: [],
    migrationCommand: [],
    migrations: "disabled",
    seeders: { enabled: false, allowlist: [] },
  },
  backup: { includes: ["project-storage"], restoreRequiresIdentityMatch: true },
});

// A narrowly scoped two-repository profile exercises the real MySQL dependency
// lifecycle without promoting laravel-php@4 or enabling AGPL-licensed Redis.
// The app container uses a reduced vector; MySQL retains the CI-validated
// 500m CPU / 768 MiB / 128 PID / 10 GiB dependency limits. The aggregate
// reservation still permits both environments plus the acceptance probe.
PROFILES.push({
  id: "project-dependency-acceptance",
  version: 1,
  displayName: "Project dependency acceptance (MySQL only)",
  family: "php",
  readiness: "definition-only",
  acceptanceRepositoryIds: [
    "deputy-proxy-vps-mcp-isolation-a-947747feeb",
    "deputy-proxy-vps-mcp-isolation-b-ac4fd60ea0",
  ],
  runtime: {
    imageDigest: laravelPhpV4.runtime.imageDigest,
    toolchain: { ...laravelPhpV4.runtime.toolchain },
    user: "non-root",
  },
  processes: structuredClone(laravelPhpV4.processes),
  healthChecks: structuredClone(laravelPhpV4.healthChecks),
  mounts: structuredClone(laravelPhpV4.mounts),
  dependencies: [{
    name: "mysql",
    version: "8.4.13",
    required: true,
    imageDigest: "dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1",
    resources: { cpuMilli: 500, memoryMiB: 768, pids: 128, diskMiB: 10240 },
    credentialMode: "mounted-secret-file",
    isolation: "project-private-network-and-instance",
    restartPolicy: "no",
  }],
  resources: { cpuMilli: 250, memoryMiB: 512, pids: 64, diskMiB: 2048 },
  restartPolicy: "no",
  deployment: {
    buildCommands: [],
    migrationCommand: [],
    migrations: "disabled",
    seeders: { enabled: false, allowlist: [] },
  },
  backup: { includes: ["project-database", "project-storage"], restoreRequiresIdentityMatch: true },
});

// Version 2 replaces the obsolete per-project MySQL container with the shared
// VPS service. Redis is separately optional so acceptance A can omit it while
// acceptance B exercises its enabled lifecycle.
const projectDependencyAcceptanceV2 = structuredClone(PROFILES[PROFILES.length - 1]!);
projectDependencyAcceptanceV2.version = 2;
projectDependencyAcceptanceV2.displayName = "Shared infrastructure acceptance (MySQL shared, Redis optional)";
projectDependencyAcceptanceV2.readiness = "deployable";
projectDependencyAcceptanceV2.dependencies = [
  {
    name: "mysql", version: "8.4.13", required: true,
    imageDigest: "dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1",
    resources: { cpuMilli: 0, memoryMiB: 0, pids: 0, diskMiB: 0 }, scope: "shared",
    databaseQuotaMiB: 1536, maxConnections: 12,
    credentialMode: "project-database-user", isolation: "shared-service-unix-socket",
  },
  {
    name: "redis", version: "8.10.3", required: false,
    imageDigest: "dhi.io/redis@sha256:0c2f0621ffd277410b03ac735a0f6d33887c925eae8665133d47836ff98f1eae",
    resources: { cpuMilli: 200, memoryMiB: 256, pids: 64, diskMiB: 1024 }, scope: "project",
    credentialMode: "mounted-secret-file", isolation: "project-private-network-and-instance", restartPolicy: "no",
  },
];
PROFILES.push(projectDependencyAcceptanceV2);
 
// Version 3 keeps the shared MySQL and optional Redis contract but pins the
// Laravel runtime image with the pre-created nested mountpoints from PR #300.
// Keep v2 immutable for already-provisioned environments and backup identity.
const projectDependencyAcceptanceV3 = structuredClone(projectDependencyAcceptanceV2);
projectDependencyAcceptanceV3.version = 3;
projectDependencyAcceptanceV3.displayName = "Shared infrastructure acceptance v3 (MySQL shared, Redis optional)";
projectDependencyAcceptanceV3.runtime.imageDigest = "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:4eff11ef8eec66dca99e4b3eb9b643918f646bc018926ca540d1898bbd12428b";
PROFILES.push(projectDependencyAcceptanceV3);

// Version 4 is the current disposable acceptance profile. Both projects use
// shared MySQL only; no Redis workload or optional dependency is provisioned.
const projectDependencyAcceptanceV4 = structuredClone(projectDependencyAcceptanceV3);
projectDependencyAcceptanceV4.version = 4;
projectDependencyAcceptanceV4.displayName = "Shared infrastructure acceptance v4 (MySQL only)";
projectDependencyAcceptanceV4.readiness = "deployable";
projectDependencyAcceptanceV4.runtime.imageDigest = "ghcr.io/deputy-proxy/vps-mcp-laravel-php@sha256:455b0e88a958e5a848bc1a13c946ae5060c5e37710ae12f1959f5878954045dc";
projectDependencyAcceptanceV4.dependencies = projectDependencyAcceptanceV4.dependencies.filter((dependency) => dependency.name === "mysql");
PROFILES.push(projectDependencyAcceptanceV4);



const lifecycleRoot = path.join(config.dataDir, "service-profiles");
const lifecycleFile = path.join(lifecycleRoot, "lifecycle.json");

type ProfileLifecycle = { schemaVersion: 1; promotions: Array<{ profileId: string; version: number; imageDigest: string; dependencyImageDigests?: Record<string, string>; approvedAt: string; approvalReference: string }> };
function readLifecycle(): ProfileLifecycle {
  try {
    const parsed = JSON.parse(fs.readFileSync(lifecycleFile, "utf8")) as ProfileLifecycle;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.promotions)) throw new Error("Corrupt service profile lifecycle registry");
    for (const item of parsed.promotions) {
      if (!item || typeof item.profileId !== "string" || !Number.isSafeInteger(item.version) || item.version < 1
        || typeof item.imageDigest !== "string" || !/^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/.test(item.imageDigest)
        || typeof item.approvedAt !== "string" || typeof item.approvalReference !== "string") throw new Error("Corrupt service profile lifecycle entry");
      if (item.dependencyImageDigests !== undefined && (!item.dependencyImageDigests || typeof item.dependencyImageDigests !== "object" || Array.isArray(item.dependencyImageDigests)
        || Object.entries(item.dependencyImageDigests).some(([name, digest]) => !["mysql", "redis"].includes(name) || typeof digest !== "string" || !/^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/.test(digest)))) {
        throw new Error("Corrupt service profile dependency image approval manifest");
      }
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, promotions: [] };
    throw error;
  }
}
function applyLifecycle(profile: ServiceProfile): ServiceProfile {
  const promotion = readLifecycle().promotions.find((item) => item.profileId === profile.id && item.version === profile.version);
  if (!promotion) return profile;
  if (profile.runtime.imageDigest !== promotion.imageDigest) throw new Error("Approved service profile digest no longer matches its immutable definition");
  if (promotion.dependencyImageDigests) {
    const current = Object.fromEntries(profile.dependencies.filter((dependency) => dependency.imageDigest).map((dependency) => [dependency.name, dependency.imageDigest]));
    if (JSON.stringify(current) !== JSON.stringify(promotion.dependencyImageDigests)) throw new Error("Approved dependency image manifest no longer matches its immutable profile definition");
  }
  profile.readiness = "deployable";
  return profile;
}

export function promoteServiceProfile(input: { profileId: string; version: number; imageDigest: string; approvalReference: string }) {
  if (!config.serviceProfilePromotionEnabled) throw new Error("Service profile promotion is disabled by server configuration");
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(input.profileId)) throw new Error("Invalid service profile ID");
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new Error("Profile version must be a positive integer");
  if (input.approvalReference.trim().length < 8 || input.approvalReference.length > 500) throw new Error("An approval reference of 8 to 500 characters is required");
  const profile = getServiceProfile(input.profileId, input.version);
  if (!profile.runtime.imageDigest || profile.runtime.imageDigest !== input.imageDigest) throw new Error("Promotion digest must exactly match the profile's immutable image digest");
  profile.readiness = "deployable";
  assertServiceProfileDeployable(profile);
  const registry = readLifecycle();
  const dependencyImageDigests = Object.fromEntries(profile.dependencies.map((dependency) => [dependency.name, dependency.imageDigest!]));
  const existing = registry.promotions.find((item) => item.profileId === input.profileId && item.version === input.version);
  if (existing) {
    if (existing.imageDigest !== input.imageDigest || JSON.stringify(existing.dependencyImageDigests ?? {}) !== JSON.stringify(dependencyImageDigests)) throw new Error("A profile version cannot be promoted to a different runtime or dependency image manifest");
    return { promoted: false, alreadyPromoted: true, profile, approval: existing };
  }
  const approval = { profileId: input.profileId, version: input.version, imageDigest: input.imageDigest, dependencyImageDigests, approvedAt: new Date().toISOString(), approvalReference: input.approvalReference.trim() };
  registry.promotions.push(approval);
  fs.mkdirSync(lifecycleRoot, { recursive: true, mode: 0o700 });
  const temporary = `${lifecycleFile}.${randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(descriptor, JSON.stringify(registry, null, 2) + "\n"); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  fs.renameSync(temporary, lifecycleFile);
  fs.chmodSync(lifecycleFile, 0o600);
  return { promoted: true, profile, approval };
}

function assertProfileMountLayout(profile: ServiceProfile): void {
  const names = new Set<string>();
  const targets = new Set<string>();
  for (const mount of profile.mounts) {
    if (names.has(mount.name)) throw new Error("Service profile mount names must be unique");
    if (targets.has(mount.target)) throw new Error("Service profile mount targets must be unique");
    if (!mount.target.startsWith("/") || mount.target.includes("//") || mount.target.split("/").includes("..")) {
      throw new Error("Service profile mount targets must be canonical absolute paths");
    }
    names.add(mount.name);
    targets.add(mount.target);
  }
  for (let index = 0; index < profile.mounts.length; index += 1) {
    const mount = profile.mounts[index]!;
    const parent = profile.mounts.find((candidate) =>
      candidate.target !== mount.target && mount.target.startsWith(candidate.target.replace(/\/$/, "") + "/"));
    if (!parent) continue;
    const intentionalLaravelLogsMount = parent.name === "storage" && mount.name === "logs"
      && parent.target === "/app/storage" && mount.target === "/app/storage/logs"
      && profile.mounts.indexOf(parent) < index;
    if (!intentionalLaravelLogsMount) throw new Error("Service profile contains an unsupported nested mount");
  }
}

function cloneProfile(profile: ServiceProfile): ServiceProfile {
  return structuredClone(profile);
}

export function listServiceProfiles(input: { includeDefinitionOnly?: boolean } = {}) {
  const profiles = PROFILES.map((item) => applyLifecycle(cloneProfile(item))).filter((profile) => input.includeDefinitionOnly !== false || profile.readiness === "deployable");
  return { count: profiles.length, profiles };
}

export function getLatestServiceProfileVersion(profileId: string): number {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(profileId)) throw new Error("Invalid project environment profile ID");
  const versions = PROFILES.filter((item) => item.id === profileId).map((item) => item.version);
  if (versions.length === 0) throw new Error(`Unknown project environment profile '${profileId}'`);
  return Math.max(...versions);
}

export function getServiceProfile(profileId: string, version = 1): ServiceProfile {
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(profileId)) throw new Error("Invalid project environment profile ID");
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Profile version must be a positive integer");
  const profile = PROFILES.find((item) => item.id === profileId && item.version === version);
  if (!profile) throw new Error(`Unknown project environment profile '${profileId}' version ${version}`);
  const resolved = applyLifecycle(cloneProfile(profile));
  assertProfileMountLayout(resolved);
  return resolved;
}

export function assertServiceProfileRepositoryAllowed(profile: ServiceProfile, repositoryId: string): void {
  if (profile.acceptanceRepositoryId && profile.acceptanceRepositoryId !== repositoryId) {
    throw new Error("Project service profile '" + profile.id + "' is restricted to its disposable acceptance repository");
  }
  if (profile.acceptanceRepositoryIds && !profile.acceptanceRepositoryIds.includes(repositoryId)) {
    throw new Error("Project service profile '" + profile.id + "' is restricted to its disposable acceptance repositories");
  }
}

export function assertServiceProfileDeployable(profile: ServiceProfile): void {
  assertProfileMountLayout(profile);
  if (profile.version >= 4 && profile.restartPolicy !== "no") throw new Error("Laravel v4 project services must use restart=no so ordered runtime recovery controls startup");
  if (profile.readiness !== "deployable" || !profile.runtime.imageDigest || !/^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/.test(profile.runtime.imageDigest)) {
    throw new Error(`Project environment profile '${profile.id}' version ${profile.version} is definition-only and cannot be provisioned`);
  }
  for (const dependency of profile.dependencies) {
    if (!dependency.imageDigest || !/^[a-z0-9][a-z0-9._/:+-]{0,180}@sha256:[a-f0-9]{64}$/.test(dependency.imageDigest)) {
      throw new Error(`Project environment dependency '${dependency.name}' must pin an immutable image digest before provisioning`);
    }
  }
  if (profile.id === "laravel-php" && profile.version < 5
    && profile.dependencies.some((dependency) => dependency.name === "mysql" && dependency.scope !== "shared")) {
    throw new Error("Legacy Laravel profiles with per-project MySQL instances cannot be provisioned; use laravel-php@5 with shared MySQL");
  }
  for (const dependency of profile.dependencies) {
    if (dependency.scope === "shared") {
      if (dependency.name !== "mysql" || dependency.imageDigest !== "dhi.io/mysql@sha256:50f6fc4ce3fe8c156e912236124ad0efbcfcb02e910158acf6fea3ec18d131f1" || dependency.credentialMode !== "project-database-user"
        || dependency.isolation !== "shared-service-unix-socket"
        || dependency.databaseQuotaMiB !== 1536 || dependency.maxConnections !== 12
        || Object.values(dependency.resources).some((value) => value !== 0)) {
        throw new Error(`Shared project dependency '${dependency.name}' does not satisfy the shared-service contract`);
      }
      continue;
    }
    if (profile.version >= 4 && dependency.restartPolicy !== "no") throw new Error(`Project environment dependency '${dependency.name}' must use restart=no so ordered runtime recovery controls startup`);
    if (dependency.name === "redis" && dependency.imageDigest !== "dhi.io/redis@sha256:0c2f0621ffd277410b03ac735a0f6d33887c925eae8665133d47836ff98f1eae") throw new Error("Redis dependency image is not on the approved immutable digest allowlist");
    if (dependency.credentialMode !== "mounted-secret-file" || dependency.isolation !== "project-private-network-and-instance") {
      throw new Error(`Project environment dependency '${dependency.name}' does not satisfy the isolation contract`);
    }
  }
}
