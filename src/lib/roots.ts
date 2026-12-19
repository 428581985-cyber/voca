import { ApiError } from "./api";
import { prisma } from "./db";
import { formatPhonetic } from "./dict";
import { wordCore } from "./word-view";

export type RootSiblingWord = {
  wordId: string;
  spelling: string;
  display: string | null;
  phonetic: string;
  def: string;
  status: "new" | "learning" | "mastered";
  formula: string;
};

export type RootFamilyPayload = {
  root: string;
  meaning: string;
  total: number;
  masteredCount: number;
  learningCount: number;
  words: RootSiblingWord[];
};

type FamilyRow = Omit<RootSiblingWord, "def" | "phonetic"> & {
  phonetic: string | null;
  translation: string | null;
  core: string | null;
  meaning: string | null;
  total: number;
  masteredCount: number;
  learningCount: number;
};

export async function getRootFamily(userId: string, rawRoot: string): Promise<RootFamilyPayload> {
  const root = rawRoot.replace(/[(（][^)）]*[)）]/g, "").replace(/[^A-Za-z]/g, "").toLowerCase();
  if (root.length < 2) throw new ApiError(400, "词根至少需要两个英文字母");

  // 两家都命中时沿用默认资料顺序。先按词去重、统计全家族，再截取列表。
  const rows = await prisma.$queryRaw<FamilyRow[]>`
    WITH sources AS (
      SELECT word_id, etymology, core, phonetic_us, 1 AS priority FROM word_ai_deepseek
      WHERE etymology IS NOT NULL
      UNION ALL
      SELECT word_id, etymology, core, phonetic_us, 2 FROM word_ai_openai
      WHERE etymology IS NOT NULL
    ), matches AS (
      SELECT DISTINCT ON (s.word_id) s.word_id, s.core, s.phonetic_us,
             nullif(trim(p.part->>'meaning'), '') AS meaning,
             coalesce(s.etymology->>'formula', '') AS formula
      FROM sources s
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.etymology->'parts') = 'array'
             THEN s.etymology->'parts' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS p(part, position)
      WHERE lower(regexp_replace(regexp_replace(p.part->>'part', '[(（][^)）]*[)）]', '', 'g'),
                                 '[^A-Za-z]', '', 'g')) = ${root}
      ORDER BY s.word_id, s.priority, p.position
    ), family AS (
      SELECT m.*, coalesce(u.status::text, 'new') AS status
      FROM matches m
      LEFT JOIN user_word_progress u ON u.word_id = m.word_id AND u.user_id = ${userId} AND u.scope = ''
      WHERE u.status IS DISTINCT FROM 'removed'
    )
    SELECT w.id AS "wordId", w.spelling, w.display, w.translation, f.core,
           coalesce(nullif(w.phonetic, ''), f.phonetic_us) AS phonetic, f.status, f.formula,
           (SELECT mode() WITHIN GROUP (ORDER BY meaning) FROM family) AS meaning,
           (count(*) OVER ())::int AS total,
           (count(*) FILTER (WHERE f.status = 'learning') OVER ())::int AS "learningCount",
           (count(*) FILTER (WHERE f.status = 'mastered') OVER ())::int AS "masteredCount"
    FROM family f JOIN word w ON w.id = f.word_id
    ORDER BY CASE f.status WHEN 'learning' THEN 0 WHEN 'new' THEN 1 ELSE 2 END, w.spelling
    LIMIT 60
  `;
  const summary = rows[0];
  return {
    root,
    meaning: summary?.meaning ?? "",
    total: summary?.total ?? 0,
    masteredCount: summary?.masteredCount ?? 0,
    learningCount: summary?.learningCount ?? 0,
    words: rows.map(({ wordId, spelling, display, phonetic, translation, core, status, formula }) => ({
      wordId, spelling, display, status, formula,
      phonetic: formatPhonetic(phonetic) ?? "",
      def: wordCore({ translation }, { core }).def ?? "暂无释义",
    })),
  };
}
