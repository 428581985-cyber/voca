import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "./db";
import { appendToWordbook, GLOBAL_SCOPE } from "./study";
import { saveSettings } from "./settings";

export type WordSource = "web" | "ext" | "mobile" | "import";

export const EXT_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

export function extJson(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: EXT_CORS });
}

export async function getOrCreateInboxBook(userId: string) {
  const existing = await prisma.wordbook.findFirst({
    where: { ownerId: userId, type: { not: "builtin" } },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true },
  });
  if (existing) return existing;
  return prisma.wordbook.create({
    data: { name: "我的生词", type: "custom", ownerId: userId, wordCount: 0 },
    select: { id: true, name: true },
  });
}

/**
 * 收入「我的生词」并强制重置为新词重背，同时记录加词来源（web / ext / mobile / import）：
 * 无论这些词此前是已掌握（mastered）、复习中（learning）还是已移出（removed），
 * 只要被用户查词收入生词本，一律重置为 status="new"，重新走完整 4 轮学习。
 */
export async function addWordsToMyWordsAndReset(userId: string, wordIds: string[], source: WordSource = "web") {
  const book = await getOrCreateInboxBook(userId);
  const r = await appendToWordbook(book.id, wordIds);

  const resetRes = await prisma.userWordProgress.updateMany({
    where: {
      userId,
      wordId: { in: wordIds },
      scope: GLOBAL_SCOPE,
      status: { not: "new" },
    },
    data: {
      status: "new",
      interval: 0,
      stability: null,
      difficulty: null,
      dueDate: null,
    },
  });

  if (wordIds.length) {
    const patch: Record<string, WordSource> = {};
    for (const id of wordIds) patch[id] = source;
    await prisma.$executeRaw`
      UPDATE user_profile
      SET settings = jsonb_set(
        COALESCE(settings, '{}'::jsonb),
        '{myWordSources}',
        COALESCE(settings->'myWordSources', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
        true
      )
      WHERE id = ${userId}
    `;
  }

  return {
    bookId: book.id,
    addedCount: r.added.length,
    existedCount: r.existed.length,
    resetCount: resetRes.count,
  };
}

export async function getMyWordSources(userId: string): Promise<Record<string, WordSource>> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { settings: true } });
  const raw = (row?.settings ?? {}) as Record<string, unknown>;
  const map = raw.myWordSources;
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return map as Record<string, WordSource>;
}

export async function ensureExtToken(userId: string, forceNew = false): Promise<string> {
  if (!forceNew) {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { settings: true } });
    const raw = (row?.settings ?? {}) as Record<string, unknown>;
    if (typeof raw.extToken === "string" && raw.extToken.length >= 16) return raw.extToken;
  }
  const token = `voca_${randomBytes(18).toString("hex")}`;
  await saveSettings(userId, { extToken: token });
  return token;
}

export async function resolveExtUser(req: Request): Promise<{ id: string; email: string } | null> {
  const auth = req.headers.get("authorization") ?? "";
  let token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) {
    const u = new URL(req.url);
    token = (u.searchParams.get("token") ?? "").trim();
  }
  if (!token || token.length < 16) return null;
  const rows = await prisma.$queryRaw<Array<{ id: string; email: string }>>`
    SELECT id, email FROM user_profile WHERE settings->>'extToken' = ${token} LIMIT 1
  `;
  return rows[0] ?? null;
}
