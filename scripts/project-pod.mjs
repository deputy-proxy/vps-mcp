import { createHash } from 'node:crypto';

const REPOSITORY_ID = /^[a-z0-9][a-z0-9._-]{1,199}$/i;
const POD_NAME = /^vps-project-[a-f0-9]{20}$/;
const LABEL_MANAGED = 'io.cr8or.vps-mcp.managed';
const LABEL_REPOSITORY = 'io.cr8or.vps-mcp.repository';
const LABEL_NETWORK_POLICY = 'io.cr8or.vps-mcp.network-policy';
const PROJECT_POD_SHARED_NAMESPACES = ['net', 'user'];
const PROJECT_POD_USERNS_MODE = 'keep-id:uid=65532,gid=65532';
const PROJECT_POD_UID = 65532;

export function projectPodName(repositoryId) {
  if (typeof repositoryId !== 'string' || !REPOSITORY_ID.test(repositoryId)) throw new Error('Invalid project pod repository identity');
  return `vps-project-${createHash('sha256').update(repositoryId).digest('hex').slice(0, 20)}`;
}

export function projectWorkloadCgroupParent(uid = process.getuid()) {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error('Invalid sandbox UID for workload cgroup parent');
  return 'vps-sandbox-workloads.slice';
}

function legacyProjectWorkloadCgroupParent(uid = process.getuid()) {
  return `/user.slice/user-${uid}.slice/user@${uid}.service/vps.slice/vps-mcp`;
}

export function buildProjectPodCreateArgs(repositoryId, uid = process.getuid()) {
  const name = projectPodName(repositoryId);
  const cgroupParent = projectWorkloadCgroupParent(uid);
  return [
    'pod', 'create', '--name', name,
    '--network=none', '--share=net', '--infra=true', '--restart=unless-stopped',
    '--userns=keep-id:uid=65532,gid=65532',
    '--label', `${LABEL_MANAGED}=true`,
    '--label', `${LABEL_REPOSITORY}=${repositoryId}`,
    '--label', `${LABEL_NETWORK_POLICY}=project-private-no-egress`,
    '--cgroup-parent', cgroupParent,
  ];
}

function onePod(value) {
  const parsed = Array.isArray(value) ? value[0] : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Podman returned invalid project pod inspection data');
  return parsed;
}

function parseIdMappings(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null;
  const mappings = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const parts = entry.split(':');
    if (parts.length !== 3 || parts.some((part) => !/^\d+$/.test(part))) return null;
    const [containerStart, hostStart, size] = parts.map(Number);
    if (![containerStart, hostStart, size].every(Number.isSafeInteger) || size < 1
      || containerStart + size > Number.MAX_SAFE_INTEGER || hostStart + size > Number.MAX_SAFE_INTEGER) return null;
    mappings.push({ containerStart, hostStart, size });
  }
  for (let index = 0; index < mappings.length; index += 1) {
    for (let other = index + 1; other < mappings.length; other += 1) {
      const left = mappings[index];
      const right = mappings[other];
      const containerOverlap = left.containerStart < right.containerStart + right.size
        && right.containerStart < left.containerStart + left.size;
      const hostOverlap = left.hostStart < right.hostStart + right.size
        && right.hostStart < left.hostStart + left.size;
      if (containerOverlap || hostOverlap) return null;
    }
  }
  return mappings;
}

function mappingForContainerId(mappings, containerId) {
  const matches = mappings.filter((mapping) => containerId >= mapping.containerStart
    && containerId < mapping.containerStart + mapping.size);
  if (matches.length !== 1) return null;
  const mapping = matches[0];
  return {
    hostId: mapping.hostStart + containerId - mapping.containerStart,
    size: mapping.size,
  };
}

function hasProjectScopedKeepIdUserNamespace(hostConfig) {
  // Podman 4.9 reports `private` for a pod infra container even when the pod
  // was created with keep-id. The effective IDMappings are the authoritative
  // evidence that the project UID/GID maps to the rootless caller.
  if (!['private', PROJECT_POD_USERNS_MODE].includes(hostConfig?.UsernsMode)) return false;
  const uidMappings = parseIdMappings(hostConfig.IDMappings?.UidMap);
  const gidMappings = parseIdMappings(hostConfig.IDMappings?.GidMap);
  if (!uidMappings || !gidMappings) return false;
  const uidRoot = mappingForContainerId(uidMappings, 0);
  const gidRoot = mappingForContainerId(gidMappings, 0);
  const uidProject = mappingForContainerId(uidMappings, PROJECT_POD_UID);
  const gidProject = mappingForContainerId(gidMappings, PROJECT_POD_UID);
  return uidRoot !== null && uidRoot.hostId !== 0
    && gidRoot !== null && gidRoot.hostId !== 0
    && uidProject?.hostId === 0 && uidProject.size === 1
    && gidProject?.hostId === 0 && gidProject.size === 1;
}

export function summarizeProjectPodInspection(value) {
  let pod;
  try { pod = onePod(value); } catch { return null; }
  if (!['Name', 'Id', 'Labels', 'SharedNamespaces', 'InfraConfig', 'Containers'].some((key) => Object.hasOwn(pod, key))) return null;
  const labels = pod.Labels && typeof pod.Labels === 'object' ? pod.Labels : {};
  const bindings = pod.InfraConfig?.PortBindings;
  const publishedPortCount = bindings && typeof bindings === 'object'
    ? Object.values(bindings).reduce((total, items) => total + (Array.isArray(items) ? items.length : 0), 0)
    : 0;
  return {
    identity: {
      name: typeof pod.Name === 'string' ? pod.Name.slice(0, 128) : null,
      id: typeof pod.Id === 'string' ? pod.Id.slice(0, 64) : null,
      state: typeof pod.State === 'string' ? pod.State.slice(0, 32) : null,
    },
    policy: {
      managed: labels[LABEL_MANAGED] === 'true',
      repositoryId: typeof labels[LABEL_REPOSITORY] === 'string' ? labels[LABEL_REPOSITORY].slice(0, 64) : null,
      networkPolicy: typeof labels[LABEL_NETWORK_POLICY] === 'string' ? labels[LABEL_NETWORK_POLICY].slice(0, 64) : null,
      createInfra: pod.CreateInfra === true,
      infraContainerId: typeof pod.InfraContainerID === 'string' ? pod.InfraContainerID.slice(0, 24) : null,
      sharedNamespaces: Array.isArray(pod.SharedNamespaces)
        ? pod.SharedNamespaces.slice(0, 4).map((item) => typeof item === 'string' ? item.slice(0, 16) : '[invalid]')
        : null,
      hostNetwork: typeof pod.InfraConfig?.HostNetwork === 'boolean' ? pod.InfraConfig.HostNetwork : null,
      publishedPortCount,
      restartPolicy: typeof pod.RestartPolicy === 'string' ? pod.RestartPolicy.slice(0, 32) : null,
      cgroupParent: typeof pod.CgroupParent === 'string' ? pod.CgroupParent.slice(0, 64) : null,
    },
    inventory: {
      declaredCount: Number.isInteger(pod.NumContainers) ? pod.NumContainers : null,
      containers: Array.isArray(pod.Containers) ? pod.Containers.slice(0, 4).map((container) => ({
        id: typeof (container.Id ?? container.id) === 'string' ? (container.Id ?? container.id).slice(0, 12) : null,
        state: typeof (container.State ?? container.state) === 'string' ? (container.State ?? container.state).slice(0, 16) : null,
      })) : null,
      truncated: Array.isArray(pod.Containers) && pod.Containers.length > 4,
    },
  };
}

export function summarizeProjectPodInfraInspection(value) {
  let infra;
  try { infra = onePod(value); } catch { return null; }
  const bindings = infra.HostConfig?.PortBindings;
  const publishedPortCount = bindings && typeof bindings === 'object'
    ? Object.values(bindings).reduce((total, items) => total + (Array.isArray(items) ? items.length : 0), 0)
    : 0;
  return {
    id: typeof infra.Id === 'string' ? infra.Id.slice(0, 64) : null,
    podId: typeof infra.Pod === 'string' ? infra.Pod.slice(0, 64) : null,
    isInfra: infra.IsInfra === true,
    networkMode: typeof infra.HostConfig?.NetworkMode === 'string' ? infra.HostConfig.NetworkMode.slice(0, 128) : null,
    usernsMode: typeof infra.HostConfig?.UsernsMode === 'string' ? infra.HostConfig.UsernsMode.slice(0, 128) : null,
    projectScopedKeepId: hasProjectScopedKeepIdUserNamespace(infra.HostConfig),
    publishedPortCount,
  };
}

export function validateProjectPodInspection(value, repositoryId) {
  const pod = onePod(value);
  const expectedName = projectPodName(repositoryId);
  if (pod.Name !== expectedName) throw new Error('Project pod name does not match its repository identity');
  if (typeof pod.Id !== 'string' || !/^[a-f0-9]{64}$/i.test(pod.Id)) throw new Error('Project pod ID is invalid');
  if (pod.Labels?.[LABEL_MANAGED] !== 'true' || pod.Labels?.[LABEL_REPOSITORY] !== repositoryId
    || pod.Labels?.[LABEL_NETWORK_POLICY] !== 'project-private-no-egress') {
    throw new Error('Project pod labels do not match the registered project identity and network policy');
  }
  if (pod.CreateInfra !== true || typeof pod.InfraContainerID !== 'string' || !/^[a-f0-9]{12,64}$/i.test(pod.InfraContainerID)) {
    throw new Error('Project pod must have a verified infrastructure container');
  }
  if (!Array.isArray(pod.SharedNamespaces) || pod.SharedNamespaces.length !== PROJECT_POD_SHARED_NAMESPACES.length
    || PROJECT_POD_SHARED_NAMESPACES.some((namespace) => !pod.SharedNamespaces.includes(namespace))) {
    throw new Error('Project pod must share only its private network and project-scoped user namespaces');
  }
  if (pod.InfraConfig?.HostNetwork !== false) throw new Error('Project pod must not use host networking');
  const bindings = pod.InfraConfig?.PortBindings;
  if (bindings && Object.values(bindings).some((items) => Array.isArray(items) && items.length > 0)) {
    throw new Error('Project pod must not publish host ports');
  }
  if (pod.RestartPolicy !== 'unless-stopped') throw new Error('Project pod restart policy does not match the durable environment policy');
  if (pod.CgroupParent !== projectWorkloadCgroupParent()) {
    throw new Error('Project pod cgroup parent does not match the delegated runtime boundary');
  }
  if (!Array.isArray(pod.Containers)) throw new Error('Project pod inspection is missing its workload container inventory');
  const containers = pod.Containers.map((container) => {
    const id = container.Id ?? container.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) throw new Error('Project pod container inventory contains an invalid ID');
    return { id, state: container.State ?? container.state };
  });
  return {
    name: pod.Name,
    id: pod.Id,
    infraContainerId: pod.InfraContainerID,
    state: pod.State,
    sharedNamespaces: [...pod.SharedNamespaces],
    networkMode: 'none',
    networkPolicy: 'project-private-no-egress',
    containers,
  };
}

export function validateProjectPodMigrationInspection(value, repositoryId) {
  const pod = onePod(value);
  const expectedName = projectPodName(repositoryId);
  if (pod.Name !== expectedName) throw new Error('Project pod name does not match its repository identity');
  if (typeof pod.Id !== 'string' || !/^[a-f0-9]{64}$/i.test(pod.Id)) throw new Error('Project pod ID is invalid');
  if (pod.Labels?.[LABEL_MANAGED] !== 'true' || pod.Labels?.[LABEL_REPOSITORY] !== repositoryId
    || pod.Labels?.[LABEL_NETWORK_POLICY] !== 'project-private-no-egress') {
    throw new Error('Project pod labels do not match the registered project identity and network policy');
  }
  if (pod.CreateInfra !== true || typeof pod.InfraContainerID !== 'string' || !/^[a-f0-9]{12,64}$/i.test(pod.InfraContainerID)) {
    throw new Error('Project pod must have a verified infrastructure container');
  }
  if (!Array.isArray(pod.SharedNamespaces) || !pod.SharedNamespaces.includes('net')
    || pod.SharedNamespaces.some((item) => typeof item !== 'string')) {
    throw new Error('Legacy project pod namespace inventory is invalid');
  }
  if (pod.InfraConfig?.HostNetwork !== false) throw new Error('Project pod must not use host networking');
  const bindings = pod.InfraConfig?.PortBindings;
  if (bindings && Object.values(bindings).some((items) => Array.isArray(items) && items.length > 0)) {
    throw new Error('Project pod must not publish host ports');
  }
  if (pod.RestartPolicy !== 'unless-stopped') throw new Error('Project pod restart policy does not match the durable environment policy');
  if (![projectWorkloadCgroupParent(), 'vps.slice', legacyProjectWorkloadCgroupParent()].includes(pod.CgroupParent)) {
    throw new Error('Project pod cgroup parent is not an approved managed workload boundary');
  }
  if (!Array.isArray(pod.Containers)) throw new Error('Project pod inspection is missing its workload container inventory');
  const containers = pod.Containers.map((container) => {
    const id = container.Id ?? container.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) throw new Error('Project pod container inventory contains an invalid ID');
    return { id, state: container.State ?? container.state };
  });
  if (new Set(containers.map((container) => container.id)).size !== containers.length) {
    throw new Error('Legacy project pod inventory contains duplicate container identities');
  }
  if (containers.filter((container) => container.id === pod.InfraContainerID).length !== 1) {
    throw new Error('Legacy project pod inventory does not include exactly one infrastructure container');
  }
  return {
    name: pod.Name, id: pod.Id, infraContainerId: pod.InfraContainerID,
    state: pod.State, sharedNamespaces: [...pod.SharedNamespaces],
    cgroupParent: pod.CgroupParent, containers,
  };
}

export function validateProjectPodRemovalInspection(value, repositoryId) {
  const pod = onePod(value);
  const expectedName = projectPodName(repositoryId);
  if (pod.Name !== expectedName) throw new Error('Project pod name does not match its repository identity');
  if (typeof pod.Id !== 'string' || !/^[a-f0-9]{64}$/i.test(pod.Id)) throw new Error('Project pod ID is invalid');
  if (pod.Labels?.[LABEL_MANAGED] !== 'true' || pod.Labels?.[LABEL_REPOSITORY] !== repositoryId
    || pod.Labels?.[LABEL_NETWORK_POLICY] !== 'project-private-no-egress') {
    throw new Error('Project pod labels do not match the registered project identity and network policy');
  }
  if (pod.CreateInfra !== true || typeof pod.InfraContainerID !== 'string' || !/^[a-f0-9]{12,64}$/i.test(pod.InfraContainerID)) {
    throw new Error('Project pod must have a verified infrastructure container');
  }
  if (pod.InfraConfig?.HostNetwork !== false) throw new Error('Project pod must not use host networking');
  const bindings = pod.InfraConfig?.PortBindings;
  if (bindings && Object.values(bindings).some((items) => Array.isArray(items) && items.length > 0)) {
    throw new Error('Project pod must not publish host ports');
  }
  if (pod.RestartPolicy !== 'unless-stopped') throw new Error('Project pod restart policy does not match the durable environment policy');
  // Legacy pods may only pass this removal-only validator so the supported
  // deprovision path can remove them. Normal inspection/start validation stays
  // pinned to the current systemd-managed workload slice and never accepts legacy parents.
  if (![projectWorkloadCgroupParent(), 'vps.slice', legacyProjectWorkloadCgroupParent()].includes(pod.CgroupParent)) {
    throw new Error('Project pod cgroup parent is not an approved managed workload boundary');
  }
  if (!Array.isArray(pod.Containers)) throw new Error('Project pod inspection is missing its workload container inventory');
  const containers = pod.Containers.map((container) => {
    const id = container.Id ?? container.id;
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/i.test(id)) throw new Error('Project pod container inventory contains an invalid ID');
    return { id, state: container.State ?? container.state };
  });
  if (new Set(containers.map((container) => container.id)).size !== containers.length) {
    throw new Error('Project pod removal inventory contains duplicate container identities');
  }
  if (containers.filter((container) => container.id === pod.InfraContainerID).length !== 1) {
    throw new Error('Project pod removal inventory must contain exactly one infrastructure container');
  }
  return {
    name: pod.Name,
    id: pod.Id,
    infraContainerId: pod.InfraContainerID,
    state: pod.State,
    containers,
  };
}

export function validateProjectPodInfraInspection(value, pod) {
  const infra = onePod(value);
  if (infra.Id !== pod.infraContainerId || infra.Pod !== pod.id || infra.IsInfra !== true) {
    throw new Error('Project pod infrastructure container identity does not match the pod');
  }
  if (infra.HostConfig?.NetworkMode !== 'none') throw new Error('Project pod infrastructure container must use network=none');
  if (!hasProjectScopedKeepIdUserNamespace(infra.HostConfig)) {
    throw new Error('Project pod infrastructure container must use private project-scoped keep-id UID/GID mappings');
  }
  const bindings = infra.HostConfig?.PortBindings;
  if (bindings && Object.values(bindings).some((items) => Array.isArray(items) && items.length > 0)) {
    throw new Error('Project pod infrastructure container must not publish host ports');
  }
  return true;
}

export function validateProjectPodMemberInspection(value, pod) {
  const member = onePod(value);
  if (member.Pod !== pod.id || member.IsInfra === true) throw new Error('Project workload is not a member of its registered project pod');
  if (member.HostConfig?.NetworkMode !== `container:${pod.infraContainerId}`) {
    throw new Error('Project workload is not sharing the isolated project pod network namespace');
  }
  const bindings = member.HostConfig?.PortBindings;
  if (bindings && Object.values(bindings).some((items) => Array.isArray(items) && items.length > 0)) {
    throw new Error('Project workload must not publish host ports');
  }
  return true;
}

export function buildProjectPodMemberArgs(podName) {
  if (typeof podName !== 'string' || !POD_NAME.test(podName)) throw new Error('Invalid project pod name');
  // Deliberately omit --network: Podman then joins the pod's network namespace.
  return ['--pod', podName];
}
