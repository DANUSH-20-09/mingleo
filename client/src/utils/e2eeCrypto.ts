/**
 * Browser-native End-to-End Encryption (E2EE) helpers using Web Crypto API:
 * - Ephemeral ECDH P-256 key exchange per session
 * - Per-peer AES-256-GCM key derivation and authenticated encryption
 * - Short verification fingerprint derived from the shared secret
 */

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function generateEcdhKeyPair(): Promise<CryptoKeyPair | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle) return null;
  return window.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey', 'deriveBits']
  );
}

export async function exportPublicKeyJwk(publicKey: CryptoKey): Promise<JsonWebKey | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle) return null;
  return window.crypto.subtle.exportKey('jwk', publicKey);
}

export async function derivePeerAesKey(
  localPrivateKey: CryptoKey,
  remotePublicJwk: JsonWebKey
): Promise<{ aesKey: CryptoKey; fingerprint: string } | null> {
  if (typeof window === 'undefined' || !window.crypto?.subtle || !remotePublicJwk) return null;

  const remotePublicKey = await window.crypto.subtle.importKey(
    'jwk',
    remotePublicJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: 'ECDH', public: remotePublicKey },
    localPrivateKey,
    256
  );

  const hashBuffer = await window.crypto.subtle.digest('SHA-256', sharedBits);
  const hashBytes = new Uint8Array(hashBuffer);
  const fingerprint = Array.from(hashBytes.slice(0, 3))
    .map(b => b.toString(16).padStart(2, '0').toUpperCase())
    .join(':');

  const aesKey = await window.crypto.subtle.importKey(
    'raw',
    hashBuffer,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return { aesKey, fingerprint };
}

export async function encryptText(
  aesKey: CryptoKey,
  plaintext: string
): Promise<{ iv: string; ciphertext: string }> {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const encrypted = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encoded
  );
  return {
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptText(
  aesKey: CryptoKey,
  ivB64: string,
  ciphertextB64: string
): Promise<string> {
  const iv = fromBase64(ivB64);
  const ciphertext = fromBase64(ciphertextB64);
  const decrypted = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv) },
    aesKey,
    new Uint8Array(ciphertext)
  );
  return new TextDecoder().decode(decrypted);
}
