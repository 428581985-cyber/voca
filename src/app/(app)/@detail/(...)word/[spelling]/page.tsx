import WordScreen from "@/components/WordScreen";
import { loadWord } from "@/app/(app)/word/[spelling]/load";

/**
 * 根级详情浮层拦截路由：拦截任意深度子路径（如 /wordbooks/[id]、/study/done）点词进入 /word/[spelling]，
 * 盖在原页面之上不卸载底层页面，返回即 0ms 关闭浮层、100% 从哪来回哪去。
 */
export default async function WordSheetDeepPage({ params, searchParams }: { params: Promise<{ spelling: string }>; searchParams: Promise<{ book?: string }> }) {
  const { spelling, initial, initialError } = await loadWord((await params).spelling, (await searchParams).book);
  return <WordScreen key={spelling} mode="overlay" spelling={spelling} initial={initial} initialError={initialError} />;
}
