import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isMountpoint, projectEnvironmentMissingNoop, ensureProjectRuntimeEnvSymlink, ensureProjectServiceMountTargets, ensureProjectServiceMountpoints, projectRuntimeAclPlan, projectRuntimeHostUid, projectRuntimeSubuidRange, projectRuntimeStaleUidAclEntries, projectDirectoryAclIsSafe, projectServiceMountpointPlan, resolveProjectServicePaths, validateSharedMysqlQuotaSize } from './vps-sandbox-quota-helper.mjs';

const repositoryId = 'deputy-proxy-vps-mcp';
const releaseId = '134e5321-b4d7-4d4f-be92-ce56a984adaa';
let root = '';
const previousRoot = process.env.VPS_SANDBOX_PROJECT_ENV_ROOT;
const previousRootsJson = process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON;

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = '';
  if (previousRoot === undefined) delete process.env.VPS_SANDBOX_PROJECT_ENV_ROOT;
  else process.env.VPS_SANDBOX_PROJECT_ENV_ROOT = previousRoot;
  if (previousRootsJson === undefined) delete process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON;
  else process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON = previousRootsJson;
});

describe('isMountpoint', () => {
  it('returns true when mountpoint exits successfully', () => {
    const execute = () => {};
    expect(isMountpoint('/tmp/example', execute)).toBe(true);
  });
  it('treats util-linux exit code 1 as not mounted', () => {
    const execute = () => { const error = new Error('not a mountpoint'); error.status = 1; throw error; };
    expect(isMountpoint('/tmp/example', execute)).toBe(false);
  });
  it('treats util-linux exit code 32 as not mounted', () => {
    const execute = () => { const error = new Error('not a mountpoint'); error.status = 32; throw error; };
    expect(isMountpoint('/tmp/example', execute)).toBe(false);
  });
  it('propagates unexpected command failures', () => {
    const execute = () => { const error = new Error('permission denied'); error.status = 2; throw error; };
    expect(() => isMountpoint('/tmp/example', execute)).toThrow('permission denied');
  });
});

describe('retirement after prior environment-root removal', () => {
  it('treats a missing environment as already unstaged only when its staging area is absent', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-retire-'));
    const projectRoot = path.join(root, 'environments');
    const stagingRoot = path.join(root, 'staging');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(stagingRoot, { recursive: true });
    expect(projectEnvironmentMissingNoop(repositoryId, '134e5321-b4d7-4d4f-be92-ce56a984adaa', {
      roots: [{ root: projectRoot, owner: 'vps-mcp' }], stagingRoot, isMountpoint: () => false,
    })).toBe(true);
  });

  it('refuses the no-op when any historical staging directory remains', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-retire-'));
    const projectRoot = path.join(root, 'environments');
    const stagingRoot = path.join(root, 'staging');
    const workloadId = '134e5321-b4d7-4d4f-be92-ce56a984adaa';
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(path.join(stagingRoot, 'projects', repositoryId, workloadId), { recursive: true });
    expect(() => projectEnvironmentMissingNoop(repositoryId, workloadId, {
      roots: [{ root: projectRoot, owner: 'vps-mcp' }], stagingRoot, isMountpoint: () => false,
    })).toThrow('staging area remains');
  });

  it('refuses the no-op when the historical staging target is still mounted', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-retire-'));
    const stagingRoot = path.join(root, 'staging');
    await fs.mkdir(stagingRoot, { recursive: true });
    await fs.mkdir(path.join(root, 'environments'), { recursive: true });
    expect(() => projectEnvironmentMissingNoop(repositoryId, '134e5321-b4d7-4d4f-be92-ce56a984adaa', {
      roots: [{ root: path.join(root, 'environments'), owner: 'vps-mcp' }], stagingRoot, isMountpoint: () => true,
    })).toThrow('still a mountpoint');
  });

  it('does not classify an existing environment as absent', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-retire-'));
    const projectRoot = path.join(root, 'environments');
    await fs.mkdir(path.join(projectRoot, repositoryId), { recursive: true });
    expect(projectEnvironmentMissingNoop(repositoryId, '134e5321-b4d7-4d4f-be92-ce56a984adaa', {
      roots: [{ root: projectRoot, owner: 'vps-mcp' }], stagingRoot: path.join(root, 'staging'), isMountpoint: () => false,
    })).toBe(false);
  });
});

describe('project service mountpoint plan', () => {
  it('places nested bind-mount targets in the release and persistent storage trees', () => {
    expect(projectServiceMountpointPlan('/project/releases/release-id', '/project/storage')).toEqual({
      releaseStorage: '/project/releases/release-id/storage',
      releaseBootstrap: '/project/releases/release-id/bootstrap',
      releaseCache: '/project/releases/release-id/bootstrap/cache',
      storageLogs: '/project/storage/logs',
    });
  });

  it('rejects relative project mountpoint roots', () => {
    expect(() => projectServiceMountpointPlan('release', '/project/storage')).toThrow('absolute paths');
    expect(() => projectServiceMountpointPlan('/project/release', 'storage')).toThrow('absolute paths');
  });
});

describe('project-service bind mount target preparation', () => {
  it('creates required child mountpoints in the read-only release and writable storage sources', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mount-targets-'));
    const release = path.join(root, 'release');
    const storage = path.join(root, 'storage');
    await fs.mkdir(release);
    await fs.mkdir(storage);
    const targets = ensureProjectServiceMountTargets(release, storage);
    expect(targets).toEqual({
      releaseStorage: path.join(release, 'storage'),
      releaseCache: path.join(release, 'bootstrap', 'cache'),
      storageLogs: path.join(storage, 'logs'),
    });
    for (const directory of Object.values(targets)) {
      const stat = await fs.lstat(directory);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.isSymbolicLink()).toBe(false);
    }
  });

  it('rejects symlinked mountpoint parents instead of following them outside the release', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mount-targets-'));
    const release = path.join(root, 'release');
    const storage = path.join(root, 'storage');
    const outside = path.join(root, 'outside');
    await fs.mkdir(release);
    await fs.mkdir(storage);
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(release, 'bootstrap'));
    expect(() => ensureProjectServiceMountTargets(release, storage)).toThrow('canonical directory owned by its project source');
    await expect(fs.readdir(outside)).resolves.toEqual([]);
  });
});

describe('canonical project-service mount source resolution', () => {
  it('derives only the release and project-owned data mount paths from stable identities', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mounts-'));
    delete process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON;
    process.env.VPS_SANDBOX_PROJECT_ENV_ROOT = root;
    const environment = path.join(root, repositoryId);
    const paths = {
      release: path.join(environment, 'releases', releaseId),
      storage: path.join(environment, 'storage'),
      cache: path.join(environment, 'cache'),
      logs: path.join(environment, 'logs'),
      runtimeConfig: path.join(environment, 'secrets', 'application'),
    };
    for (const directory of Object.values(paths)) await fs.mkdir(directory, { recursive: true });
    expect(resolveProjectServicePaths(repositoryId, releaseId)).toEqual({ environment, ...paths });
    expect(projectRuntimeAclPlan(repositoryId, releaseId)).toEqual({
      readOnly: [paths.release],
      writable: [paths.storage, paths.cache, paths.logs],
    });
  });

  it('resolves a repository from its matching root in a multi-root configuration', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-roots-'));
    const productionRoot = path.join(root, 'production');
    const developmentRoot = path.join(root, 'development');
    process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON = JSON.stringify([
      { root: productionRoot, owner: 'vps-mcp' },
      { root: developmentRoot, owner: 'vps-mcp-development' },
    ]);
    const environment = path.join(developmentRoot, repositoryId);
    const paths = {
      release: path.join(environment, 'releases', releaseId),
      storage: path.join(environment, 'storage'),
      cache: path.join(environment, 'cache'),
      logs: path.join(environment, 'logs'),
      runtimeConfig: path.join(environment, 'secrets', 'application'),
    };
    for (const directory of Object.values(paths)) await fs.mkdir(directory, { recursive: true });
    expect(resolveProjectServicePaths(repositoryId, releaseId)).toEqual({ environment, ...paths });
  });

  it('fails closed when a repository exists under more than one approved root', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-roots-'));
    const firstRoot = path.join(root, 'first');
    const secondRoot = path.join(root, 'second');
    process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON = JSON.stringify([
      { root: firstRoot, owner: 'vps-mcp' },
      { root: secondRoot, owner: 'vps-mcp-development' },
    ]);
    for (const base of [firstRoot, secondRoot]) {
      const environment = path.join(base, repositoryId);
      for (const directory of ['releases/' + releaseId, 'storage', 'cache', 'logs']) {
        await fs.mkdir(path.join(environment, directory), { recursive: true });
      }
    }
    expect(() => resolveProjectServicePaths(repositoryId, releaseId)).toThrow('multiple approved roots');
  });

  it('rejects malformed or duplicate root configuration', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-roots-'));
    process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON = JSON.stringify([
      { root, owner: 'vps-mcp' }, { root, owner: 'vps-mcp-development' },
    ]);
    expect(() => resolveProjectServicePaths(repositoryId, releaseId)).toThrow('must be unique');
  });

  it('rejects unsafe repository and release identities', () => {
    expect(() => resolveProjectServicePaths('../etc', releaseId)).toThrow('repository ID');
    expect(() => resolveProjectServicePaths(repositoryId, '../release')).toThrow('release identity');
  });

  it('rejects symlinked environment mount sources', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mounts-'));
    delete process.env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON;
    process.env.VPS_SANDBOX_PROJECT_ENV_ROOT = root;
    const environment = path.join(root, repositoryId);
    await fs.mkdir(path.join(environment, 'releases'), { recursive: true });
    await fs.mkdir(path.join(environment, 'storage'));
    await fs.mkdir(path.join(environment, 'cache'));
    await fs.mkdir(path.join(environment, 'logs'));
    await fs.mkdir(path.join(root, 'outside'));
    await fs.symlink(path.join(root, 'outside'), path.join(environment, 'releases', releaseId));
    expect(() => resolveProjectServicePaths(repositoryId, releaseId)).toThrow('canonical real directory');
  });
});

describe('shared MySQL disk quota bounds', () => {
  it('accepts the service data quota and per-project database quotas', () => {
    expect(validateSharedMysqlQuotaSize(20480)).toBe(20480);
    expect(validateSharedMysqlQuotaSize(1536)).toBe(1536);
  });
  it('rejects unsafe or unbounded quota requests', () => {
    expect(() => validateSharedMysqlQuotaSize(127)).toThrow('between 128 and 102400');
    expect(() => validateSharedMysqlQuotaSize(102401)).toThrow('between 128 and 102400');
    expect(() => validateSharedMysqlQuotaSize(20480.5)).toThrow('between 128 and 102400');
  });
});


describe('project runtime user namespace ACL identity', () => {
  it('maps the configured project container UID through the vps-sandbox subordinate UID range', () => {
    expect(projectRuntimeHostUid('vps-sandbox:165536:65536\n')).toBe(175537);
  });

  it('rejects missing, duplicate, malformed and insufficient subordinate UID ranges', () => {
    expect(() => projectRuntimeHostUid('other:165536:65536\n')).toThrow('exactly one subordinate UID range');
    expect(() => projectRuntimeHostUid('vps-sandbox:165536:65536\nvps-sandbox:231072:65536\n')).toThrow('exactly one subordinate UID range');
    expect(() => projectRuntimeHostUid('vps-sandbox:not-a-number:65536\n')).toThrow('does not cover');
    expect(() => projectRuntimeHostUid('vps-sandbox:165536:10000\n')).toThrow('does not cover');
  });

  it('rejects invalid container UIDs', () => {
    expect(() => projectRuntimeHostUid('vps-sandbox:165536:65536\n', -1)).toThrow('container UID is invalid');
  });

  it('returns the exact subordinate UID range used for ACL reconciliation', () => {
    expect(projectRuntimeSubuidRange('other:100000:65536\nvps-sandbox:165536:65536\n')).toEqual({ start: 165536, count: 65536, end: 231072 });
  });

  it('identifies stale mapped UIDs in access and default ACL entries', () => {
    const acl = [
      'user::rwx',
      'user:175536:rwx',
      'user:175537:rwx',
      'group::---',
      'mask::rwx',
      'other::---',
      'default:user::rwx',
      'default:user:175536:rwx',
      'default:user:175537:rwx',
      'default:group::---',
      'default:mask::rwx',
      'default:other::---',
    ].join('\n');
    const range = { start: 165536, end: 231072 };
    expect(projectRuntimeStaleUidAclEntries(acl, range, 175537)).toEqual([175536]);
    expect(projectRuntimeStaleUidAclEntries(acl, range, null)).toEqual([175536, 175537]);
  });

  it('checks group and other ACL entries rather than mistaking the ACL mask for group access', () => {
    const safeAcl = [
      'user::rwx', 'user:175537:rwx', 'group::---', 'mask::rwx', 'other::---',
      'default:user::rwx', 'default:user:175537:rwx', 'default:group::---', 'default:mask::rwx', 'default:other::---',
    ].join('\n');
    expect(projectDirectoryAclIsSafe(safeAcl)).toBe(true);
    expect(projectDirectoryAclIsSafe(safeAcl.replace('group::---', 'group::rwx'))).toBe(false);
    expect(projectDirectoryAclIsSafe(safeAcl.replace('other::---', 'other::rwx'))).toBe(false);
    expect(projectDirectoryAclIsSafe(safeAcl.replace('default:group::---', 'default:group::rwx'))).toBe(false);
    expect(projectDirectoryAclIsSafe(safeAcl.replace('default:other::---', 'default:other::rwx'))).toBe(false);
    expect(projectDirectoryAclIsSafe(safeAcl.replace('group::---', 'group::---\ngroup:staff:rwx'))).toBe(false);
    expect(projectDirectoryAclIsSafe('user::rwx\nother::---')).toBe(false);
    expect(projectDirectoryAclIsSafe('user::rwx\ngroup::---')).toBe(false);
  });
});



describe('project-service bind mount targets', () => {
  it('creates canonical release mountpoints and Laravel persistent storage directories idempotently', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mountpoints-'));
    const release = path.join(root, 'release');
    const storage = path.join(root, 'storage');
    await fs.mkdir(release);
    await fs.mkdir(storage);
    const first = ensureProjectServiceMountpoints(release, storage);
    expect(first).toEqual({
      storage: path.join(release, 'storage'),
      cache: path.join(release, 'bootstrap', 'cache'),
      persistentStorage: storage,
    });
    for (const relative of ['storage', 'bootstrap/cache']) {
      expect((await fs.stat(path.join(release, relative))).isDirectory()).toBe(true);
    }
    for (const relative of ['app', 'app/public', 'framework/cache/data', 'framework/sessions', 'framework/testing', 'framework/views', 'logs']) {
      expect((await fs.stat(path.join(storage, relative))).isDirectory()).toBe(true);
    }
    expect(ensureProjectServiceMountpoints(release, storage)).toEqual(first);
  });

  it('rejects symlinked mountpoint parents rather than creating paths outside the release', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-mountpoints-link-'));
    const release = path.join(root, 'release');
    const storage = path.join(root, 'storage');
    const outside = path.join(root, 'outside');
    await fs.mkdir(release);
    await fs.mkdir(storage);
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(release, 'bootstrap'));
    expect(() => ensureProjectServiceMountpoints(release, storage)).toThrow('canonical real directory');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('rejects symlinked persistent storage descendants rather than creating directories outside storage', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-storage-mountpoints-link-'));
    const release = path.join(root, 'release');
    const storage = path.join(root, 'storage');
    const outside = path.join(root, 'outside');
    await fs.mkdir(release);
    await fs.mkdir(storage);
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(storage, 'app'));
    expect(() => ensureProjectServiceMountpoints(release, storage)).toThrow('canonical real directory');
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe('project runtime environment symlink', () => {
  it('creates the canonical symlink to the isolated tmpfs mount path', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-env-target-'));
    const release = path.join(root, 'release');
    await fs.mkdir(release);
    const result = ensureProjectRuntimeEnvSymlink(release);
    expect(result.created).toBe(true);
    expect(await fs.readlink(result.path)).toBe('/tmp/vps-mcp-runtime.env');
  });

  it('converts an existing empty placeholder file and is idempotent', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-env-target-'));
    const release = path.join(root, 'release');
    await fs.mkdir(release);
    await fs.writeFile(path.join(release, '.env'), '');
    expect(ensureProjectRuntimeEnvSymlink(release).created).toBe(true);
    expect(ensureProjectRuntimeEnvSymlink(release).created).toBe(false);
    expect(await fs.readlink(path.join(release, '.env'))).toBe('/tmp/vps-mcp-runtime.env');
  });

  it('rejects non-empty .env files and non-canonical symlinks', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'vps-project-env-target-'));
    const release = path.join(root, 'release');
    await fs.mkdir(release);
    await fs.writeFile(path.join(release, '.env'), 'APP_KEY=not-allowed');
    expect(() => ensureProjectRuntimeEnvSymlink(release)).toThrow('empty regular file');
    await fs.rm(path.join(release, '.env'));
    await fs.symlink('/etc/passwd', path.join(release, '.env'));
    expect(() => ensureProjectRuntimeEnvSymlink(release)).toThrow('does not target the isolated runtime environment mount');
  });
});
