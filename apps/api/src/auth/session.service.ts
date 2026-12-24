import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';

export const SESSION_COOKIE = '__poof_sid';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export interface OwnerSession {
  githubUserId: number;
  githubLogin: string;
}

/** Opaque session tokens; only their SHA-256 is stored. */
@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  async create(owner: OwnerSession): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.prisma.session.create({
      data: { id: hash(token), ...owner, expiresAt: new Date(Date.now() + SESSION_TTL_MS) },
    });
    return token;
  }

  async resolve(token: string | undefined): Promise<OwnerSession | null> {
    if (!token) return null;
    const s = await this.prisma.session.findUnique({ where: { id: hash(token) } });
    if (!s) return null;
    if (s.expiresAt.getTime() < Date.now()) {
      await this.prisma.session.delete({ where: { id: s.id } }).catch(() => undefined);
      return null;
    }
    return { githubUserId: s.githubUserId, githubLogin: s.githubLogin };
  }

  async destroy(token: string | undefined): Promise<void> {
    if (token) await this.prisma.session.deleteMany({ where: { id: hash(token) } });
  }
}
