/**
 * In-memory fake of the ioredis surface used by the application, so unit tests
 * can exercise ChatService/AuthService without a live Redis server.
 *
 * Supported commands: get, set, del, expire, pexpire, ping, hincrby, hdel,
 * hkeys, hget, lrange, rpush, ltrim, scanStream, pipeline, eval.
 */

type PipelineOp = () => [Error | null, unknown];

interface Pipeline {
  rpush(...args: unknown[]): Pipeline;
  ltrim(...args: unknown[]): Pipeline;
  expire(...args: unknown[]): Pipeline;
  exec(): [Error | null, unknown][];
}

function matchesPattern(key: string, pattern: string): boolean {
  if (!pattern.includes('*')) return key === pattern;
  const [prefix, suffix] = pattern.split('*', 2);
  return key.startsWith(prefix) && key.endsWith(suffix);
}

function sliceRange<T>(items: T[], start: number, stop: number): T[] {
  const len = items.length;
  const from = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
  const to = stop < 0 ? len + stop : Math.min(stop, len - 1);
  if (from > to || len === 0) return [];
  return items.slice(from, to + 1);
}

export class FakeRedis {
  private readonly strings = new Map<string, string>();
  private readonly lists = new Map<string, string[]>();
  private readonly hashes = new Map<string, Map<string, string>>();
  readonly setLog: {
    key: string;
    value: string;
    mode?: string;
    ttl?: number;
  }[] = [];

  allKeys(): string[] {
    return [
      ...this.strings.keys(),
      ...this.lists.keys(),
      ...this.hashes.keys(),
    ];
  }

  get(key: string): string | null {
    return this.strings.get(key) ?? null;
  }

  set(key: string, value: string, mode?: string, ttl?: number): 'OK' {
    if (mode !== undefined && mode !== 'EX' && mode !== 'PX') {
      throw new Error(`Unsupported SET mode: ${String(mode)}`);
    }
    this.setLog.push({ key, value, mode, ttl });
    this.strings.set(key, value);
    return 'OK';
  }

  del(...keys: string[]): number {
    let removed = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) removed += 1;
    }
    return removed;
  }

  expire(_key: string, _seconds: number): number {
    return 1;
  }

  pexpire(_key: string, _milliseconds: number): number {
    return 1;
  }

  ping(): string {
    return 'PONG';
  }

  hincrby(key: string, field: string, increment: number): number {
    const hash = this.hashFor(key);
    const current = Number(hash.get(field) ?? 0);
    const next = current + increment;
    hash.set(field, String(next));
    return next;
  }

  hdel(key: string, ...fields: string[]): number {
    const hash = this.hashes.get(key);
    if (!hash) return 0;
    let removed = 0;
    for (const field of fields) {
      if (hash.delete(field)) removed += 1;
    }
    if (hash.size === 0) this.hashes.delete(key);
    return removed;
  }

  hkeys(key: string): string[] {
    return [...(this.hashes.get(key)?.keys() ?? [])];
  }

  hget(key: string, field: string): string | null {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  lrange(key: string, start: number, stop: number): string[] {
    return sliceRange(this.lists.get(key) ?? [], start, stop);
  }

  rpush(key: string, ...values: string[]): number {
    const list = this.lists.get(key) ?? [];
    list.push(...values);
    this.lists.set(key, list);
    return list.length;
  }

  ltrim(key: string, start: number, stop: number): 'OK' {
    const list = this.lists.get(key);
    if (!list) return 'OK';
    this.lists.set(key, sliceRange(list, start, stop));
    return 'OK';
  }

  scanStream({ match }: { match: string; count?: number }): Iterable<string[]> {
    const keys = this.allKeys().filter((key) => matchesPattern(key, match));
    return {
      *[Symbol.iterator]() {
        yield keys;
      },
    };
  }

  pipeline(): Pipeline {
    const ops: PipelineOp[] = [];
    const chain: Pipeline = {
      rpush: (...args: unknown[]) => {
        const [key, ...values] = args.map(String);
        ops.push(() => {
          try {
            return [null, this.rpush(key, ...values)];
          } catch (err) {
            return [err as Error, null];
          }
        });
        return chain;
      },
      ltrim: (...args: unknown[]) => {
        const [key, start, stop] = args.map(Number);
        ops.push(() => {
          try {
            return [null, this.ltrim(String(key), start, stop)];
          } catch (err) {
            return [err as Error, null];
          }
        });
        return chain;
      },
      expire: (...args: unknown[]) => {
        const [key, seconds] = args.map(Number);
        ops.push(() => {
          try {
            return [null, this.expire(String(key), seconds)];
          } catch (err) {
            return [err as Error, null];
          }
        });
        return chain;
      },
      exec: () => ops.map((op) => op()),
    };
    return chain;
  }

  /**
   * Implements the specific Lua script used by ChatService.markOffline
   * (conditional decrement that never leaves a negative counter), which is
   * the only script the application evaluates.
   */
  eval(_script: string, _numKeys: number, key: string, field: string): number {
    const current = Number(this.hget(key, field) ?? 0);
    if (current <= 0) return 0;
    const next = this.hincrby(key, field, -1);
    if (next <= 0) {
      this.hdel(key, field);
    }
    return next;
  }

  private hashFor(key: string): Map<string, string> {
    let hash = this.hashes.get(key);
    if (!hash) {
      hash = new Map<string, string>();
      this.hashes.set(key, hash);
    }
    return hash;
  }
}
