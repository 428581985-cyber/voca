import { cookies } from "next/headers";
import { requireUser } from "@/lib/auth";
import { DATE_COOKIE, resolveToday } from "@/lib/dates";
import { getStudyStats } from "@/lib/stats";
import StatsClient from "./stats-client";

export default async function StatsPage() {
  const user = await requireUser();
  const today = resolveToday((await cookies()).get(DATE_COOKIE)?.value);
  const initial = await getStudyStats(user.id, today, 180);
  return <StatsClient initial={initial} />;
}
