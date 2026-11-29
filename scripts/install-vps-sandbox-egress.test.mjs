import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {describe,expect,it} from 'vitest';

const scriptPath=fileURLToPath(new URL('./install-vps-sandbox-egress.sh',import.meta.url));
const source=readFileSync(scriptPath,'utf8');
const firewall=source.match(/cat > \/etc\/vps-sandbox\/egress\/egress\.nft <<'NFT'\n([\s\S]*?)\nNFT/);
const squid=source.match(/cat > \/etc\/vps-sandbox\/egress\/squid\.conf <<'SQUID'\n([\s\S]*?)\nSQUID/);
const domains=source.match(/cat > \/etc\/vps-sandbox\/egress\/allowed-domains\.txt <<'DOMAINS'\n([\s\S]*?)\nDOMAINS/);

describe('VPS restricted egress firewall installer',()=>{
 it('is valid Bash syntax',()=>{
  const result=spawnSync('bash',['-n',scriptPath],{encoding:'utf8'});
  expect(result.status,result.stderr).toBe(0);
 });
 it('allows only established proxy replies to loopback and slirp clients before the local-destination deny',()=>{
  expect(firewall).not.toBeNull();
  const rules=firewall[1];
  const replyRule='meta skuid vps-egress ct state established ip daddr { 127.0.0.1, 10.0.2.0/24 } tcp sport 3128 accept';
  expect(rules).toContain(replyRule);
  expect(rules.indexOf(replyRule)).toBeLessThan(rules.indexOf('meta skuid vps-egress fib daddr type local drop'));
  expect(rules).toContain('meta skuid vps-egress tcp dport { 80, 443 } accept');
  expect(rules).toContain('meta skuid vps-egress drop');
 });
 it('bounds Squid DNS caching and denies private destinations before hostname allowlisting',()=>{
  expect(squid).not.toBeNull();
  const config=squid[1];
  expect(config).toContain('positive_dns_ttl 10 seconds');
  expect(config).toContain('negative_dns_ttl 10 seconds');
  expect(config.indexOf('http_access deny private_dst')).toBeGreaterThanOrEqual(0);
  expect(config.indexOf('http_access deny private_dst')).toBeLessThan(config.indexOf('http_access allow localhost allowed_domains'));
 });
 it('allows the Docker Hardened Images registry by exact hostname only',()=>{
  expect(domains).not.toBeNull();
  const entries=domains[1].split(/\r?\n/);
  expect(entries).toContain('^dhi\\.io$');
  expect(entries).toContain('^production\\.cloudfront\\.docker\\.com$');
  expect(entries).not.toContain('^.*\\.dhi\\.io$');
  expect(entries).not.toContain('.*dhi\\.io');
 });
});
