/**
 * Deployment edition flag (server/docs/DEPLOYMENT_MODELS.md, founder 2026-12-07).
 *
 * Nexeo ships in two editions: 'saas' (the shared multi-tenant platform) and
 * 'isolated' (one dedicated single-client stack). The flag MUST fail safe: a
 * missing or mistyped DEPLOYMENT_MODE can never silently turn the shared
 * platform into isolated mode. Only the exact string 'isolated' opts in.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { env } from '../src/config/env';

const original = process.env.DEPLOYMENT_MODE;
afterEach(() => {
  if (original === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = original;
});

describe('deployment edition flag', () => {
  it('defaults to saas when unset', () => {
    delete process.env.DEPLOYMENT_MODE;
    expect(env.deploymentMode).toBe('saas');
    expect(env.isIsolated).toBe(false);
  });

  it('is isolated only for the exact string "isolated"', () => {
    process.env.DEPLOYMENT_MODE = 'isolated';
    expect(env.deploymentMode).toBe('isolated');
    expect(env.isIsolated).toBe(true);
  });

  it('falls back to saas for any other value (typo-safe)', () => {
    for (const v of ['saas', 'Isolated', 'ISOLATED', 'on-prem', 'true', '']) {
      process.env.DEPLOYMENT_MODE = v;
      expect(env.deploymentMode).toBe('saas');
      expect(env.isIsolated).toBe(false);
    }
  });
});
