import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;

/**
 * Derive a 32-byte AES key from SESSION_SECRET using HKDF-SHA256.
 *
 * The context string separates keys for different purposes so that
 * compromising one derived key does not compromise another.
 *
 * Args:
 *   context: Purpose label mixed into the expand step.
 *
 * Returns:
 *   A 32-byte key suitable for AES-256.
 *
 * Raises:
 *   Error: SESSION_SECRET is missing or shorter than 32 characters.
 */
function deriveKey(context: string): Buffer {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('SESSION_SECRET env var must be set and at least 32 characters long');
  }
  const prk = crypto
    .createHmac('sha256', 'mailclient-hkdf-salt-v1')
    .update(secret)
    .digest();
  return crypto.createHmac('sha256', prk).update(`${context}\x01`).digest();
}

function getEncryptionKey(): Buffer {
  return deriveKey('storage-encryption-v1');
}

/**
 * Encrypt a UTF-8 string with AES-256-GCM.
 *
 * Args:
 *   data: Plain text to protect.
 *
 * Returns:
 *   Base64url payload of `iv || authTag || ciphertext`.
 */
export function encryptData(data: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([iv, tag, encrypted]).toString('base64url');
}

/**
 * Decrypt a payload produced by `encryptData`.
 *
 * Args:
 *   encryptedData: Base64url payload.
 *
 * Returns:
 *   Decrypted UTF-8 text, or null when authentication or decoding fails.
 *
 * Raises:
 *   Error: SESSION_SECRET is missing or too short, which is a configuration
 *     error rather than a corrupt payload.
 */
export function decryptData(encryptedData: string): string | null {
  const key = getEncryptionKey();
  try {
    const data = Buffer.from(encryptedData, 'base64url');

    if (data.length < IV_LENGTH + TAG_LENGTH) {
      return null;
    }

    const iv = data.subarray(0, IV_LENGTH);
    const tag = data.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const encrypted = data.subarray(IV_LENGTH + TAG_LENGTH);

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
