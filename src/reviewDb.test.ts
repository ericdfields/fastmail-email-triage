import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.hoisted(() => vi.fn());

vi.mock("pg", () => ({
  default: {
    Pool: vi.fn(function (this: Record<string, unknown>) {
      this.query = mockQuery;
      this.end = vi.fn();
    }),
  },
}));

import { initDb } from "./db.js";
import { ensureReviewTables, getReviewedEmailIds, recordFlagSignals, saveReviewItem } from "./reviewDb.js";
import type { EmailSummary } from "./types.js";

const email: EmailSummary = {
  id: "e1",
  threadId: "t1",
  subject: "Fee change",
  from: [{ name: "Bank", email: "Notices@Bank.example" }],
  receivedAt: "2026-12-14T08:00:00Z",
  preview: "",
  hasListUnsubscribe: false,
  listUnsubscribeUrls: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DATABASE_URL = "postgresql://test:test@localhost/test";
  initDb();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
});

describe("ensureReviewTables", () => {
  it("creates both tables idempotently", async () => {
    await ensureReviewTables();
    const sql = mockQuery.mock.calls.map((call) => call[0] as string).join("\n");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS review_signals");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS review_items");
    expect(sql).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
  });
});

describe("recordFlagSignals", () => {
  it("skips the query for no emails", async () => {
    await recordFlagSignals([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("upserts with lowercased senders", async () => {
    await recordFlagSignals([email]);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("ON CONFLICT (email_id) DO UPDATE SET last_seen_at = now()");
    expect(params).toEqual([["e1"], ["notices@bank.example"], ["Fee change"], ["2026-12-14T08:00:00Z"]]);
  });
});

describe("getReviewedEmailIds", () => {
  it("maps reviewed IDs to their flagged state", async () => {
    mockQuery.mockResolvedValue({ rows: [{ email_id: "e1", flagged: false }] });
    const result = await getReviewedEmailIds(["e1", "e2"]);
    expect(result).toEqual(new Map([["e1", false]]));
    expect(mockQuery.mock.calls[0]![1]).toEqual([["e1", "e2"]]);
  });

  it("skips the query for no IDs", async () => {
    expect((await getReviewedEmailIds([])).size).toBe(0);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe("saveReviewItem", () => {
  it("upserts the result without touching done_at", async () => {
    await saveReviewItem(
      email,
      true,
      { emailId: "e1", kind: "act", summary: "Fee rises.", act: "Update card", due: "2027-01-05", warnings: [] },
      "openai/gpt-5.6-luna"
    );
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("ON CONFLICT (email_id) DO UPDATE");
    expect(sql).not.toContain("done_at =");
    expect(params).toEqual([
      "e1", "notices@bank.example", "Fee change", "2026-12-14T08:00:00Z", true,
      "act", "Fee rises.", "Update card", "2027-01-05", "[]", "openai/gpt-5.6-luna",
    ]);
  });
});
