import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

export const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;
const JWT_TTL_SECONDS = Number(process.env.JWT_EXPIRES_IN_SECONDS ?? 604800);

function sessionKey(jti: string): string {
  return `chat:session:${jti}`;
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new BadRequestException('Email is required');
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH)
    throw new BadRequestException('Email is required');
  if (!EMAIL_PATTERN.test(email))
    throw new BadRequestException('A valid email is required');
  return email;
}

export function normalizePassword(raw: unknown): string {
  if (typeof raw !== 'string')
    throw new BadRequestException('Password is required');
  if (raw.length < PASSWORD_MIN_LENGTH)
    throw new BadRequestException(
      `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
    );
  if (raw.length > PASSWORD_MAX_LENGTH)
    throw new BadRequestException(
      `Password is too long (max ${PASSWORD_MAX_LENGTH} characters)`,
    );
  return raw;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly redis: RedisService,
  ) {}

  async register(email: string, password: string) {
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing)
      throw new ConflictException('An account with this email already exists');
    const passwordHash = await AuthService.hashPassword(password);
    let user;
    try {
      user = await this.prisma.user.create({
        data: { email, passwordHash },
        select: { id: true, email: true, createdAt: true },
      });
    } catch (err) {
      if (AuthService.isUniqueConstraintViolation(err)) {
        throw new ConflictException(
          'An account with this email already exists',
        );
      }
      throw err;
    }
    const { token, jti } = this.signToken(user.id, user.email);
    await this.storeSession(jti, user.id);
    return { user, token };
  }

  async validateUser(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return null;
    const valid = await AuthService.verifyPassword(password, user.passwordHash);
    if (!valid) return null;
    return { id: user.id, email: user.email, createdAt: user.createdAt };
  }

  async login(user: { id: string; email: string; createdAt: Date }) {
    const { token, jti } = this.signToken(user.id, user.email);
    await this.storeSession(jti, user.id);
    return { user, token };
  }

  async validateJwtPayload(payload: {
    sub: string;
    email: string;
    jti?: string;
  }) {
    if (!payload?.jti) return null;
    const sessionUserId = await this.redis.client.get(sessionKey(payload.jti));
    if (sessionUserId !== payload.sub) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user) return null;
    return { id: user.id, email: user.email, createdAt: user.createdAt };
  }

  async logout(token: string): Promise<void> {
    const payload = this.jwtService.decode<{ jti?: string } | null>(token);
    if (payload?.jti) {
      await this.redis.client.del(sessionKey(payload.jti));
    }
  }

  private signToken(
    userId: string,
    email: string,
  ): { token: string; jti: string } {
    const jti = randomUUID();
    const token = this.jwtService.sign({ sub: userId, email }, { jwtid: jti });
    return { token, jti };
  }

  private storeSession(jti: string, userId: string) {
    return this.redis.client.set(
      sessionKey(jti),
      userId,
      'EX',
      JWT_TTL_SECONDS,
    );
  }

  static async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const derived = await deriveKey(password, salt);
    return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`;
  }

  static async verifyPassword(
    password: string,
    stored: string,
  ): Promise<boolean> {
    const parts = stored.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const derived = await deriveKey(password, salt);
    return (
      derived.length === expected.length && timingSafeEqual(derived, expected)
    );
  }

  private static isUniqueConstraintViolation(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === 'P2002'
    );
  }
}
