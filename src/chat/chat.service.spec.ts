import type { PrismaService } from '../prisma/prisma.service';
import type { RedisService } from '../redis/redis.service';
import { FakeRedis } from '../testing/fake-redis';
import { ChatService } from './chat.service';

jest.mock('../generated/prisma/client', () => ({
  PrismaClient: class {},
}));

const ROOM_ID = 'room-1';
const EMAIL_A = 'alice@example.com';
const EMAIL_B = 'bob@example.com';

function makeMessage(id: string, email: string, content: string) {
  return {
    id,
    roomId: ROOM_ID,
    email,
    content,
    createdAt: new Date(`2026-01-01T00:00:00.${id}Z`),
  };
}

function createService() {
  const messageCreate = jest.fn();
  const messageFindMany = jest.fn();
  const dmCreate = jest.fn();
  const dmFindMany = jest.fn();
  const prisma = {
    message: { create: messageCreate, findMany: messageFindMany },
    directMessage: { create: dmCreate, findMany: dmFindMany },
  } as unknown as PrismaService;
  const redis = { client: new FakeRedis() } as unknown as RedisService;
  const service = new ChatService(prisma, redis);
  return {
    service,
    prisma,
    redis,
    messageCreate,
    messageFindMany,
    dmCreate,
    dmFindMany,
  };
}

function parseId(raw: string): string {
  return (JSON.parse(raw) as { id: string }).id;
}

describe('ChatService.dmKey', () => {
  it('produces an order-independent pair key', () => {
    expect(ChatService.dmKey(EMAIL_A, EMAIL_B)).toBe(
      'alice@example.com:bob@example.com',
    );
    expect(ChatService.dmKey(EMAIL_B, EMAIL_A)).toBe(
      ChatService.dmKey(EMAIL_A, EMAIL_B),
    );
  });
});

describe('ChatService.createMessage', () => {
  it('persists the message and mirrors it to the history cache', async () => {
    const { service, redis, messageCreate } = createService();
    const message = makeMessage('m1', EMAIL_A, 'hello');
    messageCreate.mockResolvedValue(message);

    const created = await service.createMessage(ROOM_ID, EMAIL_A, 'hello');

    expect(created).toEqual(message);
    expect(messageCreate).toHaveBeenCalledWith({
      data: { roomId: ROOM_ID, email: EMAIL_A, content: 'hello' },
    });
    const cached = await redis.client.lrange('chat:history:room-1', 0, -1);
    expect(cached).toHaveLength(1);
    expect(parseId(cached[0])).toBe('m1');
  });
});

describe('ChatService.getHistory', () => {
  it('serves cached entries from Redis without touching the database', async () => {
    const { service, redis, messageFindMany } = createService();
    const m1 = makeMessage('m1', EMAIL_A, 'first');
    const m2 = makeMessage('m2', EMAIL_B, 'second');
    await redis.client.rpush(
      'chat:history:room-1',
      JSON.stringify(m1),
      JSON.stringify(m2),
    );

    const history = await service.getHistory(ROOM_ID);

    expect(messageFindMany).not.toHaveBeenCalled();
    expect(history.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('falls back to the database and backfills the cache on a miss', async () => {
    const { service, redis, messageFindMany } = createService();
    const m1 = makeMessage('m1', EMAIL_A, 'first');
    const m2 = makeMessage('m2', EMAIL_B, 'second');
    messageFindMany.mockResolvedValue([m2, m1]);

    const history = await service.getHistory(ROOM_ID);

    expect(history.map((m) => m.id)).toEqual(['m1', 'm2']);
    const cached = await redis.client.lrange('chat:history:room-1', 0, -1);
    expect(cached.map(parseId)).toEqual(['m1', 'm2']);
  });

  it('ignores corrupt cache entries', async () => {
    const { service, redis, messageFindMany } = createService();
    const m1 = makeMessage('m1', EMAIL_A, 'first');
    await redis.client.rpush(
      'chat:history:room-1',
      JSON.stringify(m1),
      '{oops',
    );

    const history = await service.getHistory(ROOM_ID);

    expect(messageFindMany).not.toHaveBeenCalled();
    expect(history.map((m) => m.id)).toEqual(['m1']);
  });
});

describe('ChatService direct messages', () => {
  it('persists a DM and mirrors it to the pair-keyed cache', async () => {
    const { service, redis, dmCreate } = createService();
    const message = {
      id: 'dm1',
      senderEmail: EMAIL_A,
      recipientEmail: EMAIL_B,
      content: 'secret',
      createdAt: new Date(),
    };
    dmCreate.mockResolvedValue(message);

    const created = await service.createDirectMessage(
      EMAIL_A,
      EMAIL_B,
      'secret',
    );

    expect(created.id).toBe('dm1');
    const cached = await redis.client.lrange(
      'chat:dm-history:alice@example.com:bob@example.com',
      0,
      -1,
    );
    expect(parseId(cached[0])).toBe('dm1');
  });

  it('reads DM history from the cache when populated', async () => {
    const { service, redis, dmFindMany } = createService();
    const message = {
      id: 'dm1',
      senderEmail: EMAIL_A,
      recipientEmail: EMAIL_B,
      content: 'secret',
      createdAt: new Date(),
    };
    await redis.client.rpush(
      'chat:dm-history:alice@example.com:bob@example.com',
      JSON.stringify(message),
    );

    const { pairKey, messages } = await service.getDirectMessageHistory(
      EMAIL_A,
      EMAIL_B,
    );

    expect(dmFindMany).not.toHaveBeenCalled();
    expect(pairKey).toBe('alice@example.com:bob@example.com');
    expect(messages.map((m) => m.id)).toEqual(['dm1']);
  });

  it('groups REST conversations by peer and sorts by recency', async () => {
    const { service, dmFindMany } = createService();
    const old = {
      id: 'old',
      senderEmail: EMAIL_A,
      recipientEmail: 'carol@example.com',
      content: 'older',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const newer = {
      id: 'newer',
      senderEmail: EMAIL_B,
      recipientEmail: EMAIL_A,
      content: 'newest',
      createdAt: new Date('2026-01-02T00:00:00Z'),
    };
    dmFindMany.mockResolvedValue([newer, old]);

    const conversations = await service.getDirectMessageConversations(EMAIL_A);

    expect(conversations.map((c) => c.peerEmail)).toEqual([
      EMAIL_B,
      'carol@example.com',
    ]);
    expect(conversations[0].lastMessage.content).toBe('newest');
  });
});

describe('ChatService online presence', () => {
  it('increments per-email socket counts', async () => {
    const { service, redis } = createService();
    await service.markOnline(EMAIL_A);
    await service.markOnline(EMAIL_A);

    await expect(service.getOnlineUsers()).resolves.toEqual([EMAIL_A]);
    expect(await redis.client.hincrby('chat:online', EMAIL_A, 0)).toBe(2);
  });

  it('removes the user when the last socket disconnects', async () => {
    const { service } = createService();
    await service.markOnline(EMAIL_A);
    await service.markOnline(EMAIL_A);

    await service.markOffline(EMAIL_A);
    await expect(service.getOnlineUsers()).resolves.toEqual([EMAIL_A]);

    await service.markOffline(EMAIL_A);
    await expect(service.getOnlineUsers()).resolves.toEqual([]);
  });

  it('is a no-op for a spurious decrement and never goes negative', async () => {
    const { service, redis } = createService();
    await service.markOffline(EMAIL_A);
    await service.markOffline(EMAIL_A);

    await expect(service.getOnlineUsers()).resolves.toEqual([]);
    expect(await redis.client.hkeys('chat:online')).toEqual([]);
  });
});

describe('ChatService room presence', () => {
  it('tracks which room each socket is in and derives room users', async () => {
    const { service } = createService();
    await service.addUser('room-a', 'sock-1', EMAIL_A);
    await service.addUser('room-a', 'sock-2', EMAIL_B);
    await service.addUser('room-b', 'sock-3', EMAIL_A);

    await expect(service.getUsers('room-a')).resolves.toEqual([
      EMAIL_A,
      EMAIL_B,
    ]);
    await expect(service.getUsers('room-b')).resolves.toEqual([EMAIL_A]);
  });

  it('removes a socket from its room on leave', async () => {
    const { service } = createService();
    await service.addUser('room-a', 'sock-1', EMAIL_A);
    await service.leaveRoom('room-a', 'sock-1');

    await expect(service.getUsers('room-a')).resolves.toEqual([]);
  });

  it('returns the former room on disconnect so the gateway can broadcast', async () => {
    const { service } = createService();
    await service.addUser('room-a', 'sock-1', EMAIL_A);

    await expect(service.removeUser('sock-1')).resolves.toBe('room-a');
    await expect(service.getUsers('room-a')).resolves.toEqual([]);
  });
});
