import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';

export class PaidAiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Public demo throttle: each visitor IP may ask for 3 recommendations a minute and
// 20 a day. The shared global budget (AI_DAILY_CALL_LIMIT, 10/minute, 2 concurrent)
// still applies on top of this so one busy demo cannot drain the provider quota.
const PUBLIC_IP_PER_MINUTE = 3;
const PUBLIC_IP_PER_DAY = 20;
const PUBLIC_MINUTE_MESSAGE = '요청이 너무 잦아요. 잠시 후 다시 시도해 주세요.';
const PUBLIC_DAY_MESSAGE = '오늘 체험 횟수를 모두 사용했어요. 내일 다시 시도해 주세요.';
const PUBLIC_BUSY_MESSAGE = '지금 체험하시는 분이 많아요. 잠시 후 다시 시도해 주세요.';

// A shared Redis transaction reserves provider attempts BEFORE the call. All
// deployments for this key must use the same Redis and AI_BUDGET_NAMESPACE.
// KEYS[4]/KEYS[5] (per-IP minute/day window) are optional; public demo mode passes them.
const RESERVE = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
if KEYS[4] then
  if tonumber(redis.call('GET', KEYS[4]) or '0') >= tonumber(ARGV[5]) then return 2 end
  if tonumber(redis.call('GET', KEYS[5]) or '0') >= tonumber(ARGV[6]) then return 3 end
end
if tonumber(redis.call('GET', KEYS[1]) or '0') + tonumber(ARGV[3]) > tonumber(ARGV[4]) then return 0 end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= 10 then return 0 end
if redis.call('ZCARD', KEYS[3]) >= 2 then return 0 end
redis.call('INCRBY', KEYS[1], ARGV[3]); redis.call('EXPIRE', KEYS[1], 172800)
redis.call('INCR', KEYS[2]); redis.call('EXPIRE', KEYS[2], 120)
if KEYS[4] then
  redis.call('INCR', KEYS[4]); redis.call('EXPIRE', KEYS[4], 120)
  redis.call('INCR', KEYS[5]); redis.call('EXPIRE', KEYS[5], 172800)
end
redis.call('ZADD', KEYS[3], now + 120000, ARGV[2]); redis.call('EXPIRE', KEYS[3], 180)
return 1`;

export function isPublicDemo(): boolean {
  return process.env.PUBLIC_DEMO === 'true';
}

function authenticate(request: Request) {
  if (!process.env.GEMINI_API_KEY || process.env.PAID_AI_ENABLED === 'false') return; // deterministic free fallback
  const expected = process.env.AI_ACCESS_TOKEN;
  if (!expected || expected.length < 32) throw new PaidAiError(503, 'Paid AI is not enabled');
  const actual = request.headers.get('authorization') || '';
  const digest = (s: string) => createHash('sha256').update(s).digest();
  if (!timingSafeEqual(digest(actual), digest(`Bearer ${expected}`))) {
    throw new PaidAiError(401, 'AI access token required');
  }
}

// Visitor identity for the public throttle: the first client address a proxy reports.
// Hashed so the Redis/IP state never stores a raw address.
function publicClientId(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const address = forwarded || request.headers.get('x-real-ip')?.trim() || 'anonymous';
  return createHash('sha256').update(address).digest('hex').slice(0, 24);
}

export async function readPaidJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  if (!isPublicDemo()) authenticate(request);
  if (!request.body) throw new PaidAiError(400, 'JSON body required');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new PaidAiError(413, 'Input too large'); }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch (error) {
    if (error instanceof PaidAiError) throw error;
    throw new PaidAiError(400, 'Invalid JSON');
  } finally { reader.releaseLock(); }
}

// Per-instance fallback for the public demo when Redis is not configured. Serverless
// instances do not share it, so it only bounds what a single warm instance can spend;
// configure Redis for limits that hold across instances and deployments.
interface LocalBudget {
  day: string;
  dayCount: number;
  minute: number;
  minuteCount: number;
  ipMinute: Map<string, number>;
  ipDay: Map<string, number>;
  leases: Map<string, number>;
}

const localBudget: LocalBudget = {
  day: '', dayCount: 0, minute: 0, minuteCount: 0,
  ipMinute: new Map(), ipDay: new Map(), leases: new Map(),
};

function acquireLocal(client: string, attempts: number, configured: number): () => Promise<void> {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const minute = Math.floor(now / 60000);
  if (localBudget.day !== day) { localBudget.day = day; localBudget.dayCount = 0; localBudget.ipDay.clear(); }
  if (localBudget.minute !== minute) { localBudget.minute = minute; localBudget.minuteCount = 0; localBudget.ipMinute.clear(); }
  for (const [lease, expires] of localBudget.leases) if (expires <= now) localBudget.leases.delete(lease);

  if ((localBudget.ipMinute.get(client) || 0) >= PUBLIC_IP_PER_MINUTE) {
    throw new PaidAiError(429, PUBLIC_MINUTE_MESSAGE);
  }
  if ((localBudget.ipDay.get(client) || 0) >= PUBLIC_IP_PER_DAY) {
    throw new PaidAiError(429, PUBLIC_DAY_MESSAGE);
  }
  if (localBudget.dayCount + attempts > configured) throw new PaidAiError(429, PUBLIC_BUSY_MESSAGE);
  if (localBudget.minuteCount >= 10) throw new PaidAiError(429, PUBLIC_BUSY_MESSAGE);
  if (localBudget.leases.size >= 2) throw new PaidAiError(429, PUBLIC_BUSY_MESSAGE);

  localBudget.dayCount += attempts;
  localBudget.minuteCount += 1;
  localBudget.ipMinute.set(client, (localBudget.ipMinute.get(client) || 0) + 1);
  localBudget.ipDay.set(client, (localBudget.ipDay.get(client) || 0) + 1);
  const lease = randomUUID();
  localBudget.leases.set(lease, now + 120000);
  return async () => { localBudget.leases.delete(lease); };
}

export async function acquirePaidAi(request: Request, attempts = 1): Promise<() => Promise<void>> {
  if (process.env.PAID_AI_ENABLED === 'false') throw new PaidAiError(503, 'Paid AI is disabled');
  const publicDemo = isPublicDemo();
  if (!publicDemo) authenticate(request);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) {
    throw new PaidAiError(503, 'Invalid provider attempt budget');
  }
  const url = process.env.AI_REDIS_REST_URL;
  const token = process.env.AI_REDIS_REST_TOKEN;
  const namespace = process.env.AI_BUDGET_NAMESPACE;
  const reportedLimit = Number(process.env.AI_DAILY_CALL_LIMIT || 100);
  const validLimit = Number.isInteger(reportedLimit) && reportedLimit >= 1 && reportedLimit <= 1000;
  if (!validLimit && !publicDemo) throw new PaidAiError(503, 'Invalid AI budget');
  const configured = validLimit ? reportedLimit : 100;
  const redisReady = Boolean(url?.startsWith('https://') && token && namespace && /^[\w-]{1,64}$/.test(namespace!));
  const client = publicDemo ? publicClientId(request) : '';
  if (!redisReady) {
    if (!publicDemo) throw new PaidAiError(503, 'Shared AI budget is not configured');
    return acquireLocal(client, attempts, configured);
  }
  const now = Date.now();
  const prefix = `paid-ai:${namespace}`;
  const active = `${prefix}:active`;
  const lease = randomUUID();
  const command = async (args: (string | number)[]) => {
    const response = await fetch(url!, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify(args), signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!response.ok) throw new Error('Budget store unavailable');
    const result = await response.json();
    if (result.error) throw new Error('Budget store error');
    return result.result;
  };
  try {
    const keys = publicDemo
      ? [`${prefix}:ip:${client}:minute`, `${prefix}:ip:${client}:day`]
      : [];
    const accepted = await command(['EVAL', RESERVE, publicDemo ? 5 : 3,
      `${prefix}:day:${new Date(now).toISOString().slice(0, 10)}`, `${prefix}:minute:${Math.floor(now / 60000)}`,
      active, ...keys, now, lease, attempts, configured,
      ...(publicDemo ? [PUBLIC_IP_PER_MINUTE, PUBLIC_IP_PER_DAY] : [])]);
    if (accepted === 2) throw new PaidAiError(429, PUBLIC_MINUTE_MESSAGE);
    if (accepted === 3) throw new PaidAiError(429, PUBLIC_DAY_MESSAGE);
    if (accepted !== 1) throw new PaidAiError(429, publicDemo
      ? PUBLIC_BUSY_MESSAGE
      : 'AI budget or concurrency limit reached');
  } catch (error) {
    if (error instanceof PaidAiError) throw error;
    if (publicDemo) {
      // Keep the public demo answering when the shared budget store is unreachable.
      console.error('Public demo budget store unavailable:', error instanceof Error ? error.message : error);
      return acquireLocal(client, attempts, configured);
    }
    throw new PaidAiError(503, 'AI budget unavailable');
  }
  return async () => { try { await command(['ZREM', active, lease]); } catch { /* expires automatically */ } };
}
