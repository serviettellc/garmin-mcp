/**
 * Signing and encryption primitives. Every key is derived from MASTER_SECRET with
 * HKDF and a purpose string, so one secret never does two jobs.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64uEncode(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function b64Decode(value: string): Uint8Array<ArrayBuffer> {
  return b64uDecode(value.replace(/\s+/g, ""));
}

const HKDF_SALT = encoder.encode("garmin-mcp/v1");
const keyCache = new Map<string, Promise<CryptoKey>>();

function deriveKey(secret: string, purpose: string, kind: "hmac" | "aes"): Promise<CryptoKey> {
  const cacheKey = `${kind}\u0000${purpose}\u0000${secret}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    if (keyCache.size > 2000) keyCache.clear();
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
      const params = { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: encoder.encode(`${kind}:${purpose}`) };
      return kind === "hmac"
        ? crypto.subtle.deriveKey(params, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"])
        : crypto.subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    })();
    keyCache.set(cacheKey, key);
  }
  return key;
}

export async function hmac(secret: string, purpose: string, data: string): Promise<string> {
  const key = await deriveKey(secret, purpose, "hmac");
  return b64uEncode(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

export async function hmacVerify(secret: string, purpose: string, data: string, signature: string): Promise<boolean> {
  let sig: Uint8Array<ArrayBuffer>;
  try {
    sig = b64uDecode(signature);
  } catch {
    return false;
  }
  const key = await deriveKey(secret, purpose, "hmac");
  return crypto.subtle.verify("HMAC", key, sig, encoder.encode(data));
}

/** `base64url(json).signature`. `exp` is seconds since the epoch and is enforced on verify. */
export async function signToken<T extends { exp: number }>(secret: string, purpose: string, payload: T): Promise<string> {
  const body = b64uEncode(encoder.encode(JSON.stringify(payload)));
  return `${body}.${await hmac(secret, purpose, body)}`;
}

export async function verifyToken<T extends { exp: number }>(
  secret: string,
  purpose: string,
  token: string | null | undefined,
): Promise<T | null> {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  if (!(await hmacVerify(secret, purpose, body, token.slice(dot + 1)))) return null;
  try {
    const payload = JSON.parse(decoder.decode(b64uDecode(body))) as T;
    if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** AES-256-GCM. `aad` binds the ciphertext to its owner so it cannot be replayed under another. */
export async function seal(secret: string, purpose: string, plaintext: string, aad: string): Promise<string> {
  const key = await deriveKey(secret, purpose, "aes");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(plaintext),
  );
  return `v1.${b64uEncode(iv)}.${b64uEncode(ciphertext)}`;
}

export async function unseal(secret: string, purpose: string, sealed: string, aad: string): Promise<string | null> {
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  try {
    const key = await deriveKey(secret, purpose, "aes");
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64uDecode(parts[1]!), additionalData: encoder.encode(aad) },
      key,
      b64uDecode(parts[2]!),
    );
    return decoder.decode(plaintext);
  } catch {
    return null;
  }
}

export function randomId(bytes = 18): string {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Unambiguous upper-case alphabet (no 0/O, 1/I/L). 5 bits per character. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function randomCode(length = 24): string {
  const out: string[] = [];
  // Rejection sampling keeps the distribution uniform over the 31-character alphabet.
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      const index = byte & 0x1f;
      if (index < CODE_ALPHABET.length && out.length < length) out.push(CODE_ALPHABET[index]!);
    }
  }
  return out.join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
