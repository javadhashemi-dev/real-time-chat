import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { PrismaService } from '../prisma/prisma.service';

const PRESENCE_TTL_MS = 90_000;
const PRESENCE_REFRESH_MS = 30_000;
const HISTORY_CACHE_TTL_S = 3600;
const HISTORY_CACHE_MAX = 50;

interface Presence {
  roomId: string;
  email: string;
}

@Injectable()
export class ChatService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatService.name);
  /** socketIds this process currently owns — used to refresh presence TTLs */
  private readonly activeSockets = new Set<string>();
  private heartbeatTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.resetPresence();
    await this.resetOnlinePresence();
    this.heartbeatTimer = setInterval(() => {
      void this.refreshPresence();
    }, PRESENCE_REFRESH_MS);
    this.heartbeatTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  getRoomById(roomId: string) {
    return this.prisma.room.findUnique({ where: { id: roomId } });
  }

  async createMessage(roomId: string, email: string, content: string) {
    const message = await this.prisma.message.create({
      data: { roomId, email, content },
    });
    await this.pushHistoryCache(roomId, message);
    return message;
  }

  async getHistory(roomId: string, take = 50) {
    const key = ChatService.historyKey(roomId);
    const cached = await this.redis.client.lrange(key, -take, -1);
    if (cached.length > 0) {
      return cached
        .map((entry) => ChatService.parseHistoryEntry(entry))
        .filter(Boolean);
    }

    const messages = await this.prisma.message.findMany({
      where: { roomId },
      orderBy: { createdAt: 'desc' },
      take,
    });
    const chronological = messages.reverse();
    await this.backfillHistoryCache(roomId, chronological);
    return chronological;
  }

  // ---------- direct messages ----------

  getUserByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true },
    });
  }

  async createDirectMessage(
    senderEmail: string,
    recipientEmail: string,
    content: string,
  ) {
    const message = await this.prisma.directMessage.create({
      data: { senderEmail, recipientEmail, content },
    });
    await this.pushDmHistoryCache(
      ChatService.dmKey(senderEmail, recipientEmail),
      message,
    );
    return message;
  }

  async getDirectMessageHistory(
    email: string,
    peerEmail: string,
    take = 50,
  ): Promise<{
    pairKey: string;
    messages: {
      id: string;
      senderEmail: string;
      recipientEmail: string;
      content: string;
      createdAt: Date;
    }[];
  }> {
    const pairKey = ChatService.dmKey(email, peerEmail);
    const key = ChatService.dmHistoryKey(pairKey);
    const cached = await this.redis.client.lrange(key, -take, -1);
    if (cached.length > 0) {
      return {
        pairKey,
        messages: cached
          .map((entry) => ChatService.parseDmHistoryEntry(entry))
          .filter(
            (
              message,
            ): message is {
              id: string;
              senderEmail: string;
              recipientEmail: string;
              content: string;
              createdAt: Date;
            } => message !== null,
          ),
      };
    }

    const messages = await this.prisma.directMessage.findMany({
      where: {
        OR: [
          { senderEmail: email, recipientEmail: peerEmail },
          { senderEmail: peerEmail, recipientEmail: email },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    const chronological = messages.reverse();
    await this.backfillDmHistoryCache(pairKey, chronological);
    return { pairKey, messages: chronological };
  }

  async getDirectMessageConversations(email: string, take = 100) {
    const messages = await this.prisma.directMessage.findMany({
      where: { OR: [{ senderEmail: email }, { recipientEmail: email }] },
      orderBy: { createdAt: 'desc' },
      take,
    });
    const lastByPeer = new Map<
      string,
      {
        id: string;
        senderEmail: string;
        recipientEmail: string;
        content: string;
        createdAt: Date;
      }
    >();
    for (const message of messages) {
      const peer =
        message.senderEmail === email
          ? message.recipientEmail
          : message.senderEmail;
      if (!lastByPeer.has(peer)) {
        lastByPeer.set(peer, message);
      }
    }
    return [...lastByPeer.entries()]
      .map(([peerEmail, lastMessage]) => ({ peerEmail, lastMessage }))
      .sort(
        (a, b) =>
          b.lastMessage.createdAt.getTime() - a.lastMessage.createdAt.getTime(),
      );
  }

  // ---------- global online presence ----------

  async markOnline(email: string): Promise<void> {
    await this.redis.client.hincrby(ChatService.ONLINE_KEY, email, 1);
  }

  async markOffline(email: string): Promise<void> {
    // Atomic conditional decrement: only decrement while the counter is > 0
    // and delete the field when it reaches 0. A spurious/duplicate decrement
    // (e.g. a disconnect whose matching connect never recorded) is a no-op
    // instead of pushing the counter negative and hiding a live user.
    await this.redis.client.eval(
      `
        local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
        if cur <= 0 then
          return 0
        end
        local n = redis.call('HINCRBY', KEYS[1], ARGV[1], -1)
        if tonumber(n) <= 0 then
          redis.call('HDEL', KEYS[1], ARGV[1])
        end
        return n
      `,
      1,
      ChatService.ONLINE_KEY,
      email,
    );
  }

  async getOnlineUsers(): Promise<string[]> {
    const emails = await this.redis.client.hkeys(ChatService.ONLINE_KEY);
    return emails.sort();
  }

  private async resetOnlinePresence(): Promise<void> {
    try {
      await this.redis.client.del(ChatService.ONLINE_KEY);
    } catch (err) {
      this.logger.warn(
        `Online presence reset failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async addUser(
    roomId: string,
    socketId: string,
    email: string,
  ): Promise<void> {
    this.activeSockets.add(socketId);
    await this.redis.client.set(
      ChatService.socketKey(socketId),
      JSON.stringify({ roomId, email }),
      'PX',
      PRESENCE_TTL_MS,
    );
  }

  async leaveRoom(roomId: string, socketId: string): Promise<void> {
    const presence = await this.getPresence(socketId);
    if (presence && presence.roomId === roomId) {
      await this.removePresence(socketId);
    }
  }

  async removeUser(socketId: string): Promise<string | undefined> {
    const presence = await this.getPresence(socketId);
    if (presence) {
      await this.removePresence(socketId);
    }
    return presence?.roomId;
  }

  async getUsers(roomId: string): Promise<string[]> {
    const emails = new Set<string>();
    const keys = await this.scanKeys(ChatService.SOCKET_PATTERN);
    for (const key of keys) {
      const presence = await this.readPresence(key);
      if (presence && presence.roomId === roomId) {
        emails.add(presence.email);
      }
    }
    return [...emails];
  }

  private static socketKey(socketId: string): string {
    return `chat:socket:${socketId}`;
  }

  private static readonly SOCKET_PATTERN = 'chat:socket:*';

  private static readonly ONLINE_KEY = 'chat:online';

  /** Canonical pair key for a DM between two users, order-independent. */
  static dmKey(a: string, b: string): string {
    return [a, b].sort().join(':');
  }

  private static historyKey(roomId: string): string {
    return `chat:history:${roomId}`;
  }

  private static dmHistoryKey(pairKey: string): string {
    return `chat:dm-history:${pairKey}`;
  }

  private static parseHistoryEntry(entry: string): {
    id: string;
    roomId: string;
    email: string;
    content: string;
    createdAt: Date;
  } | null {
    try {
      const parsed = JSON.parse(entry) as {
        id: string;
        roomId: string;
        email: string;
        content: string;
        createdAt: string;
      };
      return { ...parsed, createdAt: new Date(parsed.createdAt) };
    } catch {
      return null;
    }
  }

  private static parseDmHistoryEntry(entry: string): {
    id: string;
    senderEmail: string;
    recipientEmail: string;
    content: string;
    createdAt: Date;
  } | null {
    try {
      const parsed = JSON.parse(entry) as {
        id: string;
        senderEmail: string;
        recipientEmail: string;
        content: string;
        createdAt: string;
      };
      return { ...parsed, createdAt: new Date(parsed.createdAt) };
    } catch {
      return null;
    }
  }

  private async getPresence(socketId: string): Promise<Presence | undefined> {
    return this.readPresence(ChatService.socketKey(socketId));
  }

  private async readPresence(key: string): Promise<Presence | undefined> {
    const raw = await this.redis.client.get(key);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as Presence;
    } catch {
      await this.redis.client.del(key);
      return undefined;
    }
  }

  private async removePresence(socketId: string): Promise<void> {
    this.activeSockets.delete(socketId);
    await this.redis.client.del(ChatService.socketKey(socketId));
  }

  private async refreshPresence(): Promise<void> {
    try {
      await Promise.all(
        [...this.activeSockets].map((socketId) =>
          this.redis.client.pexpire(
            ChatService.socketKey(socketId),
            PRESENCE_TTL_MS,
          ),
        ),
      );
    } catch (err) {
      this.logger.warn(
        `Presence heartbeat failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async resetPresence(): Promise<void> {
    try {
      const keys = await this.scanKeys(ChatService.SOCKET_PATTERN);
      if (keys.length > 0) {
        await this.redis.client.del(...keys);
      }
      this.activeSockets.clear();
    } catch (err) {
      this.logger.warn(
        `Presence reset failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async scanKeys(pattern: string): Promise<string[]> {
    const keys: string[] = [];
    const stream = this.redis.client.scanStream({ match: pattern, count: 100 });
    for await (const chunk of stream) {
      keys.push(...(chunk as string[]));
    }
    return keys;
  }

  private async backfillHistoryCache(
    roomId: string,
    messages: {
      id: string;
      roomId: string;
      email: string;
      content: string;
      createdAt: Date;
    }[],
  ): Promise<void> {
    if (messages.length === 0) return;
    const key = ChatService.historyKey(roomId);
    const pipeline = this.redis.client.pipeline();
    for (const message of messages) {
      pipeline.rpush(key, JSON.stringify(message));
    }
    pipeline.ltrim(key, -HISTORY_CACHE_MAX, -1);
    pipeline.expire(key, HISTORY_CACHE_TTL_S);
    await pipeline.exec();
  }

  private async pushHistoryCache(
    roomId: string,
    message: {
      id: string;
      roomId: string;
      email: string;
      content: string;
      createdAt: Date;
    },
  ): Promise<void> {
    const key = ChatService.historyKey(roomId);
    await this.redis.client
      .pipeline()
      .rpush(key, JSON.stringify(message))
      .ltrim(key, -HISTORY_CACHE_MAX, -1)
      .expire(key, HISTORY_CACHE_TTL_S)
      .exec();
  }

  private async backfillDmHistoryCache(
    pairKey: string,
    messages: {
      id: string;
      senderEmail: string;
      recipientEmail: string;
      content: string;
      createdAt: Date;
    }[],
  ): Promise<void> {
    if (messages.length === 0) return;
    const key = ChatService.dmHistoryKey(pairKey);
    const pipeline = this.redis.client.pipeline();
    for (const message of messages) {
      pipeline.rpush(key, JSON.stringify(message));
    }
    pipeline.ltrim(key, -HISTORY_CACHE_MAX, -1);
    pipeline.expire(key, HISTORY_CACHE_TTL_S);
    await pipeline.exec();
  }

  private async pushDmHistoryCache(
    pairKey: string,
    message: {
      id: string;
      senderEmail: string;
      recipientEmail: string;
      content: string;
      createdAt: Date;
    },
  ): Promise<void> {
    const key = ChatService.dmHistoryKey(pairKey);
    await this.redis.client
      .pipeline()
      .rpush(key, JSON.stringify(message))
      .ltrim(key, -HISTORY_CACHE_MAX, -1)
      .expire(key, HISTORY_CACHE_TTL_S)
      .exec();
  }
}
