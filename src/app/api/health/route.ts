import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

/** 轻量健康检查（不返回任何密钥值，仅排查云端数据库与运行环境） */
export async function GET() {
  const envCheck = {
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
    hasSessionSecret: Boolean(process.env.SESSION_SECRET),
    hasOwnerCode: Boolean(process.env.OWNER_LOGIN_CODE),
    hasResendKey: Boolean(process.env.RESEND_API_KEY),
    nodeEnv: process.env.NODE_ENV ?? "",
  };
  try {
    const count = await prisma.user.count();
    return NextResponse.json({ ok: true, db: "connected", users: count, env: envCheck });
  } catch (e) {
    return NextResponse.json(
      { ok: false, db: "error", message: (e as Error).message, env: envCheck },
      { status: 500 },
    );
  }
}
