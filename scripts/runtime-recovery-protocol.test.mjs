import { describe, expect, it } from 'vitest';
import { runtimeResponseError } from './runtime-recovery-protocol.mjs';

describe('runtime recovery response errors', () => {
  it('preserves string-valued runtime errors', () => {
    expect(runtimeResponseError({ error: 'safeError is not defined' }, 'project-service.recover')?.message)
      .toBe('safeError is not defined');
  });

  it('preserves object-valued runtime error messages', () => {
    expect(runtimeResponseError({ error: { message: 'operation failed' } }, 'project-service.recover')?.message)
      .toBe('operation failed');
  });

  it('uses a bounded generic fallback for malformed error payloads', () => {
    expect(runtimeResponseError({ error: {} }, 'project-service.recover')?.message)
      .toBe('project-service.recover failed');
  });

  it('returns null for successful runtime responses', () => {
    expect(runtimeResponseError({ result: { status: 'running' } }, 'project-service.recover')).toBeNull();
  });
});
