import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

export interface StaffSessionUser {
  userId: number;
  username: string;
  fullName: string;
  roleLabel: string;
  isAdmin: boolean;
  permissions: string[];
}

export interface AuthRequest extends Request {
  user?: StaffSessionUser;
}

// Ephemeral in-memory fallback secret (per securecoder-persona: never written to disk or .env.example)
const FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSessionSecret(): string {
  const envSecret = process.env.ARKA_SESSION_SECRET;
  if (envSecret && envSecret.trim().length >= 16) {
    return envSecret.trim();
  }
  return FALLBACK_SESSION_SECRET;
}

export function normalizePinServer(raw: string | number | undefined | null): string {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10))
    .trim();
}

export function verifyNormalizedPin(expectedPinRaw: string, enteredPinRaw: string): boolean {
  const expected = normalizePinServer(expectedPinRaw);
  const entered = normalizePinServer(enteredPinRaw);
  if (!expected || !entered) return false;
  const h1 = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const h2 = crypto.createHash('sha256').update(entered, 'utf8').digest();
  return crypto.timingSafeEqual(h1, h2);
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export function signSessionToken(user: StaffSessionUser): string {
  const payload = {
    ...user,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token: string): StaffSessionUser | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');

  const bufA = Buffer.from(providedSig, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object') return null;
    if (!decoded.exp || Number(decoded.exp) < Date.now()) return null;
    return {
      userId: Number(decoded.userId) || 0,
      username: String(decoded.username || ''),
      fullName: String(decoded.fullName || ''),
      roleLabel: String(decoded.roleLabel || ''),
      isAdmin: Boolean(decoded.isAdmin),
      permissions: Array.isArray(decoded.permissions) ? decoded.permissions.map(String) : [],
    };
  } catch {
    return null;
  }
}

export const requireAuth = (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const user = verifySessionToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
  }

  req.user = user;
  next();
};
