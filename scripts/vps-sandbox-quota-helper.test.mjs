import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isMountpoint, projectEnvironmentMissingNoop, projectRuntimeAclPlan, resolveProjectServicePaths, validateSharedMysqlQuotaSize } from './vps-sandbox-quota-helper.mjs';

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
