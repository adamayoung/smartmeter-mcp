import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses container-friendly defaults', () => {
    expect(loadConfig({})).toEqual({
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      allowedHosts: [],
      allowedUsers: [],
      corsAllowedOrigins: [],
      authFailureLimit: 10,
      authFailureWindowMs: 900_000,
      callLimits: { perMinute: 120, perHour: 1500 },
      trustProxy: 'loopback',
    });
  });

  it('takes CORS origins and refuses anything that is not a bare origin', () => {
    expect(
      loadConfig({
        CORS_ALLOWED_ORIGINS: 'https://inspector.example.com, http://app.example.com:8080',
      }).corsAllowedOrigins,
    ).toEqual(['https://inspector.example.com', 'http://app.example.com:8080']);
    for (const bad of ['*', 'https://inspector.example.com/', 'inspector.example.com']) {
      expect(() => loadConfig({ CORS_ALLOWED_ORIGINS: bad })).toThrow('CORS_ALLOWED_ORIGINS');
    }
  });

  it('parses lists and treats empty values as unset', () => {
    const config = loadConfig({
      PORT: '',
      ALLOWED_HOSTS: 'vm.tail1234.ts.net, localhost',
      ALLOWED_USERS: 'glowmarkt:Me@Example.com, Glowmarkt:other@example.com',
      AUTH_FAILURE_WINDOW_SECONDS: '60',
    });
    expect(config.port).toBe(3000);
    expect(config.allowedHosts).toEqual(['vm.tail1234.ts.net', 'localhost']);
    expect(config.allowedUsers).toEqual([
      'glowmarkt:me@example.com',
      'glowmarkt:other@example.com',
    ]);
    expect(config.authFailureWindowMs).toBe(60_000);
  });

  it('refuses ALLOWED_USERS entries without a source', () => {
    expect(() => loadConfig({ ALLOWED_USERS: 'me@example.com' })).toThrow(/source:username/);
    expect(() => loadConfig({ ALLOWED_USERS: 'glowmarkt:' })).toThrow(/source:username/);
    expect(() => loadConfig({ ALLOWED_USERS: 'Bad Source:me@example.com' })).toThrow(
      /source:username/,
    );
  });

  it('reads tool call limits and rejects zero', () => {
    const config = loadConfig({ READ_CALLS_PER_MINUTE: '5', READ_CALLS_PER_HOUR: '50' });
    expect(config.callLimits).toEqual({ perMinute: 5, perHour: 50 });
    expect(() => loadConfig({ READ_CALLS_PER_HOUR: '0' })).toThrow(/READ_CALLS_PER_HOUR/);
  });

  it('accepts a Glowmarkt application id override, as a UUID only', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(loadConfig({ GLOWMARKT_APPLICATION_ID: id }).glowmarktApplicationId).toBe(id);
    expect(() => loadConfig({ GLOWMARKT_APPLICATION_ID: 'nope' })).toThrow(/GLOWMARKT/);
  });

  it('parses TRUST_PROXY as loopback or a hop count', () => {
    expect(loadConfig({ TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
    expect(loadConfig({ TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(() => loadConfig({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('rejects invalid values', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });

  describe('OAuth', () => {
    const key = Buffer.alloc(32, 7).toString('base64');

    it('is off unless PUBLIC_URL and OAUTH_TOKEN_KEY are both set', () => {
      expect(loadConfig({}).oauth).toBeUndefined();
      expect(() => loadConfig({ PUBLIC_URL: 'https://mcp.example.com' })).toThrow(/both/);
      expect(() => loadConfig({ OAUTH_TOKEN_KEY: key })).toThrow(/both/);
    });

    it('parses the settings with defaults', () => {
      const { oauth } = loadConfig({ PUBLIC_URL: 'https://mcp.example.com', OAUTH_TOKEN_KEY: key });
      expect(oauth?.publicUrl.href).toBe('https://mcp.example.com/');
      expect(oauth?.tokenKey).toEqual(Buffer.alloc(32, 7));
      expect(oauth?.accessTokenTtlSeconds).toBe(3600);
      expect(oauth?.refreshTokenTtlSeconds).toBe(30 * 86_400);
      expect(oauth?.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
    });

    it('rejects a bad PUBLIC_URL without echoing the key', () => {
      const base = { OAUTH_TOKEN_KEY: key };
      expect(() => loadConfig({ ...base, PUBLIC_URL: 'http://mcp.example.com' })).toThrow(/https/);
      expect(() => loadConfig({ ...base, PUBLIC_URL: 'https://mcp.example.com/mcp' })).toThrow(
        /origin/,
      );
      expect(loadConfig({ ...base, PUBLIC_URL: 'http://localhost:3000' }).oauth).toBeDefined();
    });

    it('rejects a key that is not 32 base64 bytes, without echoing it', () => {
      const short = Buffer.alloc(16, 1).toString('base64');
      try {
        loadConfig({ PUBLIC_URL: 'https://mcp.example.com', OAUTH_TOKEN_KEY: short });
        expect.unreachable();
      } catch (error) {
        expect(String(error)).toMatch(/OAUTH_TOKEN_KEY/);
        expect(String(error)).not.toContain(short);
      }
    });
  });
});
