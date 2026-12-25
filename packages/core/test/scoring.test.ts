import { describe, expect, it } from "vitest";
import { defaultConfig, finalScore, llmCostUsd, loadAppConfig, type ScoreFacts, scoreByRules } from "../src/index.ts";

const cfg = defaultConfig.scoring;
const facts = (over: Partial<ScoreFacts> = {}): ScoreFacts => ({
  niche: "clínica odontológica",
  findings: [],
  platform: null,
  hasSite: true,
  hasInstagram: false,
  hasOnlineBooking: false,
  hasChatWidget: false,
  rating: null,
  reviewCount: null,
  locations: 1,
  domain: null,
  email: null,
  ...over,
});
const finding = (code: string, offer: "website" | "automation" = "website") => ({
  code,
  severity: "high" as const,
  offer,
  text: code,
});

describe("scoreByRules", () => {
  it("adds up the points it lists, within 0 and 100", () => {
    const s = scoreByRules(
      facts({
        findings: [finding("slow_mobile"), finding("no_viewport")],
        rating: 4.8,
        reviewCount: 200,
        domain: "sorriso.test",
        email: "contato@sorriso.test",
      }),
      cfg,
    );
    const sum = (k: string) => s.breakdown.filter((b) => b.score === k).reduce((n, b) => n + b.points, 0);
    expect(s.fit).toBe(sum("fit"));
    expect(s.pay).toBe(sum("pay"));
    expect(s.fit).toBe(5 + 20 + 25 + 10);
    expect(s.pay).toBe(15 + 30 + 10 + 8 + 5 + 20);
    expect(s.bestOffer).toBe("website");
  });

  it("clamps the total and ranks a business without a site above one with a good site", () => {
    const none = scoreByRules(facts({ hasSite: false, hasInstagram: true, findings: [finding("no_website")] }), cfg);
    const good = scoreByRules(facts({ hasOnlineBooking: true, hasChatWidget: true }), cfg);
    expect(none.fit).toBeGreaterThan(good.fit + 50);
    expect(good.fit).toBeGreaterThanOrEqual(0);
    const huge = scoreByRules(facts({ findings: Array.from({ length: 10 }, (_, i) => finding(`x${i}`)) }), cfg);
    expect(huge.fit).toBe(100);
  });

  it("only the highest band counts, and a rating without reviews is ignored", () => {
    const codes = (f: Partial<ScoreFacts>) => scoreByRules(facts(f), cfg).breakdown.map((b) => `${b.code}:${b.points}`);
    expect(codes({ reviewCount: 500 }).filter((c) => c.startsWith("review_count"))).toEqual(["review_count:35"]);
    expect(codes({ rating: 5, reviewCount: 0 }).some((c) => c.startsWith("rating"))).toBe(false);
  });

  it("suggests automation when the pain is about answering and booking", () => {
    const s = scoreByRules(
      facts({ findings: [finding("reviews_slow_reply", "automation"), finding("title_missing")] }),
      cfg,
    );
    expect(s.bestOffer).toBe("automation");
  });

  it("rules are data: points and tiers change through APP_CONFIG", () => {
    const custom = loadAppConfig(JSON.stringify({ scoring: { fit: { base: 50 }, tiers: { a: 90, b: 80 } } }));
    expect(scoreByRules(facts({ niche: null }), custom.scoring).fit).toBe(50);
    expect(() => loadAppConfig(JSON.stringify({ scoring: { tiers: { a: 30, b: 60 } } }))).toThrow();
  });
});

describe("finalScore", () => {
  const rules = { fit: 60, pay: 50, breakdown: [], bestOffer: "website" as const };
  const adj = (fit: number, pay: number) => ({
    fit_adjust: fit,
    pay_adjust: pay,
    tier: "A" as const,
    best_offer: "automation" as const,
    one_line_reason: "x",
  });

  it("limits the model to ±15 whatever it returns", () => {
    expect(finalScore(rules, adj(90, -90), cfg)).toMatchObject({ fit: 75, pay: 35, fitAdjust: 15, payAdjust: -15 });
  });
  it("weights fit 60/40 and takes the tier from the thresholds, not from the model", () => {
    const f = finalScore(rules, adj(0, 0), cfg);
    expect(f).toMatchObject({ priority: 56, tier: "B", bestOffer: "automation" });
  });
  it("works without the model", () => {
    expect(finalScore(rules, null, cfg)).toMatchObject({ fit: 60, pay: 50, fitAdjust: 0, bestOffer: "website" });
  });
  it.each([
    [60, "A"],
    [59, "B"],
    [35, "B"],
    [34, "C"],
  ])("priority %i is tier %s", (n, tier) => {
    expect(finalScore({ ...rules, fit: n, pay: n }, null, cfg).tier).toBe(tier);
  });
});

describe("llmCostUsd", () => {
  it("prices input, output and both cache kinds", () => {
    const usage = { input: 1_000_000, output: 100_000, cacheWrite: 0, cacheRead: 1_000_000 };
    expect(llmCostUsd("claude-sonnet-5-5", usage, defaultConfig)).toBeCloseTo(2 + 1 + 0.1);
  });
  it("has no price for an unknown model", () => {
    expect(llmCostUsd("other", { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }, defaultConfig)).toBeNull();
  });
});
