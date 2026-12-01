#!/usr/bin/node
import {execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const roots=['/var/lib/vps-mcp/task-workspaces/worktrees','/var/lib/vps-mcp-development/task-workspaces/worktrees','/srv/vps-mcp-workspaces'];
const mapFile='/etc/vps-sandbox/project-quotas.json';
const stagingRoot='/var/lib/vps-sandbox-mounts';
const sharedMysqlRoot='/var/lib/vps-sandbox/shared-services/mysql';
const sharedMysqlSocketRoot=path.join(sharedMysqlRoot,'socket');
const sharedMysqlDataRoot=path.join(sharedMysqlRoot,'data');
const sharedMysqlSecretsRoot=path.join(sharedMysqlRoot,'secrets');
const repoRe=/^[a-z0-9][a-z0-9._-]{1,199}$/i;
const uuidRe=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_RUNTIME_UID=10001;
const run=(cmd,args,timeout=30000)=>execFileSync(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout,env:{PATH:'/usr/sbin:/usr/bin:/sbin:/bin'}}).trim();
export function isMountpoint(target, execFile=execFileSync){try{execFile('/usr/bin/mountpoint',['-q',target],{stdio:'ignore',timeout:5000});return true;}catch(e){if(e.status===1||e.status===32)return false;throw e;}}
// Project containers run as UID 10001 inside Podman's rootless user namespace.
// Host ACLs must target its subordinate-ID mapping, not the vps-sandbox host UID.
export function projectRuntimeSubuidRange(subuidRecords){
 const matches=String(subuidRecords).split(/\r?\n/).map((line)=>line.trim()).filter(Boolean).map((line)=>line.split(':')).filter(([name])=>name==='vps-sandbox');
 if(matches.length!==1||matches[0].length!==3)throw Error('vps-sandbox must have exactly one subordinate UID range');
 const start=Number(matches[0][1]);const count=Number(matches[0][2]);
 if(!Number.isSafeInteger(start)||start<1||!Number.isSafeInteger(count)||count<1||!Number.isSafeInteger(start+count))throw Error('vps-sandbox subordinate UID range does not cover the project runtime UID');
 return {start,count,end:start+count};
}
export function projectRuntimeHostUid(subuidRecords,containerUid=PROJECT_RUNTIME_UID){
 if(!Number.isInteger(containerUid)||containerUid<0)throw Error('Project runtime container UID is invalid');
 const range=projectRuntimeSubuidRange(subuidRecords);
 if(containerUid>=range.count)throw Error('vps-sandbox subordinate UID range does not cover the project runtime UID');
 return range.start+containerUid;
}
export function projectRuntimeStaleUidAclEntries(aclText,range,keepUid=null){
 const matches=String(aclText).split(/\r?\n/).map((line)=>/^(?:default:)?user:(\d+):/.exec(line)).filter(Boolean);
 return [...new Set(matches.map((match)=>Number(match[1])).filter((uid)=>Number.isSafeInteger(uid)&&uid>=range.start&&uid<range.end&&uid!==keepUid))].sort((a,b)=>a-b);
}
export function projectDirectoryAclIsSafe(aclText){
 const lines=String(aclText).split(/\r?\n/);
 const required=['group::','other::'];
 for(const prefix of required){if(!lines.some((line)=>line.startsWith(prefix)))return false;}
 return lines.every((line)=>{
  if(!/^(?:default:)?(?:group:|other:)/.test(line))return true;
  const permissions=line.slice(line.lastIndexOf(':')+1);
  return !permissions.includes('w');
 });
}
function projectRuntimeSubuidRangeFromSystem(){return projectRuntimeSubuidRange(fs.readFileSync('/etc/subuid','utf8'));}
function projectRuntimeHostUidFromSystem(){return projectRuntimeHostUid(fs.readFileSync('/etc/subuid','utf8'));}
function grantSharedMysqlSocketTraversal(){
 const runtimeUid=projectRuntimeHostUidFromSystem();
 reconcileProjectRuntimeAclTree(sharedMysqlSocketRoot,runtimeUid);
 run('/usr/bin/setfacl',['-m','u:'+runtimeUid+':--x',sharedMysqlSocketRoot]);
 const acl=run('/usr/bin/getfacl',['-cp',sharedMysqlSocketRoot]);
 if(!acl.split(/\r?\n/).includes('user:'+runtimeUid+':--x'))throw Error('Shared MySQL socket directory does not grant the mapped application UID traversal-only access');
}
// Keep the runtime manager's access and grant the mapped non-root app UID read-only access.
function reconcileProjectRuntimeEnvironmentAccess(runtimeEnv){
 const hostUid=projectRuntimeHostUidFromSystem();
 reconcileProjectRuntimeAclTree(runtimeEnv,hostUid);
 run('/usr/bin/setfacl',['-m','u:'+hostUid+':r--',runtimeEnv]);
 const verified=run('/usr/bin/getfacl',['-cp',runtimeEnv]);
 if(!verified.split(/\r?\n/).includes('user:'+hostUid+':r--'))throw Error('Project runtime environment ACL does not grant the mapped application UID read access');
}
export function applyWorkspaceProjectQuota(repositoryId,worktreeId,diskMiB){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(worktreeId))throw Error('Invalid repository or worktree identity');
 if(!Number.isInteger(diskMiB)||diskMiB<128||diskMiB>102400)throw Error('diskMiB must be between 128 and 102400');
 let workspace;
 for(const root of roots){const candidate=path.join(root,repositoryId,worktreeId);try{const stat=fs.lstatSync(candidate);if(stat.isDirectory()&&!stat.isSymbolicLink()&&fs.realpathSync(candidate)===candidate){workspace=candidate;break;}}catch{}}
 if(!workspace)throw Error('Workspace must be a canonical directory under an approved task-worktree root');
 const workspaceMount=run('/usr/bin/findmnt',['-n','-o','TARGET','-T',workspace]);
 const type=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T',workspace]);
 const opts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T',workspace]).split(',');
 const workspaceDevice=run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T',workspace]);
 let mount=workspaceMount;
 if(workspaceMount!=='/' && workspaceDevice===run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T','/'])){
  const rootType=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T','/']);
  const rootOpts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T','/']).split(',');
  if(rootType!=='ext4'||!rootOpts.some(x=>x==='prjquota'||x==='pquota'))throw Error('Underlying root filesystem does not support project quotas');
  mount='/';
 }else if(type!=='ext4'||!opts.some(x=>x==='prjquota'||x==='pquota')){
  throw Error('Hard quotas unavailable: filesystem must be ext4 mounted with prjquota');
 }
 const identity=repositoryId+'/'+worktreeId;
 const id=Math.max(10000,Number.parseInt(createHash('sha256').update(identity).digest('hex').slice(0,8),16)&0x7fffffff);
 fs.mkdirSync(path.dirname(mapFile),{recursive:true,mode:0o750});
 let registry={};try{const st=fs.lstatSync(mapFile);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||(st.mode&0o077)!==0)throw Error('Unsafe quota registry');registry=JSON.parse(fs.readFileSync(mapFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 for(const [otherId,other] of Object.entries(registry))if(Number(otherId)===id&&other!==identity)throw Error('Project quota ID collision');
 run('/usr/bin/find',['-P',workspace,'-xdev','(', '-type','f','-o','-type','d',')','-exec','/usr/bin/chattr','-p',String(id),'{}','+'],120000);
 run('/usr/bin/chattr',['+P',workspace]);
 run('/usr/sbin/setquota',['-P',String(id),'0',String(diskMiB*1024),'0','0',mount]);
 registry[String(id)]=identity;
 const tmp=mapFile+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(registry,null,2)+String.fromCharCode(10),{mode:0o600,flag:'wx'});fs.renameSync(tmp,mapFile);fs.chownSync(mapFile,0,0);fs.chmodSync(mapFile,0o600);
 return {ok:true,projectId:id,repositoryId,worktreeId,diskMiB,mountpoint:mount,filesystem:type,enforcement:'ext4-project-quota'};
}


export function applyProjectEnvironmentQuota(repositoryId,environmentId,diskMiB){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(environmentId))throw Error('Invalid project environment identity');
 if(!Number.isInteger(diskMiB)||diskMiB<128||diskMiB>102400)throw Error('diskMiB must be between 128 and 102400');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const environment=path.join(configured.root,repositoryId);
 const st=fs.lstatSync(environment);
 if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(environment)!==environment)throw Error('Project environment must be a canonical directory under the approved project root');
 if(st.uid!==Number(run('/usr/bin/id',['-u',configured.owner]))||(st.mode&0o002)!==0)throw Error('Project environment root has unexpected ownership or world-writable permissions');
 const workspaceMount=run('/usr/bin/findmnt',['-n','-o','TARGET','-T',environment]);
 const type=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T',environment]);
 const opts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T',environment]).split(',');
 const device=run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T',environment]);
 let mount=workspaceMount;
 if(workspaceMount!=='/'&&device===run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T','/'])){
  const rootType=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T','/']);
  const rootOpts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T','/']).split(',');
  if(rootType!=='ext4'||!rootOpts.some(x=>x==='prjquota'||x==='pquota'))throw Error('Underlying root filesystem does not support project quotas');
  mount='/';
 }else if(type!=='ext4'||!opts.some(x=>x==='prjquota'||x==='pquota')){
  throw Error('Hard project environment quotas unavailable: filesystem must be ext4 mounted with prjquota');
 }
 const identity='project-environment/'+repositoryId+'/'+environmentId;
 const id=Math.max(10000,Number.parseInt(createHash('sha256').update(identity).digest('hex').slice(0,8),16)&0x7fffffff);
 fs.mkdirSync(path.dirname(mapFile),{recursive:true,mode:0o750});
 let registry={};try{const mapStat=fs.lstatSync(mapFile);if(!mapStat.isFile()||mapStat.isSymbolicLink()||mapStat.uid!==0||(mapStat.mode&0o077)!==0)throw Error('Unsafe quota registry');registry=JSON.parse(fs.readFileSync(mapFile,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 for(const [otherId,other] of Object.entries(registry))if(Number(otherId)===id&&other!==identity)throw Error('Project quota ID collision');
 run('/usr/bin/find',['-P',environment,'-xdev','(','-type','f','-o','-type','d',')','-exec','/usr/bin/chattr','-p',String(id),'{}','+'],120000);
 run('/usr/bin/chattr',['+P',environment]);
 run('/usr/sbin/setquota',['-P',String(id),'0',String(diskMiB*1024),'0','0',mount]);
 registry[String(id)]=identity;
 const tmp=mapFile+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(registry,null,2)+String.fromCharCode(10),{mode:0o600,flag:'wx'});fs.renameSync(tmp,mapFile);fs.chownSync(mapFile,0,0);fs.chmodSync(mapFile,0o600);
 return {ok:true,projectId:id,repositoryId,environmentId,diskMiB,mountpoint:mount,filesystem:type,enforcement:'ext4-project-quota'};
}


export function validateSharedMysqlQuotaSize(diskMiB){
 if(!Number.isInteger(diskMiB)||diskMiB<128||diskMiB>102400)throw Error('Shared MySQL disk quota must be between 128 and 102400 MiB');
 return diskMiB;
}
function applySharedMysqlProjectQuota(target,identity,diskMiB,recursive=true){
 validateSharedMysqlQuotaSize(diskMiB);
 canonicalDirectory(target,'Shared MySQL quota target');
 const uid=Number(run('/usr/bin/id',['-u','vps-sandbox']));
 const gid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 const st=fs.lstatSync(target);if(st.uid!==uid||st.gid!==gid||(st.mode&0o002)!==0)throw Error('Shared MySQL quota target has unexpected ownership or world-writable permissions');
 const workspaceMount=run('/usr/bin/findmnt',['-n','-o','TARGET','-T',target]);
 const type=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T',target]);
 const opts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T',target]).split(',');
 const device=run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T',target]);
 let mount=workspaceMount;
 if(workspaceMount!=='/'&&device===run('/usr/bin/findmnt',['-n','-o','MAJ:MIN','-T','/'])){
  const rootType=run('/usr/bin/findmnt',['-n','-o','FSTYPE','-T','/']);
  const rootOpts=run('/usr/bin/findmnt',['-n','-o','OPTIONS','-T','/']).split(',');
  if(rootType!=='ext4'||!rootOpts.some(x=>x==='prjquota'||x==='pquota'))throw Error('Shared MySQL hard quotas unavailable: underlying root filesystem must be ext4 mounted with prjquota');
  mount='/';
 }else if(type!=='ext4'||!opts.some(x=>x==='prjquota'||x==='pquota'))throw Error('Shared MySQL hard quotas unavailable: filesystem must be ext4 mounted with prjquota');
 const id=Math.max(10000,Number.parseInt(createHash('sha256').update(identity).digest('hex').slice(0,8),16)&0x7fffffff);
 fs.mkdirSync(path.dirname(mapFile),{recursive:true,mode:0o750});
 let registry={};try{const mapStat=fs.lstatSync(mapFile);if(!mapStat.isFile()||mapStat.isSymbolicLink()||mapStat.uid!==0||(mapStat.mode&0o077)!==0)throw Error('Unsafe quota registry');registry=JSON.parse(fs.readFileSync(mapFile,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
 for(const [otherId,other] of Object.entries(registry))if(Number(otherId)===id&&other!==identity)throw Error('Shared MySQL project quota ID collision');
 if(recursive)run('/usr/bin/find',['-P',target,'-xdev','(','-type','f','-o','-type','d',')','-exec','/usr/bin/chattr','-p',String(id),'{}','+'],120000);
 else run('/usr/bin/find',['-P',target,'-mindepth','1','-maxdepth','1','-type','f','-exec','/usr/bin/chattr','-p',String(id),'{}','+'],120000);
 run('/usr/bin/chattr',['-p',String(id),target]);
 run('/usr/bin/chattr',['+P',target]);
 run('/usr/sbin/setquota',['-P',String(id),'0',String(diskMiB*1024),'0','0',mount]);
 registry[String(id)]=identity;
 const temporary=mapFile+'.'+process.pid+'.shared.tmp';fs.writeFileSync(temporary,JSON.stringify(registry,null,2)+String.fromCharCode(10),{mode:0o600,flag:'wx'});fs.renameSync(temporary,mapFile);fs.chownSync(mapFile,0,0);fs.chmodSync(mapFile,0o600);
 return {projectId:id,diskMiB,mountpoint:mount,filesystem:type,enforcement:'ext4-project-quota'};
}
function applySharedMysqlServiceQuota(diskMiB){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 return applySharedMysqlProjectQuota(sharedMysqlDataRoot,'shared-service/mysql/v1',diskMiB,false);
}
export function applySharedMysqlProjectDatabaseQuota(repositoryId,diskMiB){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId))throw Error('Invalid shared MySQL repository identity');
 const suffix=createHash('sha256').update(repositoryId).digest('hex').slice(0,24);
 const target=path.join(sharedMysqlDataRoot,'project_'+suffix);
 return applySharedMysqlProjectQuota(target,'shared-mysql-database/'+repositoryId,diskMiB);
}

export function stageWorkspaceMount(repositoryId,worktreeId,workloadId){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(worktreeId)||!uuidRe.test(workloadId))throw Error('Invalid staging identity');
 const workspace=resolveWorkspace(repositoryId,worktreeId);
 const target=path.join(stagingRoot,repositoryId,worktreeId,workloadId);
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 fs.mkdirSync(stagingRoot,{recursive:true,mode:0o750});
 for(const directory of [stagingRoot,path.join(stagingRoot,repositoryId),path.join(stagingRoot,repositoryId,worktreeId)]){fs.mkdirSync(directory,{recursive:true,mode:0o750});const entry=fs.lstatSync(directory);if(!entry.isDirectory()||entry.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error('Unsafe staging directory');fs.chownSync(directory,0,sandboxGid);fs.chmodSync(directory,0o750);}
 try{fs.mkdirSync(target,{mode:0o750});}catch(e){if(e.code!=='EEXIST')throw e;}
 const st=fs.lstatSync(target);if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe staging target');
 const mounted=isMountpoint(target);
 if(mounted){const source=run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000);if(path.resolve(source)!==workspace)throw Error('Staging target is mounted from a different workspace');}
 else run('/usr/bin/mount',['--bind',workspace,target],30000);
 if(!isMountpoint(target))throw Error('Staging mount did not become visible in the host mount namespace');
 return {ok:true,repositoryId,worktreeId,workloadId,stagedPath:target};
}
export function unstageWorkspaceMount(repositoryId,worktreeId,workloadId){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(worktreeId)||!uuidRe.test(workloadId))throw Error('Invalid staging identity');
 const candidates=roots.map(root=>path.join(root,repositoryId,worktreeId));
 const target=path.join(stagingRoot,repositoryId,worktreeId,workloadId);
 let targetStat;try{targetStat=fs.lstatSync(target);}catch(e){if(e.code!=='ENOENT')throw e;}
 if(targetStat&&(!targetStat.isDirectory()||targetStat.isSymbolicLink()||fs.realpathSync(target)!==target))throw Error('Unsafe staging target');
 const mounted=Boolean(targetStat)&&isMountpoint(target);
 if(mounted){
  const source=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
  if(!candidates.includes(source))throw Error('Refusing to unmount a staging target with a different source');
  run('/usr/bin/umount',['--',target],30000);
 }
 try{fs.rmdirSync(target);}catch(e){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(e.code))throw e;}
 return {ok:true,repositoryId,worktreeId,workloadId,unstaged:true};
}
function resolveWorkspace(repositoryId,worktreeId){
 for(const candidate of roots.map(root=>path.join(root,repositoryId,worktreeId))){try{const st=fs.lstatSync(candidate);if(st.isDirectory()&&!st.isSymbolicLink()&&fs.realpathSync(candidate)===candidate)return candidate;}catch{}}
 throw Error('Workspace must be a canonical directory under an approved task-worktree root');
}


export function configuredProjectEnvironmentRoots(env=process.env){
 let entries;
 if(env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON){
  try{entries=JSON.parse(env.VPS_SANDBOX_PROJECT_ENV_ROOTS_JSON);}catch{throw Error('Project environment roots configuration must be valid JSON');}
  if(!Array.isArray(entries)||entries.length<1||entries.length>8)throw Error('Project environment roots configuration must contain between one and eight roots');
 }else entries=[{root:env.VPS_SANDBOX_PROJECT_ENV_ROOT||'/var/lib/vps-mcp/project-environments',owner:env.VPS_SANDBOX_PROJECT_ENV_OWNER||'vps-mcp'}];
 const seen=new Set();
 return entries.map(entry=>{
  if(!entry||typeof entry!=='object'||Array.isArray(entry)||typeof entry.root!=='string'||typeof entry.owner!=='string')throw Error('Project environment root entry is invalid');
  const root=path.resolve(entry.root),owner=entry.owner;
  if(!path.isAbsolute(entry.root)||entry.root.includes(',')||!/^\/[A-Za-z0-9._/-]+$/.test(entry.root)||!/^([a-z_][a-z0-9_-]{0,31})$/.test(owner))throw Error('Project environment root or owner is invalid');
  if(seen.has(root))throw Error('Project environment roots must be unique');seen.add(root);
  return {root,owner};
 });
}
export function projectEnvironmentMissingNoop(repositoryId,workloadId,options={}){
 if(!repoRe.test(repositoryId)||!uuidRe.test(workloadId))throw Error('Invalid project staging identity');
 const entries=options.roots??configuredProjectEnvironmentRoots();
 const matches=[];
 for(const entry of entries){
  const rootStat=fs.lstatSync(entry.root);
  if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||fs.realpathSync(entry.root)!==entry.root)throw Error('Approved project environment root is not a canonical real directory');
  const candidate=path.join(entry.root,repositoryId);
  try{const stat=fs.lstatSync(candidate);if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(candidate)!==candidate)throw Error('Project environment is not a canonical real directory');matches.push(entry);}
  catch(error){if(error.code!=='ENOENT')throw error;}
 }
 if(matches.length>1)throw Error('Project environment repository exists under multiple approved roots; refusing ambiguous ownership');
 if(matches.length===1)return false;
 const root=options.stagingRoot??stagingRoot;
 const base=path.join(root,'projects',repositoryId,workloadId);
 for(const directory of [root,path.join(root,'projects'),path.join(root,'projects',repositoryId)]){
  try{const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error('Unsafe project staging directory');}
  catch(error){if(error.code!=='ENOENT')throw error;}
 }
 try{fs.lstatSync(base);throw Error('Project staging area remains without its approved environment; refusing already-unstaged result');}
 catch(error){if(error.code!=='ENOENT')throw error;}
 if((options.isMountpoint??isMountpoint)(base))throw Error('Project staging path is still a mountpoint; refusing already-unstaged result');
 return true;
}
function projectEnvironmentRootForRepository(repositoryId){
 const matches=[];
 for(const entry of configuredProjectEnvironmentRoots()){
  const candidate=path.join(entry.root,repositoryId);
  try{const st=fs.lstatSync(candidate);if(st.isDirectory()&&!st.isSymbolicLink()&&fs.realpathSync(candidate)===candidate)matches.push(entry);}catch(e){if(e.code!=='ENOENT')throw e;}
 }
 if(matches.length===0)throw Error('Project environment must exist under an approved project root');
 if(matches.length!==1)throw Error('Project environment repository exists under multiple approved roots; refusing ambiguous ownership');
 return matches[0];
}
function safeReleaseId(value){if(typeof value!=='string'||!uuidRe.test(value))throw Error('Invalid project release identity');return value.toLowerCase();}
function canonicalDirectory(value,label){
 const st=fs.lstatSync(value);
 if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(value)!==value)throw Error(label+' must be a canonical real directory');
 return value;
}
export function resolveProjectServicePaths(repositoryId,releaseId){
 if(!repoRe.test(repositoryId))throw Error('Invalid repository ID');
 safeReleaseId(releaseId);
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const root=configured.root;
 if(!path.isAbsolute(root)||root.includes(','))throw Error('Project environment root is invalid');
 canonicalDirectory(root,'Project environment root');
 const environment=canonicalDirectory(path.join(root,repositoryId),'Project environment');
 const releases=canonicalDirectory(path.join(environment,'releases'),'Project releases directory');
 const release=canonicalDirectory(path.join(releases,releaseId),'Project release');
 const storage=canonicalDirectory(path.join(environment,'storage'),'Project storage directory');
 const cache=canonicalDirectory(path.join(environment,'cache'),'Project cache directory');
 const logs=canonicalDirectory(path.join(environment,'logs'),'Project logs directory');
 return {environment,release,storage,cache,logs,runtimeConfig:path.join(environment,'secrets','application')};
}
function assertProjectEnvironmentOwnership(sources,repositoryId){
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const expectedUid=Number(run('/usr/bin/id',['-u',configured.owner]));
 const expectedGid=Number(run('/usr/bin/id',['-g',configured.owner]));
 for(const [label,directory] of [
  ['project environment root',configured.root],['repository environment',sources.environment],
  ['project release',sources.release],['project storage',sources.storage],['project cache',sources.cache],['project logs',sources.logs],
 ]){
  const stat=fs.lstatSync(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error(label+' is not a canonical real directory');
  if(stat.uid!==expectedUid||stat.gid!==expectedGid||(stat.mode&0o002)!==0||!projectDirectoryAclIsSafe(run('/usr/bin/getfacl',['-cp',directory])))throw Error(label+' has unexpected ownership or unsafe group/other ACL permissions');
 }
}

export function projectServiceMountpointPlan(release,storage){
 if(!path.isAbsolute(release)||!path.isAbsolute(storage))throw Error('Project service mountpoint roots must be absolute paths');
 return {
  releaseStorage:path.join(release,'storage'),
  releaseBootstrap:path.join(release,'bootstrap'),
  releaseCache:path.join(release,'bootstrap','cache'),
  storageLogs:path.join(storage,'logs'),
 };
}
function ensureProjectServiceMountpointDirectory(directory,ownerUid,ownerGid,mode,label){
 let stat;
 try{stat=fs.lstatSync(directory);}
 catch(error){
  if(error.code!=='ENOENT')throw error;
  fs.mkdirSync(directory,{mode});
  fs.chownSync(directory,ownerUid,ownerGid);
  fs.chmodSync(directory,mode);
  stat=fs.lstatSync(directory);
 }
 if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error(label+' must be a canonical real directory');
 if(stat.uid!==ownerUid||stat.gid!==ownerGid||(stat.mode&0o002)!==0||!projectDirectoryAclIsSafe(run('/usr/bin/getfacl',['-cp',directory])))throw Error(label+' has unexpected ownership or unsafe group/other ACL permissions');
}
function ensureProjectServiceMountpointDirectories(sources,repositoryId){
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const ownerUid=Number(run('/usr/bin/id',['-u',configured.owner]));
 const ownerGid=Number(run('/usr/bin/id',['-g',configured.owner]));
 const plan=projectServiceMountpointPlan(sources.release,sources.storage);
 ensureProjectServiceMountpointDirectory(plan.releaseStorage,ownerUid,ownerGid,0o755,'Project release storage mountpoint');
 ensureProjectServiceMountpointDirectory(plan.releaseBootstrap,ownerUid,ownerGid,0o755,'Project release bootstrap mountpoint');
 ensureProjectServiceMountpointDirectory(plan.releaseCache,ownerUid,ownerGid,0o755,'Project release cache mountpoint');
 ensureProjectServiceMountpointDirectory(plan.storageLogs,ownerUid,ownerGid,0o770,'Project persistent storage logs mountpoint');
 return plan;
}

export function projectRuntimeAclPlan(repositoryId,releaseId){
 const sources=resolveProjectServicePaths(repositoryId,releaseId);
 return {readOnly:[sources.release],writable:[sources.storage,sources.cache,sources.logs]};
}
// The app release is mounted read-only. Point .env at a file mounted under /tmp,
// whose tmpfs parent is writable while crun prepares the nested bind mount.
export function ensureProjectRuntimeEnvSymlink(release){
 const releaseStat=fs.lstatSync(release);
 if(!releaseStat.isDirectory()||releaseStat.isSymbolicLink()||fs.realpathSync(release)!==release)throw Error('Project release must be a canonical real directory');
 const target=path.join(release,'.env');
 const containerTarget='/tmp/vps-mcp-runtime.env';
 try{
  const stat=fs.lstatSync(target);
  if(stat.isSymbolicLink()){
   if(fs.readlinkSync(target)!==containerTarget)throw Error('Project release .env symlink does not target the isolated runtime environment mount');
   return {path:target,created:false};
  }
  if(!stat.isFile()||stat.size!==0||stat.uid!==releaseStat.uid||stat.gid!==releaseStat.gid||(stat.mode&0o022)!==0)throw Error('Project release .env must be an empty regular file or the canonical runtime environment symlink');
  fs.unlinkSync(target);
 }catch(error){if(error.code!=='ENOENT')throw error;}
 fs.symlinkSync(containerTarget,target);
 try{fs.lchownSync(target,releaseStat.uid,releaseStat.gid);}catch(error){fs.unlinkSync(target);throw error;}
 return {path:target,created:true};
}
function ensureProjectMountpointDirectory(parent,relativePath,label){
 const parentStat=fs.lstatSync(parent);
 if(!parentStat.isDirectory()||parentStat.isSymbolicLink()||fs.realpathSync(parent)!==parent)throw Error(label+' parent must be a canonical real directory');
 let current=parent;
 for(const part of relativePath.split('/')){
  if(!part||part==='.'||part==='..')throw Error(label+' path is invalid');
  current=path.join(current,part);
  try{fs.mkdirSync(current,{mode:0o750});fs.chownSync(current,parentStat.uid,parentStat.gid);fs.chmodSync(current,0o750);}
  catch(error){if(error.code!=='EEXIST')throw error;}
  const stat=fs.lstatSync(current);
  if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(current)!==current)throw Error(label+' must be a canonical real directory');
 }
 return current;
}
export function ensureProjectServiceMountpoints(release,storage){
 for(const [directory,label] of [[release,'Project release'],[storage,'Project storage']]){
  const stat=fs.lstatSync(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error(label+' must be a canonical real directory');
 }
 const releaseStorage=ensureProjectMountpointDirectory(release,'storage','Project release storage mountpoint');
 const cache=ensureProjectMountpointDirectory(release,'bootstrap/cache','Project bootstrap cache mountpoint');
 for(const relative of ['app','app/public','framework','framework/cache','framework/cache/data','framework/sessions','framework/testing','framework/views','logs']){
  ensureProjectMountpointDirectory(storage,relative,'Persistent Laravel storage directory');
 }
 return {storage:releaseStorage,cache,persistentStorage:storage};
}
function revokeMappedUidAclTree(directory,uid){
 const checks='if /usr/bin/getfacl -cp \"$p\" | /usr/bin/grep -q \"^user:'+uid+':\"; then /usr/bin/setfacl -x u:'+uid+' \"$p\"; fi; if [ -d \"$p\" ] && /usr/bin/getfacl -cp \"$p\" | /usr/bin/grep -q \"^default:user:'+uid+':\"; then /usr/bin/setfacl -x d:u:'+uid+' \"$p\"; fi;';
 run('/usr/bin/find',[directory,'-xdev','(','-type','f','-o','-type','d',')','-exec','/bin/sh','-c','for p do '+checks+' done','sh','{}','+'],120000);
}
function reconcileProjectRuntimeAclTree(directory,keepUid){
 const range=projectRuntimeSubuidRangeFromSystem();
 const acl=run('/usr/bin/getfacl',['-cp',directory]);
 for(const uid of projectRuntimeStaleUidAclEntries(acl,range,keepUid))revokeMappedUidAclTree(directory,uid);
}
export function ensureProjectServiceMountTargets(release,storage){
 const releaseStat=fs.lstatSync(release);
 if(!releaseStat.isDirectory()||releaseStat.isSymbolicLink()||fs.realpathSync(release)!==release)throw Error('Project release must be a canonical real directory');
 const storageStat=fs.lstatSync(storage);
 if(!storageStat.isDirectory()||storageStat.isSymbolicLink()||fs.realpathSync(storage)!==storage)throw Error('Project storage must be a canonical real directory');
 const ensureDirectory=(base,relative,owner)=>{
  let current=base;
  for(const segment of relative.split('/')){
   current=path.join(current,segment);
   try{fs.mkdirSync(current,{mode:0o755});fs.chownSync(current,owner.uid,owner.gid);}
   catch(error){if(error.code!=='EEXIST')throw error;}
   const stat=fs.lstatSync(current);
   if(!stat.isDirectory()||stat.isSymbolicLink()||fs.realpathSync(current)!==current
     ||stat.uid!==owner.uid||stat.gid!==owner.gid)throw Error('Project-service mountpoint must be a canonical directory owned by its project source');
  }
  return current;
 };
 return {
  releaseStorage:ensureDirectory(release,'storage',releaseStat),
  releaseCache:ensureDirectory(release,'bootstrap/cache',releaseStat),
  storageLogs:ensureDirectory(storage,'logs',storageStat),
 };
}

function grantProjectRuntimeAccess(repositoryId,releaseId){
 const plan=projectRuntimeAclPlan(repositoryId,releaseId);
 const runtimeUid=projectRuntimeHostUidFromSystem();
 for(const directory of [...plan.readOnly,...plan.writable])reconcileProjectRuntimeAclTree(directory,runtimeUid);
 for(const directory of plan.readOnly)run('/usr/bin/setfacl',['-R','-m','u:vps-sandbox:rX','-m','u:'+runtimeUid+':rX',directory],120000);
 for(const directory of plan.writable){
  run('/usr/bin/setfacl',['-R','-m','u:vps-sandbox:rwX','-m','u:'+runtimeUid+':rwX',directory],120000);
  run('/usr/bin/setfacl',['-m','d:u:vps-sandbox:rwX','-m','d:u:'+runtimeUid+':rwX',directory]);
  run('/usr/bin/find',[directory,'-type','d','-exec','/usr/bin/setfacl','-m','d:u:vps-sandbox:rwX','-m','d:u:'+runtimeUid+':rwX','{}','+'],120000);
 }
}
function revokeAclTree(directory,defaultAcl,runtimeUid){
 const prefix=defaultAcl?'default:':'';
 const entries=[['^'+prefix+'user:vps-sandbox:','u:vps-sandbox'],['^'+prefix+'user:'+runtimeUid+':','u:'+runtimeUid]];
 const checks=entries.map(([expression,acl])=>'if /usr/bin/getfacl -cp "$p" | /usr/bin/grep -q "'+expression+'"; then /usr/bin/setfacl -x '+(defaultAcl?'d:':'')+acl+' "$p"; fi;').join(' ');
 run('/usr/bin/find',[directory,...(defaultAcl?['-type','d']:['(','-type','f','-o','-type','d',')']),'-exec','/bin/sh','-c','for p do '+checks+' done','sh','{}','+'],120000);
}
function revokeProjectRuntimeAccess(repositoryId,releaseId){
 const plan=projectRuntimeAclPlan(repositoryId,releaseId);
 const sources=resolveProjectServicePaths(repositoryId,releaseId);
 const runtimeUid=projectRuntimeHostUidFromSystem();
 for(const directory of [...plan.readOnly,...plan.writable])reconcileProjectRuntimeAclTree(directory,null);
 for(const directory of [...plan.readOnly,...plan.writable])revokeAclTree(directory,false,runtimeUid);
 for(const directory of plan.writable)revokeAclTree(directory,true,runtimeUid);
 const runtimeEnv=path.join(sources.runtimeConfig,'runtime.env');
 try{const stat=fs.lstatSync(runtimeEnv);if(stat.isFile()&&!stat.isSymbolicLink())reconcileProjectRuntimeAclTree(runtimeEnv,null);}catch(error){if(error.code!=='ENOENT')throw error;}
}
function ensureProjectStagingDirectory(target,sandboxGid){
 fs.mkdirSync(target,{recursive:true,mode:0o750});
 const st=fs.lstatSync(target);
 if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe project staging directory');
 fs.chownSync(target,0,sandboxGid);fs.chmodSync(target,0o750);
}
function mountProjectPath(source,target,readOnly){
 try{fs.mkdirSync(target,{mode:0o750});}catch(e){if(e.code!=='EEXIST')throw e;}
 const st=fs.lstatSync(target);
 if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe project staging target');
 let created=false;
 if(isMountpoint(target)){
  const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
  if(mountedSource!==source)throw Error('Project staging target is mounted from a different source');
 }else{
  run('/usr/bin/mount',['--bind',source,target],30000);
  created=true;
 }
 try{
  run('/usr/bin/mount',['-o',readOnly?'remount,bind,ro,nosuid,nodev':'remount,bind,rw,nosuid,nodev','--',target],30000);
  if(!isMountpoint(target))throw Error('Project staging mount did not become visible in the host mount namespace');
  const options=run('/usr/bin/findmnt',['-n','-o','OPTIONS','--mountpoint',target],10000).split(',');
  if(readOnly&&!options.includes('ro'))throw Error('Project release mount is not read-only');
  if(!readOnly&&options.includes('ro'))throw Error('Project data mount is not writable');
  if(!options.includes('nosuid')||!options.includes('nodev'))throw Error('Project mount must enforce nosuid and nodev');
  return created;
 }catch(error){
  if(created){
   try{
    if(isMountpoint(target)){
     const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
     if(mountedSource===source)run('/usr/bin/umount',['--',target],30000);
    }
   }catch{}
  }
  throw error;
 }
}

function ensureSharedMysqlDirectories(){
 const uid=Number(run('/usr/bin/id',['-u','vps-sandbox']));
 const gid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 for(const [directory,owner,group,mode] of [
  ['/var/lib/vps-sandbox/shared-services',0,gid,0o750],
  [sharedMysqlRoot,0,gid,0o750],
  [sharedMysqlDataRoot,uid,gid,0o750],
  [sharedMysqlSocketRoot,uid,gid,0o770],
  [sharedMysqlSecretsRoot,0,gid,0o750],
 ]){
  fs.mkdirSync(directory,{recursive:true,mode});
  const st=fs.lstatSync(directory);
  if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error('Shared MySQL path is not a canonical directory');
  fs.chownSync(directory,owner,group);fs.chmodSync(directory,mode);
 }
 grantSharedMysqlSocketTraversal();
 const writeIfAbsent=(file,content)=>{
  try{const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||st.gid!==gid||(st.mode&0o777)!==0o440)throw Error('Existing shared MySQL secret has unsafe ownership or permissions');return fs.readFileSync(file,'utf8');}
  catch(error){if(error.code!=='ENOENT')throw error;writeProtectedSecret(file,content,gid);return content;}
 };
 const password=writeIfAbsent(path.join(sharedMysqlSecretsRoot,'mysql-root-password'),randomBytes(48).toString('base64url')).trim();
 if(!/^[A-Za-z0-9_-]{64}$/.test(password))throw Error('Shared MySQL root credential is invalid');
 const clientConfig='[client]\nuser=root\npassword='+password+'\nsocket=/run/shared-mysql/mysqld.sock\nprotocol=SOCKET\n';
 if(writeIfAbsent(path.join(sharedMysqlSecretsRoot,'mysql-root.cnf'),clientConfig)!==clientConfig)throw Error('Shared MySQL root client configuration does not match its protected credential');
 const quota=applySharedMysqlServiceQuota(20480);
 return {ok:true,serviceId:'shared-mysql-v1',quota,paths:{data:sharedMysqlDataRoot,socket:sharedMysqlSocketRoot,secrets:sharedMysqlSecretsRoot},createdWithoutReturningValues:true};
}
function prepareSharedMysqlProjectSecrets(repositoryId,environmentId,redisEnabled){
 if(redisEnabled!==false)throw Error('Redis credentials are not provisioned by the development/staging baseline');
 if(process.getuid()!==0)throw Error('Shared project database secrets must be prepared by root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(environmentId)||typeof redisEnabled!=='boolean')throw Error('Invalid shared project database identity');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const expectedUid=Number(run('/usr/bin/id',['-u',configured.owner]));
 const expectedGid=Number(run('/usr/bin/id',['-g',configured.owner]));
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const secrets=path.join(environment,'secrets');const application=path.join(secrets,'application');const backupSecrets=path.join(secrets,'backup');
 const redis=path.join(secrets,'redis');const legacyMysql=path.join(secrets,'mysql');const legacyDatabase=path.join(environment,'database');const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 for(const legacyPath of [legacyMysql]){try{const st=fs.lstatSync(legacyPath);if(!st.isDirectory()||st.isSymbolicLink()||fs.readdirSync(legacyPath).length>0)throw Error('Legacy per-project MySQL secrets must be explicitly migrated or retired before shared MySQL provisioning');}catch(error){if(error.code!=='ENOENT')throw error;}}
 try{const st=fs.lstatSync(legacyDatabase);if(!st.isDirectory()||st.isSymbolicLink()||fs.readdirSync(legacyDatabase).length>0)throw Error('Legacy per-project MySQL data must be explicitly migrated or retired before shared MySQL provisioning');}catch(error){if(error.code!=='ENOENT')throw error;}
 if(!redisEnabled){try{const st=fs.lstatSync(redis);if(!st.isDirectory()||st.isSymbolicLink()||fs.readdirSync(redis).length>0)throw Error('Existing Redis credentials must be explicitly retired before selecting Redis disabled');}catch(error){if(error.code!=='ENOENT')throw error;}}
 ensureSecretDirectory(secrets,sandboxGid);ensureSecretDirectory(application,sandboxGid);ensureSecretDirectory(backupSecrets,sandboxGid);
 if(redisEnabled)ensureSecretDirectory(redis,sandboxGid);
 const writeIfAbsent=(file,content)=>{
  try{const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||st.gid!==sandboxGid||(st.mode&0o777)!==0o440)throw Error('Existing project secret has unsafe ownership or permissions');return fs.readFileSync(file,'utf8');}
  catch(error){if(error.code!=='ENOENT')throw error;writeProtectedSecret(file,content,sandboxGid);return content;}
 };
 const suffix=createHash('sha256').update(repositoryId).digest('hex').slice(0,24);
 const database='project_'+suffix;const username='project_'+suffix;
 const appKey=writeIfAbsent(path.join(application,'app-key'),randomBytes(32).toString('base64')).trim();
 const appPassword=writeIfAbsent(path.join(application,'mysql-app-password'),randomBytes(48).toString('base64url')).trim();
 let redisPassword='';
 if(redisEnabled){
  const acl=writeIfAbsent(path.join(redis,'redis-users.acl'),`user default off\nuser app on >${randomBytes(48).toString('base64url')} ~* &* +@all\n`);
  const match=/^user default off\nuser app on >([A-Za-z0-9_-]+) ~\* &\* \+@all\n$/.exec(acl);
  if(!match)throw Error('Existing Redis ACL file does not match the isolated application-user policy');
  redisPassword=match[1];
  if(writeIfAbsent(path.join(redis,'redis-app-password'),redisPassword)!==redisPassword)throw Error('Existing Redis application credential does not match its protected ACL');
  const redisConfig='bind 0.0.0.0\nprotected-mode yes\ndir /data\nsave ""\nappendonly no\n';
  if(writeIfAbsent(path.join(redis,'redis.conf'),redisConfig)!==redisConfig)throw Error('Existing Redis configuration does not match its isolated cache policy');
 }
 writeIfAbsent(path.join(backupSecrets,'backup.key'),randomBytes(32).toString('base64url'));
 const backups=path.join(environment,'backups');fs.mkdirSync(backups,{recursive:true,mode:0o700});
 const backupsStat=fs.lstatSync(backups);if(!backupsStat.isDirectory()||backupsStat.isSymbolicLink()||fs.realpathSync(backups)!==backups)throw Error('Project backup path is not a canonical directory');
 fs.chownSync(backups,expectedUid,expectedGid);fs.chmodSync(backups,0o700);
 run('/usr/bin/setfacl',['-m','u:vps-sandbox:rwX','-m','d:u:vps-sandbox:rwX',backups]);
 const runtimeEnv=['APP_ENV=local','APP_DEBUG=true',`APP_KEY=base64:${appKey}`,'LOG_CHANNEL=stderr',
  'DB_CONNECTION=mysql','DB_HOST=localhost','DB_SOCKET=/run/mysql/mysqld.sock','DB_DATABASE='+database,'DB_USERNAME='+username,'DB_PASSWORD='+appPassword,
  `CACHE_STORE=${redisEnabled?'redis':'file'}`,'SESSION_DRIVER=file','QUEUE_CONNECTION=database',
  ...(redisEnabled?['REDIS_CLIENT=phpredis','REDIS_HOST=127.0.0.1','REDIS_PASSWORD='+redisPassword,'REDIS_PORT=6379','REDIS_USERNAME=app']:[]),
 ].join('\n')+'\n';
 const runtimeEnvPath=path.join(application,'runtime.env');
 if(writeIfAbsent(runtimeEnvPath,runtimeEnv)!==runtimeEnv)throw Error('Existing project runtime configuration does not match its shared database identity and optional dependency selection');
 reconcileProjectRuntimeEnvironmentAccess(runtimeEnvPath);
 return {ok:true,repositoryId,environmentId,database,username,redisEnabled,runtimeAccessGranted:true,secretPaths:{application:'/secrets/application',backup:'/secrets/backup',redis:redisEnabled?'/secrets/redis':null},createdWithoutReturningValues:true};
}

export function stageProjectServiceMounts(repositoryId,workloadId,releaseId,sharedMysqlEnabled=false){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(workloadId))throw Error('Invalid project staging identity');
 const sources=resolveProjectServicePaths(repositoryId,releaseId);
 assertProjectEnvironmentOwnership(sources,repositoryId);
 ensureProjectServiceMountTargets(sources.release,sources.storage);
 ensureProjectRuntimeEnvSymlink(sources.release);
 ensureProjectServiceMountpoints(sources.release,sources.storage);
 ensureProjectServiceMountpointDirectories(sources,repositoryId);
 if(typeof sharedMysqlEnabled!=='boolean')throw Error('Shared MySQL mount selection must be boolean');
 if(sharedMysqlEnabled){grantSharedMysqlSocketTraversal();canonicalDirectory(sharedMysqlSocketRoot,'Shared MySQL socket directory');const socket=fs.lstatSync(path.join(sharedMysqlSocketRoot,'mysqld.sock'));if(!socket.isSocket()||socket.isSymbolicLink())throw Error('Shared MySQL Unix socket is unavailable');}
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 const base=path.join(stagingRoot,'projects',repositoryId,workloadId);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects'),sandboxGid);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects',repositoryId),sandboxGid);
 ensureProjectStagingDirectory(base,sandboxGid);
 const runtimeConfig=canonicalDirectory(path.join(sources.environment,'secrets','application'),'Project runtime configuration directory');
 const runtimeConfigStat=fs.lstatSync(runtimeConfig);
 if(runtimeConfigStat.uid!==0||runtimeConfigStat.gid!==sandboxGid||(runtimeConfigStat.mode&0o777)!==0o750)throw Error('Project runtime configuration has unsafe ownership or permissions');
 const runtimeEnv=path.join(runtimeConfig,'runtime.env');
 const runtimeEnvStat=fs.lstatSync(runtimeEnv);
 if(!runtimeEnvStat.isFile()||runtimeEnvStat.isSymbolicLink()||runtimeEnvStat.uid!==0||runtimeEnvStat.gid!==sandboxGid||(runtimeEnvStat.mode&0o777)!==0o440)throw Error('Project runtime environment file has unsafe ownership or permissions');
 reconcileProjectRuntimeEnvironmentAccess(runtimeEnv);
 const targets={release:path.join(base,'release'),storage:path.join(base,'storage'),cache:path.join(base,'cache'),logs:path.join(base,'logs'),runtimeConfig:path.join(base,'runtime-config'),...(sharedMysqlEnabled?{mysqlSocket:path.join(base,'mysql-socket')}:{})};
 for(const target of Object.values(targets))try{fs.mkdirSync(target,{mode:0o750});}catch(e){if(e.code!=='EEXIST')throw e;}
 const keys=['release','storage','cache','logs','runtimeConfig',...(sharedMysqlEnabled?['mysqlSocket']:[])];
 const existing=[];
 for(const key of keys){
  if(!isMountpoint(targets[key]))continue;
  const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',targets[key]],10000));
  if(mountedSource!==(key==='mysqlSocket'?sharedMysqlSocketRoot:sources[key]))throw Error('Project staging target is mounted from a different source');
  existing.push(key);
 }
 if(existing.length!==0&&existing.length!==keys.length)throw Error('Partial project mount set exists; refusing to alter an inconsistent workload');
 const allExisting=existing.length===keys.length;
 const created=[];
 try{
  grantProjectRuntimeAccess(repositoryId,releaseId);
  // Keep the release bind writable at the mount layer so OCI can prepare nested /app mountpoints. The mapped app UID remains read-only there through the ACL plan above.
  for(const key of keys){const source=key==='mysqlSocket'?sharedMysqlSocketRoot:sources[key];if(mountProjectPath(source,targets[key],key==='runtimeConfig'||key==='mysqlSocket'))created.push(key);}
 }catch(error){
  for(const key of created.reverse()){
   const target=targets[key];
   try{
    if(isMountpoint(target)){
     const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
     if(mountedSource===(key==='mysqlSocket'?sharedMysqlSocketRoot:sources[key]))run('/usr/bin/umount',['--',target],30000);
    }
   }catch{}
  }
  if(!allExisting){
   try{revokeProjectRuntimeAccess(repositoryId,releaseId);}catch{}
   for(const target of Object.values(targets))try{if(!isMountpoint(target))fs.rmdirSync(target);}catch{}
   try{fs.rmdirSync(base);}catch{}
  }
  throw error;
 }
 return {ok:true,repositoryId,workloadId,releaseId,stagedPaths:{...targets,runtimeEnv:path.join(targets.runtimeConfig,'runtime.env')}};
}
export function unstageProjectServiceMounts(repositoryId,workloadId,releaseId,sharedMysqlEnabled=false){
 if(process.getuid()!==0)throw Error('Quota helper must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(workloadId))throw Error('Invalid project staging identity');
 const base=path.join(stagingRoot,'projects',repositoryId,workloadId);
 if(projectEnvironmentMissingNoop(repositoryId,workloadId))return {ok:true,repositoryId,workloadId,releaseId,unstaged:true,alreadyAbsent:true};
 const sources=resolveProjectServicePaths(repositoryId,releaseId);
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 const runtimeConfig=canonicalDirectory(path.join(sources.environment,'secrets','application'),'Project runtime configuration directory');
 const runtimeConfigStat=fs.lstatSync(runtimeConfig);
 if(runtimeConfigStat.uid!==0||runtimeConfigStat.gid!==sandboxGid||(runtimeConfigStat.mode&0o777)!==0o750)throw Error('Project runtime configuration has unsafe ownership or permissions');
 const runtimeEnv=path.join(runtimeConfig,'runtime.env');
 const runtimeEnvStat=fs.lstatSync(runtimeEnv);
 if(!runtimeEnvStat.isFile()||runtimeEnvStat.isSymbolicLink()||runtimeEnvStat.uid!==0||runtimeEnvStat.gid!==sandboxGid||(runtimeEnvStat.mode&0o777)!==0o440)throw Error('Project runtime environment file has unsafe ownership or permissions');
 const targets={release:path.join(base,'release'),storage:path.join(base,'storage'),cache:path.join(base,'cache'),logs:path.join(base,'logs'),runtimeConfig:path.join(base,'runtime-config'),...(sharedMysqlEnabled?{mysqlSocket:path.join(base,'mysql-socket')}:{})};
 for(const key of ['mysqlSocket','runtimeConfig','logs','cache','storage','release']){
  const target=targets[key];let st;try{st=fs.lstatSync(target);}catch(e){if(e.code==='ENOENT')continue;throw e;}
  if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe project staging target');
  if(isMountpoint(target)){
   const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
   if(mountedSource!==(key==='mysqlSocket'?sharedMysqlSocketRoot:sources[key]))throw Error('Refusing to unmount a project staging target with a different source');
   run('/usr/bin/umount',['--',target],30000);
  }
  try{fs.rmdirSync(target);}catch(e){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(e.code))throw e;}
 }
 try{fs.rmdirSync(base);}catch(e){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(e.code))throw e;}
 revokeProjectRuntimeAccess(repositoryId,releaseId);
 return {ok:true,repositoryId,workloadId,releaseId,unstaged:true};
}

function safeEnvironmentId(value){if(typeof value!=='string'||!uuidRe.test(value))throw Error('Invalid project environment identity');return value.toLowerCase();}
function ensureSecretDirectory(directory,sandboxGid){
 fs.mkdirSync(directory,{recursive:true,mode:0o750});
 const st=fs.lstatSync(directory);
 if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error('Unsafe project secret directory');
 fs.chownSync(directory,0,sandboxGid);fs.chmodSync(directory,0o750);
}
function writeProtectedSecret(file,content,sandboxGid){
 const directory=path.dirname(file);ensureSecretDirectory(directory,sandboxGid);
 try{
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||st.gid!==sandboxGid||(st.mode&0o777)!==0o440)throw Error('Existing project secret has unsafe ownership or permissions');
  return false;
 }catch(error){if(error.code!=='ENOENT')throw error;}
 const temporary=file+'.'+process.pid+'.'+randomBytes(6).toString('hex')+'.tmp';
 const fd=fs.openSync(temporary,'wx',0o440);
 try{fs.writeFileSync(fd,content,{encoding:'utf8'});fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.chownSync(temporary,0,sandboxGid);fs.chmodSync(temporary,0o440);fs.renameSync(temporary,file);
 return true;
}
export function prepareProjectDependencySecrets(repositoryId,environmentId,mysqlEnabled,redisEnabled){
 if(redisEnabled!==false)throw Error('Redis credentials are not provisioned by the development/staging baseline');
 if(process.getuid()!==0)throw Error('Project dependency secrets must be prepared by root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(environmentId)||typeof mysqlEnabled!=='boolean'||typeof redisEnabled!=='boolean')throw Error('Invalid project dependency secret identity');
 if(mysqlEnabled)throw Error('Per-project MySQL secret preparation is deprecated; use shared MySQL project preparation');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const expectedUid=Number(run('/usr/bin/id',['-u',configured.owner]));
 const expectedGid=Number(run('/usr/bin/id',['-g',configured.owner]));
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const secrets=path.join(environment,'secrets');const mysql=path.join(secrets,'mysql');const redis=path.join(secrets,'redis');
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 const application=path.join(secrets,'application');const backupSecrets=path.join(secrets,'backup');
 ensureSecretDirectory(secrets,sandboxGid);ensureSecretDirectory(application,sandboxGid);ensureSecretDirectory(backupSecrets,sandboxGid);
 if(mysqlEnabled)ensureSecretDirectory(mysql,sandboxGid);
 if(redisEnabled)ensureSecretDirectory(redis,sandboxGid);
 const writeIfAbsent=(file,content)=>{
  try{const st=fs.lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.uid!==0||st.gid!==sandboxGid||(st.mode&0o777)!==0o440)throw Error('Existing project secret has unsafe ownership or permissions');return fs.readFileSync(file,'utf8');}
  catch(error){if(error.code!=='ENOENT')throw error;writeProtectedSecret(file,content,sandboxGid);return content;}
 };
 const appKey=writeIfAbsent(path.join(application,'app-key'),randomBytes(32).toString('base64')).trim();
 let appPassword='';
 if(mysqlEnabled){
  const rootPassword=writeIfAbsent(path.join(mysql,'mysql-root-password'),randomBytes(48).toString('base64url')).trim();
  appPassword=writeIfAbsent(path.join(application,'mysql-app-password'),randomBytes(48).toString('base64url')).trim();
  const rootClientConfig=`[client]\nuser=root\npassword=${rootPassword}\nhost=127.0.0.1\nprotocol=TCP\n`;
  if(writeIfAbsent(path.join(mysql,'mysql-root.cnf'),rootClientConfig)!==rootClientConfig)throw Error('Existing MySQL root client configuration does not match its protected credential');
  const initializeSql=`CREATE DATABASE IF NOT EXISTS app CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\nCREATE USER IF NOT EXISTS 'app'@'%' IDENTIFIED BY '${appPassword}';\nALTER USER 'app'@'%' IDENTIFIED BY '${appPassword}';\nGRANT ALL PRIVILEGES ON app.* TO 'app'@'%';\nFLUSH PRIVILEGES;\n`;
  if(writeIfAbsent(path.join(mysql,'initialize.sql'),initializeSql)!==initializeSql)throw Error('Existing MySQL initialization script does not match its protected application credential');
 }
 let redisPassword='';
 if(redisEnabled){
  const redisAcl=writeIfAbsent(path.join(redis,'redis-users.acl'),`user default off\nuser app on >${randomBytes(48).toString('base64url')} ~* &* +@all\n`);
  const redisPasswordMatch=/^user default off\nuser app on >([A-Za-z0-9_-]+) ~\* &\* \+@all\n$/.exec(redisAcl);
  if(!redisPasswordMatch)throw Error('Existing Redis ACL file does not match the isolated application-user policy');
  redisPassword=redisPasswordMatch[1];
  if(writeIfAbsent(path.join(redis,'redis-app-password'),redisPassword)!==redisPassword)throw Error('Existing Redis application credential does not match its protected ACL');
  const redisConfig='';
  
 }
 writeIfAbsent(path.join(backupSecrets,'backup.key'),randomBytes(32).toString('base64url'));
 const backups=path.join(environment,'backups');
 fs.mkdirSync(backups,{recursive:true,mode:0o700});
 const backupsStat=fs.lstatSync(backups);
 if(!backupsStat.isDirectory()||backupsStat.isSymbolicLink()||fs.realpathSync(backups)!==backups)throw Error('Project backup path is not a canonical directory');
 fs.chownSync(backups,expectedUid,expectedGid);
 fs.chmodSync(backups,0o700);
 run('/usr/bin/setfacl',['-m','u:vps-sandbox:rwX','-m','d:u:vps-sandbox:rwX',backups]);
 const runtimeEnv=[
  'APP_ENV=local','APP_DEBUG=true',`APP_KEY=base64:${appKey}`,'LOG_CHANNEL=stderr',
  ...(mysqlEnabled?['DB_CONNECTION=mysql','DB_HOST=127.0.0.1','DB_PORT=3306','DB_DATABASE=app','DB_USERNAME=app',`DB_PASSWORD=${appPassword}`]:[]),
  `CACHE_STORE=${redisEnabled?'redis':'file'}`,'SESSION_DRIVER=file','QUEUE_CONNECTION=database',
  ...(redisEnabled?['REDIS_CLIENT=phpredis','REDIS_HOST=127.0.0.1','REDIS_PASSWORD='+redisPassword,'REDIS_PORT=6379','REDIS_USERNAME=app']:[]),
 ].join('\n')+'\n';
 if(writeIfAbsent(path.join(application,'runtime.env'),runtimeEnv)!==runtimeEnv)throw Error('Existing project runtime configuration does not match its protected dependency credentials and profile selection');
 return {ok:true,repositoryId,environmentId,mysqlEnabled,redisEnabled,secretPaths:{mysql:mysqlEnabled?'/secrets/mysql':null,redis:redisEnabled?'/secrets/redis':null,application:'/secrets/application',backup:'/secrets/backup'},createdWithoutReturningValues:true};
}

export function stageProjectDependencyMounts(repositoryId,workloadId,dependency){
 if(process.getuid()!==0)throw Error('Project dependency staging must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(workloadId)||!['mysql','redis'].includes(dependency))throw Error('Invalid project dependency staging identity');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const sourceData=dependency==='mysql'?canonicalDirectory(path.join(environment,'database'),'Project database directory'):null;
 const sourceSecrets=canonicalDirectory(path.join(environment,'secrets',dependency),'Project dependency secret directory');
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 const base=path.join(stagingRoot,'projects',repositoryId,workloadId);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects'),sandboxGid);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects',repositoryId),sandboxGid);
 ensureProjectStagingDirectory(base,sandboxGid);
 const targets={data:path.join(base,'dependency-data'),secrets:path.join(base,'secrets')};
 if(dependency==='mysql'){
  const createdData=mountProjectPath(sourceData,targets.data,false);
  const createdSecrets=mountProjectPath(sourceSecrets,targets.secrets,true);
  return {ok:true,repositoryId,workloadId,dependency,stagedPaths:targets,created:[createdData,createdSecrets]};
 }
 const createdSecrets=mountProjectPath(sourceSecrets,targets.secrets,true);
 return {ok:true,repositoryId,workloadId,dependency,stagedPaths:targets,created:[createdSecrets]};
}
export function unstageProjectDependencyMounts(repositoryId,workloadId,dependency){
 if(process.getuid()!==0)throw Error('Project dependency unstaging must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(workloadId)||!['mysql','redis'].includes(dependency))throw Error('Invalid project dependency staging identity');
 const base=path.join(stagingRoot,'projects',repositoryId,workloadId);
 if(projectEnvironmentMissingNoop(repositoryId,workloadId))return {ok:true,repositoryId,workloadId,dependency,unstaged:true,alreadyAbsent:true};
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const sources={data:dependency==='mysql'?canonicalDirectory(path.join(environment,'database'),'Project database directory'):null,secrets:canonicalDirectory(path.join(environment,'secrets',dependency),'Project dependency secret directory')};
 const targets={data:path.join(base,'dependency-data'),secrets:path.join(base,'secrets')};
 for(const key of ['secrets','data']){
  if(!sources[key])continue;
  const target=targets[key];let st;try{st=fs.lstatSync(target);}catch(error){if(error.code==='ENOENT')continue;throw error;}
  if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe project dependency staging target');
  if(isMountpoint(target)){
   const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
   if(mountedSource!==sources[key])throw Error('Refusing to unmount a project dependency staging target with a different source');
   run('/usr/bin/umount',['--',target],30000);
  }
  try{fs.rmdirSync(target);}catch(error){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(error.code))throw error;}
 }
 try{fs.rmdirSync(base);}catch(error){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(error.code))throw error;}
 return {ok:true,repositoryId,workloadId,dependency,unstaged:true};
}

export function stageProjectBackupMounts(repositoryId,environmentId,backupId){
 if(process.getuid()!==0)throw Error('Project backup staging must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(environmentId)||!uuidRe.test(backupId))throw Error('Invalid project backup staging identity');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const backups=canonicalDirectory(path.join(environment,'backups'),'Project backup directory');
 const secrets=canonicalDirectory(path.join(environment,'secrets','backup'),'Project backup secret directory');
 const key=path.join(secrets,'backup.key');const keyStat=fs.lstatSync(key);
 if(!keyStat.isFile()||keyStat.isSymbolicLink()||keyStat.uid!==0||(keyStat.mode&0o777)!==0o440)throw Error('Project backup key has unsafe ownership or permissions');
 const sandboxGid=Number(run('/usr/bin/id',['-g','vps-sandbox']));
 if(keyStat.gid!==sandboxGid)throw Error('Project backup key group does not match the sandbox runtime');
 const base=path.join(stagingRoot,'projects',repositoryId,backupId);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects'),sandboxGid);
 ensureProjectStagingDirectory(path.join(stagingRoot,'projects',repositoryId),sandboxGid);
 ensureProjectStagingDirectory(base,sandboxGid);
 const targets={backups:path.join(base,'backups'),secrets:path.join(base,'secrets')};
 mountProjectPath(backups,targets.backups,false);mountProjectPath(secrets,targets.secrets,true);
 return {ok:true,repositoryId,environmentId,backupId,stagedPaths:targets};
}
export function unstageProjectBackupMounts(repositoryId,environmentId,backupId){
 if(process.getuid()!==0)throw Error('Project backup unstaging must run as root');
 if(!repoRe.test(repositoryId)||!uuidRe.test(environmentId)||!uuidRe.test(backupId))throw Error('Invalid project backup staging identity');
 const configured=projectEnvironmentRootForRepository(repositoryId);
 const environment=canonicalDirectory(path.join(configured.root,repositoryId),'Project environment');
 const sources={backups:canonicalDirectory(path.join(environment,'backups'),'Project backup directory'),secrets:canonicalDirectory(path.join(environment,'secrets','backup'),'Project backup secret directory')};
 const base=path.join(stagingRoot,'projects',repositoryId,backupId);
 const targets={backups:path.join(base,'backups'),secrets:path.join(base,'secrets')};
 for(const key of ['secrets','backups']){
  const target=targets[key];let st;try{st=fs.lstatSync(target);}catch(error){if(error.code==='ENOENT')continue;throw error;}
  if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(target)!==target)throw Error('Unsafe project backup staging target');
  if(isMountpoint(target)){
   const mountedSource=path.resolve(run('/usr/bin/findmnt',['-n','-o','FSROOT','--mountpoint',target],10000));
   if(mountedSource!==sources[key])throw Error('Refusing to unmount a project backup target with a different source');
   run('/usr/bin/umount',['--',target],30000);
  }
  try{fs.rmdirSync(target);}catch(error){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(error.code))throw error;}
 }
 try{fs.rmdirSync(base);}catch(error){if(!['ENOENT','ENOTEMPTY','EBUSY'].includes(error.code))throw error;}
 return {ok:true,repositoryId,environmentId,backupId,unstaged:true};
}

if(import.meta.url==='file://'+process.argv[1]){try{const op=process.argv[2];let result;if(op==='apply'&&process.argv.length===6)result=applyWorkspaceProjectQuota(process.argv[3],process.argv[4],Number(process.argv[5]));else if(op==='stage'&&process.argv.length===6)result=stageWorkspaceMount(process.argv[3],process.argv[4],process.argv[5]);else if(op==='unstage'&&process.argv.length===6)result=unstageWorkspaceMount(process.argv[3],process.argv[4],process.argv[5]);else if(op==='apply-project'&&process.argv.length===6)result=applyProjectEnvironmentQuota(process.argv[3],process.argv[4],Number(process.argv[5]));else if(op==='stage-project'&&(process.argv.length===6||process.argv.length===7))result=stageProjectServiceMounts(process.argv[3],process.argv[4],process.argv[5],process.argv[6]==='true');else if(op==='unstage-project'&&(process.argv.length===6||process.argv.length===7))result=unstageProjectServiceMounts(process.argv[3],process.argv[4],process.argv[5],process.argv[6]==='true');else if(op==='prepare-shared-mysql'&&process.argv.length===3)result=ensureSharedMysqlDirectories();else if(op==='apply-shared-mysql-project-quota'&&process.argv.length===5)result={ok:true,repositoryId:process.argv[3],...applySharedMysqlProjectDatabaseQuota(process.argv[3],Number(process.argv[4]))};else if(op==='prepare-shared-mysql-project'&&process.argv.length===6)result=prepareSharedMysqlProjectSecrets(process.argv[3],process.argv[4],process.argv[5]==='true');else if(op==='prepare-dependencies'&&process.argv.length===7)result=prepareProjectDependencySecrets(process.argv[3],process.argv[4],process.argv[5]==='true',process.argv[6]==='true');else if(op==='stage-dependency'&&process.argv.length===6)result=stageProjectDependencyMounts(process.argv[3],process.argv[4],process.argv[5]);else if(op==='unstage-dependency'&&process.argv.length===6)result=unstageProjectDependencyMounts(process.argv[3],process.argv[4],process.argv[5]);else if(op==='stage-backup'&&process.argv.length===6)result=stageProjectBackupMounts(process.argv[3],process.argv[4],process.argv[5]);else if(op==='unstage-backup'&&process.argv.length===6)result=unstageProjectBackupMounts(process.argv[3],process.argv[4],process.argv[5]);else throw Error('Invalid quota helper operation or arguments');console.log(JSON.stringify(result));}catch(e){console.error(e.message);process.exit(1);}}
