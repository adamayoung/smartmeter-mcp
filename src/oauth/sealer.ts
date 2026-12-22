import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/**
 * What a sealed token is for. It's bound into the AES-GCM additional data, so a token of one kind
 * can never be opened as another (a refresh token can't be replayed as an access token, etc.).
 */
export type TokenKind = 'client' | 'request' | 'code' | 'access' | 'refresh';

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Longest sealed token `open` accepts. Check anything sealed from caller input against it. */
export const MAX_SEALED_LENGTH = 8192;

/**
 * Seals small JSON payloads into opaque, tamper-proof tokens with AES-256-GCM.
 *
 * This is what lets the OAuth server stay stateless: client registrations, authorization codes and
 * tokens carry their own data (including the caller's energy source credentials) encrypted under one
 * server key, instead of living in a database. Anyone without the key sees random bytes.
 *
 * Layout (base64url): version (1) | IV (12) | GCM tag (16) | ciphertext.
 */
export class TokenSealer {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('Token key must be 32 bytes');
    this.#key = Buffer.from(key);
  }

  seal(kind: TokenKind, payload: object): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(aad(kind));
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]).toString(
      'base64url',
    );
  }

  /** The payload, or undefined if the token is malformed, forged, or of another kind. */
  open(kind: TokenKind, token: string): unknown {
    if (token.length === 0 || token.length > MAX_SEALED_LENGTH || !/^[A-Za-z0-9_-]+$/.test(token)) {
      return undefined;
    }
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= 1 + IV_BYTES + TAG_BYTES || raw[0] !== VERSION) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(1, 1 + IV_BYTES));
      decipher.setAAD(aad(kind));
      decipher.setAuthTag(raw.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(raw.subarray(1 + IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]);
      return JSON.parse(plain.toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  toJSON(): string {
    return '[TokenSealer]';
  }
}

function aad(kind: TokenKind): Buffer {
  return Buffer.from(`smartmeter-mcp/${kind}/v${VERSION}`, 'utf8');
}

/** A short, stable fingerprint of a (long, sealed) client_id for binding codes and tokens to it. */
export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 22);
}

/** A random identifier for single-use tracking. */
export function randomId(): string {
  return randomBytes(16).toString('base64url');
}

/** A 32-byte key for another purpose, derived from the token key so it needs no extra secret. */
export function deriveKey(rootKey: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', rootKey, Buffer.alloc(0), `smartmeter-mcp/${purpose}`, 32));
}
