/**
 * 离线完整词条的全局协议版本号。
 * 当服务端词条结构、例句提取策略或展示视图发生需要全量刷新旧缓存的变更时递增此版本号。
 */
export const OFFLINE_DETAIL_VERSION = 2;

export type WordFingerprintInput = {
  dictUpdatedAt?: Date | string | null;
  deepseekAt?: Date | string | null;
  openaiAt?: Date | string | null;
  noteUpdatedAt?: Date | string | null;
};

const ts = (v: Date | string | null | undefined): number => {
  if (!v) return 0;
  const n = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * 为单个词条生成与用户绑定的通用内容指纹（类 ETag）：
 * 只要词典、AI 资料、个人笔记任一发生变化，或全局协议版本号递增，指纹即变化。
 */
export function buildWordFingerprint(input: WordFingerprintInput): string {
  return `${OFFLINE_DETAIL_VERSION}:${ts(input.dictUpdatedAt)}:${ts(input.deepseekAt)}:${ts(input.openaiAt)}:${ts(input.noteUpdatedAt)}`;
}
