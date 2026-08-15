import { BadRequestException, ConflictException } from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../prisma/prisma.service';
import type { RedisService } from '../redis/redis.service';
import { FakeRedis } from '../testing/fake-redis';
import { AuthService, normalizeEmail, normalizePassword } from './auth.service';

jest.mock('../generated/prisma/client', () => ({
  PrismaClient: class {},
}));

const EMAIL = 'alice@example.com';
const PASSWORD = 'supersecret123';

function createService() {
  const findUnique = jest.fn();
  const create = jest.fn();
  const sign = jest.fn();
  const verify = jest.fn();
  const decode = jest.fn();
  const prisma = { user: { findUnique, create } } as unknown as PrismaService;
  const jwt = { sign, verify, decode } as unknown as JwtService;
  const redisClient = new FakeRedis();
  const redis = { client: redisClient } as unknown as RedisService;
  const service = new AuthService(prisma, jwt, redis);
  return {
    service,
    redisClient,
    findUnique,
    create,
    sign,
    decode,
  };
}

describe('normalizeEmail', () => {
  it('trims and lowercases the input', () => {
    expect(normalizeEmail('  Alice@Example.COM  ')).toBe('alice@example.com');
  });

  it('rejects non-string input', () => {
    expect(() => normalizeEmail(undefined)).toThrow(BadRequestException);
    expect(() => normalizeEmail(123)).toThrow(BadRequestException);
  });

  it('rejects empty or malformed emails', () => {
    expect(() => normalizeEmail('   ')).toThrow(BadRequestException);
    expect(() => normalizeEmail('not-an-email')).toThrow(BadRequestException);
    expect(() => normalizeEmail('a@b')).toThrow(BadRequestException);
  });

  it('rejects emails longer than 254 characters', () => {
    const tooLong = `${'a'.repeat(250)}@x.co`;
    expect(tooLong.length).toBeGreaterThan(254);
    expect(() => normalizeEmail(tooLong)).toThrow(BadRequestException);
  });
});

describe('normalizePassword', () => {
  it('accepts a valid password', () => {
    expect(normalizePassword(PASSWORD)).toBe(PASSWORD);
  });

  it('rejects short passwords', () => {
    expect(() => normalizePassword('short')).toThrow(BadRequestException);
  });

  it('rejects passwords longer than 128 characters', () => {
    expect(() => normalizePassword('a'.repeat(129))).toThrow(
      BadRequestException,
    );
  });

  it('rejects non-string input', () => {
    expect(() => normalizePassword(undefined)).toThrow(BadRequestException);
  });
});

describe('password hashing', () => {
  it('verifies a correct password round-trip', async () => {
    const hash = await AuthService.hashPassword(PASSWORD);
    expect(hash.startsWith('scrypt:')).toBe(true);
    await expect(AuthService.verifyPassword(PASSWORD, hash)).resolves.toBe(
      true,
    );
  });

  it('rejects a wrong password', async () => {
    const hash = await AuthService.hashPassword(PASSWORD);
    await expect(
      AuthService.verifyPassword('wrongpassword', hash),
    ).resolves.toBe(false);
  });

  it('rejects a tampered hash', async () => {
    const hash = await AuthService.hashPassword(PASSWORD);
    const tampered = `${hash.slice(0, -2)}00`;
    await expect(AuthService.verifyPassword(PASSWORD, tampered)).resolves.toBe(
      false,
    );
  });

  it('rejects hashes that are not scrypt scheme', async () => {
    await expect(
      AuthService.verifyPassword(PASSWORD, 'md5:deadbeef'),
    ).resolves.toBe(false);
  });
});

describe('AuthService.register', () => {
  it('creates a user, stores a revocable session and returns a token', async () => {
    const { service, redisClient, findUnique, create, sign } = createService();
    const user = { id: 'u1', email: EMAIL, createdAt: new Date() };
    findUnique.mockResolvedValue(null);
    create.mockResolvedValue(user);
    sign.mockReturnValue('signed-token');

    const result = await service.register(EMAIL, PASSWORD);

    expect(result.user.email).toBe(EMAIL);
    expect(result.token).toBe('signed-token');
    expect(create).toHaveBeenCalledWith({
      data: {
        email: EMAIL,
        passwordHash: expect.stringMatching(/^scrypt:/) as string,
      },
      select: { id: true, email: true, createdAt: true },
    });
    const session = redisClient
      .allKeys()
      .filter((k) => k.startsWith('chat:session:'));
    expect(session).toHaveLength(1);
    expect(redisClient.get(session[0])).toBe('u1');
    expect(redisClient.setLog.some((c) => c.mode === 'EX')).toBe(true);
  });

  it('rejects a duplicate email with 409', async () => {
    const { service, findUnique, create } = createService();
    findUnique.mockResolvedValue({
      id: 'u1',
      email: EMAIL,
      createdAt: new Date(),
    });

    await expect(service.register(EMAIL, PASSWORD)).rejects.toThrow(
      ConflictException,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('translates a UNIQUE constraint race to 409', async () => {
    const { service, findUnique, create } = createService();
    findUnique.mockResolvedValue(null);
    create.mockRejectedValue({ code: 'P2002', message: 'unique constraint' });

    await expect(service.register(EMAIL, PASSWORD)).rejects.toThrow(
      ConflictException,
    );
  });

  it('rethrows unexpected database errors', async () => {
    const { service, findUnique, create } = createService();
    findUnique.mockResolvedValue(null);
    create.mockRejectedValue(new Error('db down'));

    await expect(service.register(EMAIL, PASSWORD)).rejects.toThrow('db down');
  });
});

describe('AuthService.login / logout', () => {
  it('signs a token and records the session', async () => {
    const { service, redisClient, sign } = createService();
    const user = { id: 'u1', email: EMAIL, createdAt: new Date() };
    sign.mockReturnValue('login-token');

    const result = await service.login(user);

    expect(result.token).toBe('login-token');
    const session = redisClient
      .allKeys()
      .filter((k) => k.startsWith('chat:session:'));
    expect(redisClient.get(session[0])).toBe('u1');
  });

  it('removes the session key on logout', async () => {
    const { service, redisClient, decode } = createService();
    redisClient.set('chat:session:j1', 'u1', 'EX', 604800);
    decode.mockReturnValue({ jti: 'j1' });

    await service.logout('some-token');

    expect(redisClient.get('chat:session:j1')).toBeNull();
  });

  it('is a no-op when the token has no jti', async () => {
    const { service, decode } = createService();
    decode.mockReturnValue(null);

    await expect(service.logout('some-token')).resolves.toBeUndefined();
  });
});

describe('AuthService.validateJwtPayload', () => {
  const payload = { sub: 'u1', email: EMAIL, jti: 'j1' };

  it('returns null without a jti', async () => {
    const { service } = createService();
    await expect(
      service.validateJwtPayload({ sub: 'u1', email: EMAIL }),
    ).resolves.toBeNull();
  });

  it('returns null when the session no longer exists', async () => {
    const { service } = createService();
    await expect(service.validateJwtPayload(payload)).resolves.toBeNull();
  });

  it('returns null when the session belongs to another user', async () => {
    const { service, redisClient } = createService();
    redisClient.set('chat:session:j1', 'other-user', 'EX', 604800);

    await expect(service.validateJwtPayload(payload)).resolves.toBeNull();
  });

  it('returns null when the user was deleted', async () => {
    const { service, redisClient, findUnique } = createService();
    redisClient.set('chat:session:j1', 'u1', 'EX', 604800);
    findUnique.mockResolvedValue(null);

    await expect(service.validateJwtPayload(payload)).resolves.toBeNull();
  });

  it('returns the user for a live session', async () => {
    const { service, redisClient, findUnique } = createService();
    const user = { id: 'u1', email: EMAIL, createdAt: new Date() };
    redisClient.set('chat:session:j1', 'u1', 'EX', 604800);
    findUnique.mockResolvedValue(user);

    await expect(service.validateJwtPayload(payload)).resolves.toEqual(user);
  });
});
