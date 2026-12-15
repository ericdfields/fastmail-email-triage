import { beforeEach, describe, expect, it, vi } from "vitest";

const jmap = vi.hoisted(() => ({
  getMailboxIds: vi.fn(),
  queryArchivedSince: vi.fn(),
  queryFlaggedArchived: vi.fn(),
  fetchEmailContent: vi.fn(),
  getSession: vi.fn(),
}));
const db = vi.hoisted(() => ({
  getTodayModelSpend: vi.fn(),
  recordModelCall: vi.fn(),
  closeDb: vi.fn(),
  initDb: vi.fn(),
  ensureOptimizationTables: vi.fn(),
}));
const reviewDb = vi.hoisted(() => ({
  ensureReviewTables: vi.fn(),
  getReviewedEmailIds: vi.fn(),
  recordFlagSignals: vi.fn(),
  saveReviewItem: vi.fn(),
}));
const callJson = vi.hoisted(() => vi.fn());

vi.mock("./jmap.js", () => jmap);
vi.mock("./db.js", () => db);
vi.mock("./reviewDb.js", () => reviewDb);
vi.mock("./openrouter.js", () => ({ callJson }));

import { mergeCandidates, needsReview, reviewCallHooks, runReview } from "./reviewCli.js";
import type { EmailSummary } from "./types.js";

type Candidate = EmailSummary & { flagged: boolean };

function candidate(id: string, flagged = false, receivedAt = "2026-12-14T08:00:00Z"): Candidate {
  return {
    id,
    threadId: `t-${id}`,
    subject: `Subject ${id}`,
    from: [{ name: null, email: `${id}@example.com` }],
    receivedAt,
    preview: "",
    hasListUnsubscribe: false,
    listUnsubscribeUrls: null,
    flagged,
  };
}

const session = { apiUrl: "https://api.example/jmap", accountId: "acc" };

function modelReply(count: number, kind = "brief"): { content: string; citations: string[] } {
  const results = Array.from({ length: count }, (_, i) => ({
    i,
    kind,
    summary: kind === "none" ? null : `Summary ${i}`,
    act: kind === "act" ? "Do it" : null,
    due: null,
  }));
  return { content: JSON.stringify({ results }), citations: [] };
}

beforeEach(() => {
  vi.clearAllMocks();
  jmap.getMailboxIds.mockResolvedValue({ inbox: "in", archive: "arch", trash: "tr" });
  jmap.queryArchivedSince.mockResolvedValue([candidate("a"), candidate("b")]);
  jmap.queryFlaggedArchived.mockResolvedValue([candidate("b", true), candidate("old", true, "2026-11-01T00:00:00Z")]);
  jmap.fetchEmailContent.mockResolvedValue(new Map([["a", { text: "Body A", html: null }]]));
  reviewDb.getReviewedEmailIds.mockResolvedValue(new Map());
  db.getTodayModelSpend.mockResolvedValue(0);
  callJson.mockImplementation(async (options: { batchSize: number }) => modelReply(options.batchSize));
});

describe("mergeCandidates", () => {
  it("dedupes by ID, keeps the flag, and sorts newest first", () => {
    const merged = mergeCandidates(
      [candidate("a", false, "2026-12-14T09:00:00Z"), candidate("b", false, "2026-12-14T07:00:00Z")],
      [candidate("b", true, "2026-12-14T07:00:00Z"), candidate("c", true, "2026-12-14T08:00:00Z")]
    );
    expect(merged.map((email) => [email.id, email.flagged])).toEqual([
      ["a", false],
      ["c", true],
      ["b", true],
    ]);
  });
});

describe("needsReview", () => {
  it("re-reviews only mail flagged after an unflagged review", () => {
    const reviewed = new Map([["x", false], ["y", true]]);
    expect(needsReview(candidate("new"), reviewed)).toBe(true);
    expect(needsReview(candidate("x"), reviewed)).toBe(false);
    expect(needsReview(candidate("x", true), reviewed)).toBe(true);
    expect(needsReview(candidate("y", true), reviewed)).toBe(false);
  });
});

describe("runReview", () => {
  it("reviews new mail, records flags, and saves results", async () => {
    reviewDb.getReviewedEmailIds.mockResolvedValue(new Map([["old", true]]));
    const summary = await runReview({ session, hours: 24, limit: 50, dryRun: false, today: "2026-12-15", log: () => {} });

    expect(jmap.queryArchivedSince).toHaveBeenCalledWith(session, "arch", expect.any(String), 50);
    expect(jmap.queryFlaggedArchived).toHaveBeenCalledWith(session, "arch", 50);
    expect(reviewDb.recordFlagSignals).toHaveBeenCalledWith([
      expect.objectContaining({ id: "b" }),
      expect.objectContaining({ id: "old" }),
    ]);
    expect(summary).toMatchObject({ archived: 2, flagged: 2, pending: 2, failed: 0 });
    expect(summary.kinds.brief).toBe(2);
    expect(reviewDb.saveReviewItem).toHaveBeenCalledTimes(2);
    const saved = reviewDb.saveReviewItem.mock.calls.map((call) => [call[0].id, call[1]]);
    expect(saved).toEqual([["a", false], ["b", true]]);
    const user = callJson.mock.calls[0]![0].user as string;
    expect(user).toContain("Body A");
    expect(user).toContain('flagged="true"');
  });

  it("saves a flagged past-due act as a brief", async () => {
    jmap.queryArchivedSince.mockResolvedValue([]);
    jmap.queryFlaggedArchived.mockResolvedValue([candidate("old", true)]);
    callJson.mockResolvedValue({
      content: JSON.stringify({ results: [{ i: 0, kind: "act", summary: "S", act: "Do it", due: "2026-07-01" }] }),
      citations: [],
    });
    const summary = await runReview({ session, hours: 24, limit: 50, dryRun: false, today: "2026-12-15", log: () => {} });
    expect(summary.kinds).toEqual({ act: 0, brief: 1, none: 0 });
    expect(reviewDb.saveReviewItem.mock.calls[0]![2]).toMatchObject({ kind: "brief", act: null, due: null });
  });

  it("saves nothing on a dry run", async () => {
    const summary = await runReview({ session, hours: 24, limit: 50, dryRun: true, log: () => {} });
    expect(summary.pending).toBe(3);
    expect(reviewDb.recordFlagSignals).not.toHaveBeenCalled();
    expect(reviewDb.saveReviewItem).not.toHaveBeenCalled();
  });

  it("falls back to the backup model, then counts a failed batch without saving", async () => {
    callJson.mockRejectedValue(new Error("boom"));
    const summary = await runReview({ session, hours: 24, limit: 50, dryRun: false, log: () => {} });
    expect(callJson).toHaveBeenCalledTimes(2);
    expect(summary.failed).toBe(3);
    expect(reviewDb.saveReviewItem).not.toHaveBeenCalled();
  });

  it("stops when the review budget is spent", async () => {
    const budget = new Error("Daily review budget reached");
    budget.name = "DailyBudgetExceededError";
    callJson.mockRejectedValue(budget);
    const summary = await runReview({ session, hours: 24, limit: 50, dryRun: false, log: () => {} });
    expect(callJson).toHaveBeenCalledTimes(1);
    expect(summary.stoppedForBudget).toBe(true);
    expect(summary.failed).toBe(0);
  });
});

describe("reviewCallHooks", () => {
  it("checks and records spend under the review purpose", async () => {
    const hooks = reviewCallHooks(() => {});
    db.getTodayModelSpend.mockResolvedValue(5);
    await expect(hooks.beforeAttempt!("m")).rejects.toThrow(/Daily review budget/);
    expect(db.getTodayModelSpend).toHaveBeenCalledWith("review");

    const attempt = {
      model: "m",
      attempt: 1,
      success: true,
      batchSize: 2,
      latencyMs: 10,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 },
    };
    await hooks.onAttempt!(attempt as never);
    expect(db.recordModelCall).toHaveBeenCalledWith(null, attempt, "review");
  });
});
