import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

/** 个人自用入口：已登录直达 /home，未登录直达 /login，不再展示对外宣传落地页 */
export default async function Index() {
  const user = await getCurrentUser();
  redirect(user ? "/home" : "/login");
}
