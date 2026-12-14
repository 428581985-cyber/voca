import { withUser, ok } from "@/lib/api";
import { prisma } from "@/lib/db";

type StudySyncStore = {
  sessions?: Record<string, unknown>;
  clearedAt?: Record<string, number>;
  carry?: { items?: unknown[]; updatedAt?: number };
};

async function readStudySync(userId: string): Promise<StudySyncStore> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { settings: true } });
  const settings = (row?.settings ?? {}) as Record<string, unknown>;
  const sync = settings.studySync;
  return sync && typeof sync === "object" ? (sync as StudySyncStore) : {};
}

/** 读取跨设备学习进度快照（电脑 / 手机共享当前本组断点与结转词） */
export const GET = withUser(async (_req, _ctx, user) => {
  const sync = await readStudySync(user.id);
  return ok({
    sessions: sync.sessions ?? {},
    clearedAt: sync.clearedAt ?? {},
    carry: sync.carry ?? null,
  });
});

/** 写入或清空某模式下的当前组学习进度（直接合入 user_profile.settings->studySync，零表结构变更） */
export const POST = withUser(async (req, _ctx, user) => {
  const body = (await req.json().catch(() => ({}))) as {
    key?: string;
    snapshot?: Record<string, unknown>;
    clear?: boolean;
    clearedAt?: number;
    carry?: { items?: unknown[]; updatedAt?: number };
  };
  const key = typeof body.key === "string" ? body.key.slice(0, 64) : "";
  if (!key && !body.carry) return ok({ saved: false });

  const cur = await readStudySync(user.id);
  const sessions = { ...(cur.sessions ?? {}) };
  const clearedAt = { ...(cur.clearedAt ?? {}) };
  let carry = cur.carry;

  if (key) {
    if (body.clear) {
      delete sessions[key];
      clearedAt[key] = typeof body.clearedAt === "number" ? body.clearedAt : Date.now();
    } else if (body.snapshot && typeof body.snapshot === "object") {
      const incomingAt = Number(body.snapshot.updatedAt ?? Date.now());
      const prevCleared = Number(clearedAt[key] ?? 0);
      const prevSnapAt = Number(((sessions[key] as Record<string, unknown> | undefined)?.updatedAt) ?? 0);
      if (incomingAt >= prevCleared && incomingAt >= prevSnapAt) {
        sessions[key] = { ...body.snapshot, updatedAt: incomingAt };
      }
    }
  }

  if (body.carry && typeof body.carry === "object") {
    const incomingCarryAt = Number(body.carry.updatedAt ?? Date.now());
    const prevCarryAt = Number(carry?.updatedAt ?? 0);
    if (incomingCarryAt >= prevCarryAt) {
      carry = {
        items: Array.isArray(body.carry.items) ? body.carry.items.slice(0, 30) : [],
        updatedAt: incomingCarryAt,
      };
    }
  }

  const nextSync: StudySyncStore = { sessions, clearedAt, carry };
  await prisma.$executeRaw`UPDATE user_profile SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{studySync}', ${JSON.stringify(nextSync)}::jsonb, true) WHERE id = ${user.id}`;
  return ok({ saved: true });
});
