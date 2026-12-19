"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AppShell from "@/components/AppShell";
import { api, localToday } from "@/lib/client/api";
import { useWordOverlay } from "@/components/WordOverlay";
import type { DailyPoint, DayDetailPayload, StudyStatsPayload } from "@/lib/stats";
import { useMe } from "@/lib/client/useMe";
import { getSwr, setSwr } from "@/lib/client/swr-store";
import "./stats.css";

const WEEKDAYS = ["一", "", "三", "", "五", "", "日"];
const HEAT_LEVELS = [0, 1, 2, 3, 4] as const;

function parseYmd(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function fmtYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtMd(ymd: string): string {
  const [, m, d] = ymd.split("-");
  return `${Number(m)}/${Number(d)}`;
}

function fmtZhDate(ymd: string): string {
  const [, m, d] = ymd.split("-");
  return `${Number(m)}月${Number(d)}日`;
}

function fmtDuration(mins: number): string {
  if (mins <= 0) return "0 分钟";
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h} 小时`;
}

function heatLevel(total: number, maxVal: number): 0 | 1 | 2 | 3 | 4 {
  if (total <= 0) return 0;
  const base = Math.max(maxVal, 40);
  const ratio = total / base;
  if (ratio <= 0.22) return 1;
  if (ratio <= 0.48) return 2;
  if (ratio <= 0.76) return 3;
  return 4;
}

export default function StatsClient({ initial }: { initial?: StudyStatsPayload }) {
  const { me } = useMe();
  const [data, setData] = useState<StudyStatsPayload | null>(() => getSwr<StudyStatsPayload>("stats:180", me?.id) ?? initial ?? null);
  useEffect(() => {
    let active = true;
    void api<StudyStatsPayload>(`/api/stats?days=180&date=${localToday()}`).then((next) => {
      if (!active) return;
      setSwr("stats:180", next, me?.id);
      setData(next);
    }).catch(() => {});
    return () => { active = false; };
  }, [me?.id]);
  if (!data) return <AppShell nav="stats" hideHeader><main className="page medium stats-page" aria-busy="true">{[0, 1, 2].map((i) => <div key={i} className="stats-card skel-block" style={{ height: 160, marginTop: 20 }} />)}</main></AppShell>;
  return <StatsContent initial={data} />;
}

function StatsContent({ initial }: { initial: StudyStatsPayload }) {
  const { me } = useMe();
  const overlay = useWordOverlay();
  const [data, setData] = useState<StudyStatsPayload>(initial);
  const [rangeDays, setRangeDays] = useState<180 | 365>(180);
  const [loadingRange, setLoadingRange] = useState(false);
  const [trendDays, setTrendDays] = useState<14 | 30>(14);

  const [hoveredDay, setHoveredDay] = useState<DailyPoint | null>(null);
  const [hoveredTrend, setHoveredTrend] = useState<DailyPoint | null>(null);
  const [hoveredForecast, setHoveredForecast] = useState<{ date: string; count: number } | null>(null);

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [dayDetail, setDayDetail] = useState<DayDetailPayload | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  const dayCache = useRef<Map<string, DayDetailPayload>>(new Map());
  const heatScrollRef = useRef<HTMLDivElement | null>(null);

  // 客户端切回时若本地日期与 SSR 日期不同，静默校正一次
  useEffect(() => { setData(initial); }, [initial]);

  // 热力图默认滚到最右侧（最近一周）
  useEffect(() => {
    const el = heatScrollRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [rangeDays, data.heatmap.length]);

  const switchRange = useCallback(async (next: 180 | 365) => {
    if (next === rangeDays) return;
    setRangeDays(next);
    setLoadingRange(true);
    try {
      const r = await api<StudyStatsPayload>(`/api/stats?days=${next}&date=${localToday()}`);
      setSwr(`stats:${next}`, r, me?.id);
      setData(r);
    } catch { /* ignore */ } finally {
      setLoadingRange(false);
    }
  }, [rangeDays, me?.id]);

  const openDayDetail = useCallback(async (date: string) => {
    if (selectedDate === date) {
      setSelectedDate(null);
      return;
    }
    setSelectedDate(date);
    const cached = dayCache.current.get(date);
    if (cached) {
      setDayDetail(cached);
      return;
    }
    setDayDetail(null);
    setDayLoading(true);
    try {
      const r = await api<DayDetailPayload>(`/api/stats/day?date=${encodeURIComponent(date)}`);
      dayCache.current.set(date, r);
      setDayDetail(r);
    } catch {
      setDayDetail({ date, minutes: 0, newWords: [], reviewWords: [] });
    } finally {
      setDayLoading(false);
    }
  }, [selectedDate]);

  const dayMap = useMemo(() => {
    const m = new Map<string, DailyPoint>();
    for (const p of data.heatmap) m.set(p.date, p);
    return m;
  }, [data.heatmap]);

  // 构建按周排列的 GitHub/Anki 风格热力图网格（周一到周日）
  const heatGrid = useMemo(() => {
    const end = parseYmd(data.today);
    const start = new Date(end);
    start.setDate(start.getDate() - (rangeDays - 1));
    // 对齐到周一（getDay(): 0=日..6=六 → 周一偏移 (d+6)%7）
    const startOffset = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - startOffset);

    const weeks: Array<{ cells: Array<DailyPoint | null>; monthLabel?: string }> = [];
    let cursor = new Date(start);
    let maxVal = 0;
    let lastMonth = -1;

    while (cursor <= end) {
      const cells: Array<DailyPoint | null> = [];
      let monthLabel: string | undefined;
      for (let dow = 0; dow < 7; dow++) {
        if (cursor > end) {
          cells.push(null);
        } else {
          const ymd = fmtYmd(cursor);
          const pt = dayMap.get(ymd) ?? { date: ymd, newCount: 0, reviewCount: 0, total: 0, minutes: 0 };
          if (pt.total > maxVal) maxVal = pt.total;
          if (dow === 0 || (weeks.length === 0 && dow === startOffset)) {
            const m = cursor.getMonth();
            if (m !== lastMonth) {
              monthLabel = `${m + 1}月`;
              lastMonth = m;
            }
          }
          cells.push(pt);
        }
        cursor = new Date(cursor);
        cursor.setDate(cursor.getDate() + 1);
      }
      weeks.push({ cells, monthLabel });
    }
    return { weeks, maxVal };
  }, [data.today, rangeDays, dayMap]);

  // 最近 14 / 30 天每日新学 vs 复习柱状图数据
  const trendSeries = useMemo(() => {
    const end = parseYmd(data.today);
    const list: DailyPoint[] = [];
    let maxTotal = 0;
    for (let i = trendDays - 1; i >= 0; i--) {
      const d = new Date(end);
      d.setDate(d.getDate() - i);
      const ymd = fmtYmd(d);
      const pt = dayMap.get(ymd) ?? { date: ymd, newCount: 0, reviewCount: 0, total: 0, minutes: 0 };
      if (pt.total > maxTotal) maxTotal = pt.total;
      list.push(pt);
    }
    return { list, maxTotal: Math.max(maxTotal, 10) };
  }, [data.today, trendDays, dayMap]);

  const forecastMax = useMemo(
    () => Math.max(10, ...data.forecast.map((f) => f.count)),
    [data.forecast]
  );

  const buckets = data.memoryBuckets;
  const bucketSum = Math.max(1, buckets.short + buckets.mid + buckets.long + buckets.mastered);
  const { summary } = data;
  const activeHeatInfo = hoveredDay ?? (selectedDate ? (dayMap.get(selectedDate) ?? { date: selectedDate, newCount: 0, reviewCount: 0, total: 0, minutes: 0 }) : null);

  return (
    <AppShell nav="stats" hideHeader>
      <main className="page medium stats-page">
        <header className="stats-head">
          <div>
            <h1 className="page-title">学习历程</h1>
            <p className="stats-sub">
              今日新学 {summary.todayNew} · 复习 {summary.todayReview} · 约 {fmtDuration(summary.todayMinutes)}
            </p>
          </div>
          <div className="stats-total-time" title="基于真实学习日志间隔估算（自动剔除 >2 分钟发呆）">
            <span className="lbl">累计投入</span>
            <b>{fmtDuration(summary.totalMinutes)}</b>
          </div>
        </header>

        {/* 1. 顶部核心资产卡片 */}
        <section className="stats-kpis" aria-label="核心学习指标">
          <div className="kpi-card">
            <span className="kpi-lbl">连续打卡</span>
            <div className="kpi-val accent">{summary.streak}<small>天</small></div>
            <span className="kpi-foot">最长 {summary.bestStreak} 天 · 累计 {summary.activeDays} 天</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-lbl">已掌握</span>
            <div className="kpi-val">{summary.totalMastered}<small>词</small></div>
            <span className="kpi-foot">累计学过 {summary.totalLearned} 词</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-lbl">30天保持率</span>
            <div className="kpi-val">
              {summary.retention30d !== null ? <>{summary.retention30d}<small>%</small></> : <span className="muted">—</span>}
            </div>
            <span className="kpi-foot">FSRS 目标 90%</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-lbl">今日总量</span>
            <div className="kpi-val">{summary.todayNew + summary.todayReview}<small>词</small></div>
            <span className="kpi-foot">新学 {summary.todayNew} / 复习 {summary.todayReview}</span>
          </div>
        </section>

        {/* 2. Anki/GitHub 风格学习热力图 */}
        <section className="stats-card">
          <div className="card-head">
            <div>
              <h2>学习热力图</h2>
              <span className="card-hint">
                {activeHeatInfo
                  ? `${fmtZhDate(activeHeatInfo.date)} · 共 ${activeHeatInfo.total} 词（新学 ${activeHeatInfo.newCount} / 复习 ${activeHeatInfo.reviewCount}）· 约 ${fmtDuration(activeHeatInfo.minutes)}`
                  : "悬停查看每日明细，点击格子展开当日学过的词"}
              </span>
            </div>
            <div className="seg-sm">
              <button type="button" className={rangeDays === 180 ? "on" : ""} disabled={loadingRange} onClick={() => switchRange(180)}>半年</button>
              <button type="button" className={rangeDays === 365 ? "on" : ""} disabled={loadingRange} onClick={() => switchRange(365)}>全年</button>
            </div>
          </div>

          <div className="heat-wrap">
            <div className="heat-days" aria-hidden>
              {WEEKDAYS.map((w, i) => <span key={i}>{w}</span>)}
            </div>
            <div className="heat-scroll" ref={heatScrollRef}>
              <div className="heat-cols">
                {heatGrid.weeks.map((wk, wi) => (
                  <div className="heat-col" key={wi}>
                    <span className="heat-month">{wk.monthLabel ?? ""}</span>
                    {wk.cells.map((cell, di) => {
                      if (!cell) return <span className="heat-cell empty" key={di} />;
                      const lv = heatLevel(cell.total, heatGrid.maxVal);
                      const isSel = selectedDate === cell.date;
                      const isToday = cell.date === data.today;
                      return (
                        <button
                          key={cell.date}
                          type="button"
                          className={`heat-cell lv-${lv}${isSel ? " selected" : ""}${isToday ? " today" : ""}`}
                          aria-label={`${cell.date} 新学 ${cell.newCount} 复习 ${cell.reviewCount}`}
                          onMouseEnter={() => setHoveredDay(cell)}
                          onMouseLeave={() => setHoveredDay(null)}
                          onClick={() => openDayDetail(cell.date)}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="heat-legend">
            <span>少</span>
            {HEAT_LEVELS.map((lv) => <i key={lv} className={`heat-cell lv-${lv}`} />)}
            <span>多</span>
          </div>

          {/* 点击热力图格子展开当日足迹 */}
          {selectedDate && (
            <div className="day-drawer">
              <div className="day-drawer-head">
                <b>{fmtZhDate(selectedDate)}足迹</b>
                {dayDetail && (
                  <span className="small muted">
                    新学 {dayDetail.newWords.length} · 复习 {dayDetail.reviewWords.length} · 约 {fmtDuration(dayDetail.minutes)}
                  </span>
                )}
                <button type="button" className="day-close" onClick={() => setSelectedDate(null)}>收起</button>
              </div>
              {dayLoading ? (
                <p className="small muted">加载当日单词…</p>
              ) : dayDetail && (dayDetail.newWords.length > 0 || dayDetail.reviewWords.length > 0) ? (
                <div className="day-groups">
                  {dayDetail.newWords.length > 0 && (
                    <div className="day-group">
                      <span className="day-tag new">新学 {dayDetail.newWords.length}</span>
                      <div className="day-chips">
                        {dayDetail.newWords.map((w) => (
                          <button
                            key={w.wordId}
                            type="button"
                            className="day-word-chip"
                            onMouseEnter={() => overlay?.prefetchWordDetail(w.spelling)}
                            onClick={() => overlay?.openWord(w.spelling)}
                          >
                            <b>{w.display ?? w.spelling}</b>
                            {w.def && <span>{w.def}</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {dayDetail.reviewWords.length > 0 && (
                    <div className="day-group">
                      <span className="day-tag review">复习 {dayDetail.reviewWords.length}</span>
                      <div className="day-chips">
                        {dayDetail.reviewWords.map((w) => (
                          <button
                            key={w.wordId}
                            type="button"
                            className="day-word-chip"
                            onMouseEnter={() => overlay?.prefetchWordDetail(w.spelling)}
                            onClick={() => overlay?.openWord(w.spelling)}
                          >
                            <b>{w.display ?? w.spelling}</b>
                            {w.def && <span>{w.def}</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <p className="small muted">这一天没有学习记录</p>
              )}
            </div>
          )}
        </section>

        {/* 3. 每日新学 vs 复习堆叠柱状图 */}
        <section className="stats-card">
          <div className="card-head">
            <div>
              <h2>每日学习节奏</h2>
              <span className="card-hint">
                {hoveredTrend
                  ? `${fmtZhDate(hoveredTrend.date)} · 新学 ${hoveredTrend.newCount} / 复习 ${hoveredTrend.reviewCount}（共 ${hoveredTrend.total} 词 · 约 ${fmtDuration(hoveredTrend.minutes)}）`
                  : "青绿为新学，琥珀为复习"}
              </span>
            </div>
            <div className="seg-sm">
              <button type="button" className={trendDays === 14 ? "on" : ""} onClick={() => setTrendDays(14)}>14天</button>
              <button type="button" className={trendDays === 30 ? "on" : ""} onClick={() => setTrendDays(30)}>30天</button>
            </div>
          </div>

          <div className="bar-chart" role="img" aria-label="每日新学与复习堆叠柱状图">
            {trendSeries.list.map((pt, i) => {
              const newH = (pt.newCount / trendSeries.maxTotal) * 100;
              const revH = (pt.reviewCount / trendSeries.maxTotal) * 100;
              const showLabel = trendDays === 14 ? (i % 2 === 0 || i === trendSeries.list.length - 1) : (i % 5 === 0 || i === trendSeries.list.length - 1);
              return (
                <button
                  key={pt.date}
                  type="button"
                  className={"bar-col" + (hoveredTrend?.date === pt.date ? " active" : "")}
                  onMouseEnter={() => setHoveredTrend(pt)}
                  onMouseLeave={() => setHoveredTrend(null)}
                  onClick={() => openDayDetail(pt.date)}
                >
                  <div className="bar-track">
                    {pt.total > 0 && (
                      <div className="bar-stack" style={{ height: `${Math.max(4, newH + revH)}%` }}>
                        {pt.reviewCount > 0 && <i className="seg-rev" style={{ flexGrow: pt.reviewCount }} />}
                        {pt.newCount > 0 && <i className="seg-new" style={{ flexGrow: pt.newCount }} />}
                      </div>
                    )}
                  </div>
                  <span className="bar-lbl">{showLabel ? fmtMd(pt.date) : ""}</span>
                </button>
              );
            })}
          </div>

          <div className="chart-legend">
            <span><i className="dot new" />新学</span>
            <span><i className="dot rev" />复习</span>
          </div>
        </section>

        {/* 4. FSRS 记忆体检：未来 14 天预测 + 记忆稳固度分布 */}
        <section className="stats-split">
          <div className="stats-card">
            <div className="card-head">
              <div>
                <h2>未来 14 天复习预测</h2>
                <span className="card-hint">
                  {hoveredForecast
                    ? `${fmtZhDate(hoveredForecast.date)} · 预计到期 ${hoveredForecast.count} 词`
                    : data.overdueCount > 0
                      ? `当前另有 ${data.overdueCount} 个已到期词待复习`
                      : "未来两周复习负载平稳"}
                </span>
              </div>
            </div>
            <div className="bar-chart compact" role="img" aria-label="未来14天复习预测">
              {data.forecast.map((f, i) => {
                const h = (f.count / forecastMax) * 100;
                const showLabel = i === 0 || i === 6 || i === 13;
                return (
                  <div
                    key={f.date}
                    className={"bar-col" + (hoveredForecast?.date === f.date ? " active" : "")}
                    onMouseEnter={() => setHoveredForecast(f)}
                    onMouseLeave={() => setHoveredForecast(null)}
                  >
                    <div className="bar-track">
                      {f.count > 0 && (
                        <div className="bar-stack forecast" style={{ height: `${Math.max(5, h)}%` }}>
                          <i className="seg-fc" style={{ flexGrow: 1 }} />
                        </div>
                      )}
                    </div>
                    <span className="bar-lbl">{i === 0 ? "今天" : showLabel ? fmtMd(f.date) : ""}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="stats-card">
            <div className="card-head">
              <div>
                <h2>FSRS 记忆稳固度</h2>
                <span className="card-hint">按记忆稳定性 S 划分，直观追踪长期习得</span>
              </div>
            </div>

            <div className="mem-bar" aria-hidden>
              {buckets.short > 0 && <i className="b-short" style={{ width: `${(buckets.short / bucketSum) * 100}%` }} />}
              {buckets.mid > 0 && <i className="b-mid" style={{ width: `${(buckets.mid / bucketSum) * 100}%` }} />}
              {buckets.long > 0 && <i className="b-long" style={{ width: `${(buckets.long / bucketSum) * 100}%` }} />}
              {buckets.mastered > 0 && <i className="b-master" style={{ width: `${(buckets.mastered / bucketSum) * 100}%` }} />}
            </div>

            <div className="mem-list">
              <div className="mem-row">
                <span className="mem-name"><i className="dot b-short" />短期记忆<small>S &lt; 4天 · 例句阶段</small></span>
                <b>{buckets.short}</b>
              </div>
              <div className="mem-row">
                <span className="mem-name"><i className="dot b-mid" />中期巩固<small>4–15天 · 盲听阶段</small></span>
                <b>{buckets.mid}</b>
              </div>
              <div className="mem-row">
                <span className="mem-name"><i className="dot b-long" />长期记忆<small>S ≥ 15天 · 拼写阶段</small></span>
                <b>{buckets.long}</b>
              </div>
              <div className="mem-row">
                <span className="mem-name"><i className="dot b-master" />已掌握<small>熟词资产</small></span>
                <b>{buckets.mastered}</b>
              </div>
            </div>
          </div>
        </section>
      </main>
    </AppShell>
  );
}
