import crypto from 'crypto';

// Registration details have to survive between /register and /verify-email.
// Memory is not enough on serverless hosting, where the second request can land
// on another instance. So the client carries them back as an encrypted token
// that only the server can read.
const TTL_MS = 60 * 60 * 1000; // outlives a resent 10-minute code

const getKey = () =>
  crypto.createHash('sha256').update(`pending-registration:${process.env.JWT_SECRET}`).digest();

// Returns undefined without a JWT_SECRET, since the key would be guessable.
export function sealRegistration(email, data) {
  if (!process.env.JWT_SECRET) return undefined;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const payload = JSON.stringify({ email: email.toLowerCase(), data, expiresAt: Date.now() + TTL_MS });
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

// Returns the registration data, or null if the token is missing, altered,
// expired, or was issued for another email address.
export function openRegistration(email, token) {
  if (typeof token !== 'string' || !process.env.JWT_SECRET) return null;
  try {
    const raw = Buffer.from(token, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(
      Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    );
    if (payload.email !== email.toLowerCase() || Date.now() > payload.expiresAt) return null;
    return payload.data;
  } catch {
    return null;
  }
}
