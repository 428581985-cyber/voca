"use client";
import { useEffect, useRef } from "react";
import { api } from "@/lib/client/api";
import { emitWordChanged } from "@/lib/client/word-events";
import { useToast } from "./Toast";

export type CollectTarget = { spelling: string } | { wordIds: string[]; exclude?: string };

/**
 * 一键收入「我的生词」：
 * 网页内任意标星 / 收藏入口直接静默写入统一的「我的生词」，不再弹繁琐的选书框。
 */
export default function CollectModal({ target, onClose }: { target: CollectTarget | null; onClose: (added: boolean) => void }) {
  const { toast } = useToast();
  const running = useRef(false);

  useEffect(() => {
    if (!target || running.current) return;
    running.current = true;
    const req = "spelling" in target
      ? api<{ added: boolean; spelling: string }>("/api/my-words", { method: "POST", json: { spelling: target.spelling } })
          .then((r) => {
            toast(r.added ? `已加入「我的生词」` : `「${target.spelling}」已在我的生词中`);
            if (r.added) emitWordChanged(target.spelling);
            return r.added;
          })
      : api<{ added: boolean; count: number; existed?: number }>("/api/my-words", { method: "POST", json: { wordIds: target.wordIds } })
          .then((r) => {
            toast(r.count > 0 ? `已加入「我的生词」${r.count} 个` : "选中的词已在我的生词中");
            return r.added;
          });

    req
      .then((added) => onClose(added))
      .catch((e) => {
        toast(`加入失败：${(e as Error).message}`);
        onClose(false);
      })
      .finally(() => {
        running.current = false;
      });
  }, [target, onClose, toast]);

  return null;
}
