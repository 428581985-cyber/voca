import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPendingRates, readPendingRates, stashPendingRate } from "../src/lib/client/pending-rates";

describe("练习反馈离线补交", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const pass = { wordId: "w", clientTs: "same-question", result: "know", practice: true };
  const fail = { ...pass, result: "fuzzy" };
  it("补交认识后保留并提交同题的记错纠正", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    stashPendingRate("u", pass);
    stashPendingRate("u", fail);
    await flushPendingRates("u");
    expect(fetch.mock.calls.map((args) => JSON.parse((args as unknown as [string, RequestInit])[1].body as string).result)).toEqual(["know", "fuzzy"]);
    expect(readPendingRates("u")).toEqual([]);
  });
  it("5xx 后不跳过失败反馈；补交期间新入队的数据不会丢失", async () => {
    const fetch = vi.fn(async () => {
      stashPendingRate("u", fail);
      return new Response("{}", { status: 503 });
    });
    vi.stubGlobal("fetch", fetch);
    stashPendingRate("u", pass);
    await flushPendingRates("u");
    expect(fetch).toHaveBeenCalledOnce();
    expect(readPendingRates("u")).toEqual([pass, fail]);
  });
});
