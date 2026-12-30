// Run with: node scripts/hash-password.mjs "YourStrongPassword"
import { webcrypto } from 'node:crypto';
const crypto = webcrypto;

const password = process.argv[2];
if (!password || password.length < 8) {
  console.error('Usage: node scripts/hash-password.mjs "<password (min 8 chars)>"');
  process.exit(1);
}

const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);

const b64 = (u8) => Buffer.from(u8).toString('base64');
console.log(`pbkdf2_sha256$100000$${b64(salt)}$${b64(new Uint8Array(bits))}`);
