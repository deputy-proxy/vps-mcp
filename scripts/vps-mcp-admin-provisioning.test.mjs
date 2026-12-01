import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const read = (file) => readFile(new URL(file, import.meta.url), 'utf8');

describe('privileged broker provisioning safeguards', () => {
  it('uses a dedicated socket group and preserves the existing service boundary', async () => {
    const socket = await read('../systemd/vps-mcp-admin-broker.socket');
    const service = await read('../systemd/vps-mcp-admin-broker.service');
    const installer = await read('./install-vps-mcp-admin.sh');
    expect(socket).toContain('SocketGroup=vps-mcp-admin');
    expect(socket).toContain('SocketMode=0660');
    expect(service).toContain('User=root');
    expect(service).not.toContain('ProtectSystem=');
    expect(installer).toContain('usermod -a -G vps-mcp-admin vps-mcp');
    expect(installer).toContain('--environment development|production');
    expect(installer).toContain('echo \"VPS_MCP_ENVIRONMENT=$ENVIRONMENT\"');
    expect(service).toContain('EnvironmentFile=/etc/vps-mcp/admin-broker.env');
    expect(installer).toContain('ADMIN_GROUP_MEMBERS');
    expect(installer).toContain('systemctl restart vps-mcp.service');
    expect(installer).toContain('systemctl restart vps-mcp-admin-broker.service');
    expect(installer).toContain('systemctl is-active --quiet vps-mcp-admin-broker.service');
  });

  it('does not silently clear the emergency-disable marker during installation', async () => {
    const installer = await read('./install-vps-mcp-admin.sh');
    expect(installer).not.toContain('rm -f /etc/vps-mcp/admin-execution.disabled');
    expect(installer).toContain('Broker remains emergency-disabled');
  });

  it('disables the broker service without stopping its status socket', async () => {
    const disable = await read('./disable-vps-mcp-admin.sh');
    expect(disable).toContain('admin-execution.disabled');
    expect(disable).toContain('systemctl stop vps-mcp-admin-broker.service');
    expect(disable).not.toContain('systemctl stop vps-mcp-admin-broker.socket');
  });

  it('preserves audit records during uninstall', async () => {
    const uninstall = await read('./uninstall-vps-mcp-admin.sh');
    expect(uninstall).not.toContain('rm -f /var/log/vps-mcp/admin-execution.jsonl');
    expect(uninstall).toContain('MCP_ADMIN_ALLOWED_SUBJECTS');
    expect(uninstall).toContain('/etc/vps-mcp/admin-broker.env');
  });
});
