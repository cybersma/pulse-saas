/**
 * AES-GCM-256 helpers (Web Crypto) for encrypting workspace channel secrets in D1.
 *
 * Ciphertext format: `v1:<iv_base64url>.<ciphertext_base64url>`
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptJson(value: unknown, secret: string): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = enc.encode(JSON.stringify(value));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return `v1:${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(cipherBuf))}`;
}

export async function decryptJson<T>(payload: string | null | undefined, secret: string): Promise<T | null> {
  if (!payload || !payload.startsWith("v1:")) return null;
  const body = payload.slice(3);
  const dot = body.indexOf(".");
  if (dot <= 0) return null;
  try {
    const iv = b64urlDecode(body.slice(0, dot));
    const ct = b64urlDecode(body.slice(dot + 1));
    const key = await deriveAesKey(secret);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return JSON.parse(dec.decode(plainBuf)) as T;
  } catch {
    return null;
  }
}

/** Mask a secret string so the dashboard can confirm a value is set without revealing it. */
export function maskSecret(value: string | undefined): string | undefined {
  if (!value || value.trim().length === 0) return undefined;
  const trimmed = value.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}
