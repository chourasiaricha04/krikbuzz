import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import type { Request, RequestHandler } from 'express';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';

const kdf = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export interface User { id: number; email: string; name: string; role: 'fan' | 'admin' }
declare global { namespace Express { interface Request { user?: User } } }

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await kdf(password, salt, 64)).toString('hex')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await kdf(password, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}

export function createAuth(db: Db, secret: string) {
  // Checked when an email is unknown, so a login takes the same time either way.
  const decoy = hashPassword(randomBytes(12).toString('hex'));
  const sign = (u: User) => jwt.sign({}, secret, { subject: String(u.id), expiresIn: '7d', algorithm: 'HS256' });

  async function fromRequest(req: Request): Promise<User | null> {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return null;
    let id: number;
    try { id = Number(jwt.verify(token, secret, { algorithms: ['HS256'] }).sub); } catch { return null; }
    // The role is read from the database on every request; it is never trusted from the token.
    const { rows } = await db.query<User>('SELECT id, email, name, role FROM users WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  const optional: RequestHandler = async (req, _res, next) => { req.user = (await fromRequest(req)) ?? undefined; next(); };
  const required: RequestHandler = async (req, _res, next) => {
    const user = await fromRequest(req);
    if (!user) throw new ApiError(401, 'unauthorized', 'Log in to do that.');
    req.user = user;
    next();
  };
  const admin: RequestHandler = (req, _res, next) => {
    if (req.user?.role !== 'admin') throw new ApiError(403, 'forbidden', 'Only an admin can do that.');
    next();
  };

  return {
    optional, required, admin,
    async signup(email: string, password: string, name: string) {
      const { rows } = await db.query<User>(
        `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO NOTHING RETURNING id, email, name, role`,
        [email.toLowerCase(), name, await hashPassword(password)]);
      if (!rows[0]) throw new ApiError(409, 'email_taken', 'An account with this email already exists. Log in instead.');
      return { token: sign(rows[0]), user: rows[0] };
    },
    async login(email: string, password: string) {
      const { rows } = await db.query<User & { password_hash: string }>('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
      const ok = await verifyPassword(password, rows[0]?.password_hash ?? (await decoy));
      if (!rows[0] || !ok) return null;
      const { id, name, role } = rows[0];
      const user: User = { id, email: rows[0].email, name, role };
      return { token: sign(user), user };
    },
    async ensureAdmin(email: string, password: string) {
      await db.query(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Admin', $2, 'admin')
         ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
        [email.toLowerCase(), await hashPassword(password)]);
    },
  };
}
