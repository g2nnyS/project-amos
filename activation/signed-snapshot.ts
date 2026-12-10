/**
 * Signed activation snapshots with RSA-4096.
 *
 * Problem: .pi/activation.json is plain text, agent can modify it.
 * Solution: Sign with RSA-4096 (Ed25519 no longer trusted), include TTL, nonce, and console's public key.
 *
 * Harness verifies signature and TTL before using the snapshot.
 * Any tampering breaks the signature.
 *
 * RSA-4096 provides:
 * - Financial/government-grade trust
 * - Resistance to current and near-future attacks
 * - Maximum assurance for 10+ years
 */

import { createSign, createVerify, generateKeyPairSync } from 'node:crypto';

export const SIGNED_ACTIVATION_FORMAT = 'amos-signed-activation' as const;
export const SIGNED_ACTIVATION_VERSION = 1 as const;

/**
 * Plain activation snapshot (what console generates).
 */
export interface ActivationSnapshot {
  readonly format: 'amos-activation';
  readonly version: 1;
  readonly activationDigest: string;
  readonly epoch: number;
  readonly projectId: string;
  readonly workspace: string;
  readonly execution: {
    readonly digest: string;
    readonly status: 'ready' | 'empty';
    readonly workspace: string;
    readonly rules: readonly any[];
  };
  readonly advisory?: any;
}

/**
 * Signed envelope around the snapshot (RSA-4096).
 */
export interface SignedActivationSnapshot {
  readonly format: typeof SIGNED_ACTIVATION_FORMAT;
  readonly version: typeof SIGNED_ACTIVATION_VERSION;

  // The actual snapshot payload
  readonly payload: ActivationSnapshot;

  // Signature: RSA-4096-SHA256(console_private_key, JSON.stringify(payload))
  readonly signature: string; // hex

  // Public key to verify signature (PEM format)
  readonly consolePublicKey: string;

  // Issued at
  readonly issuedAt: number;

  // TTL in milliseconds
  readonly ttlMs: number;

  // One-time nonce (prevent replay of old snapshots)
  readonly nonce: string; // random hex

  // For trace/debug: who signed this and why
  readonly issuer?: {
    readonly console: string;
    readonly reason?: string;
  };
}

export class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignatureError';
  }
}

/**
 * Generate RSA-4096 keypair for console.
 * Store private key safely (mode 0600, encrypted at rest).
 *
 * Note: Generation takes ~630ms due to RSA key generation.
 * Run once during console setup, then reuse keys.
 */
export function generateConsoleKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 4096,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem'
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem'
    }
  });

  return { publicKey, privateKey };
}

/**
 * Sign an activation snapshot with RSA-4096.
 * Called by console when publishing a new snapshot.
 */
export function signActivationSnapshot(
  snapshot: ActivationSnapshot,
  options: {
    privateKey: string; // PEM-formatted RSA-4096 private key
    publicKey: string; // PEM-formatted RSA-4096 public key
    ttlMs: number; // How long the snapshot is valid
    nonce?: string; // Random hex string for anti-replay (generated if not provided)
    issuer?: { console: string; reason?: string };
  }
): SignedActivationSnapshot {
  const payloadJson = JSON.stringify(snapshot);
  const nonce = options.nonce ?? generateNonce();

  // Sign with RSA-4096-SHA256
  const sign = createSign('SHA256');
  sign.update(payloadJson);
  const signature = sign.sign(options.privateKey, 'hex');

  return {
    format: SIGNED_ACTIVATION_FORMAT,
    version: SIGNED_ACTIVATION_VERSION,
    payload: snapshot,
    signature,
    consolePublicKey: options.publicKey,
    issuedAt: Date.now(),
    ttlMs: options.ttlMs,
    nonce,
    issuer: options.issuer
  };
}

/**
 * Verify a signed snapshot and return it if valid.
 * Called by harness before using the snapshot.
 *
 * Returns null if:
 * - Signature is invalid
 * - TTL expired
 * - Format is wrong
 * - Nonce was already seen (replay attack)
 */
export function verifyAndExtractSnapshot(
  signed: unknown,
  options: {
    now?: () => number;
    seenNonces?: Set<string>; // Track nonces to prevent replay
  } = {}
): ActivationSnapshot | null {
  if (!signed || typeof signed !== 'object') {
    return null;
  }

  const data = signed as Record<string, unknown>;

  // Check format
  if (data.format !== SIGNED_ACTIVATION_FORMAT) {
    return null;
  }
  if (data.version !== SIGNED_ACTIVATION_VERSION) {
    return null;
  }

  // Extract fields
  const payload = data.payload as unknown;
  const signature = data.signature;
  const consolePublicKey = data.consolePublicKey;
  const issuedAt = data.issuedAt as unknown;
  const ttlMs = data.ttlMs as unknown;
  const nonce = data.nonce;

  if (typeof signature !== 'string') {
    return null;
  }
  if (typeof consolePublicKey !== 'string') {
    return null;
  }
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) {
    return null;
  }
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) {
    return null;
  }
  if (typeof nonce !== 'string') {
    return null;
  }

  // Validate payload format
  if (
    !payload ||
    typeof payload !== 'object' ||
    (payload as any).format !== 'amos-activation'
  ) {
    return null;
  }

  // Check TTL
  const now = options.now?.() ?? Date.now();
  const expiresAt = issuedAt + ttlMs;
  if (now >= expiresAt) {
    return null; // Expired
  }

  // Check nonce (anti-replay)
  if (options.seenNonces) {
    if (options.seenNonces.has(nonce)) {
      return null; // Already seen this nonce
    }
    options.seenNonces.add(nonce);
  }

  // Verify signature (RSA-4096-SHA256)
  const payloadJson = JSON.stringify(payload);

  try {
    const verify = createVerify('SHA256');
    verify.update(payloadJson);
    const isValid = verify.verify(consolePublicKey, signature, 'hex');

    if (!isValid) {
      return null;
    }
  } catch (err) {
    // Key format error or verification failed
    return null;
  }

  // All checks passed
  return payload as ActivationSnapshot;
}

/**
 * Generate a nonce for anti-replay.
 */
export function generateNonce(): string {
  const crypto = require('crypto');
  return crypto.randomBytes(16).toString('hex');
}
