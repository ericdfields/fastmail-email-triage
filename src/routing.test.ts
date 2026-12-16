import { describe, expect, it } from "vitest";
import { isJunk, isTrakrOpsDirect, normalizeSender, routeDeterministically, senderKey } from "./routing.js";
import type { EmailSummary } from "./types.js";

function makeEmail(overrides: Partial<EmailSummary> = {}): EmailSummary {
  return {
    id: "email-1",
    threadId: "thread-1",
    subject: "Test",
    from: [{ name: "Sender", email: "Sender@Example.com" }],
    receivedAt: "2026-01-01T00:00:00Z",
    preview: "Preview",
    hasListUnsubscribe: false,
    listUnsubscribeUrls: null,
    ...overrides,
  };
}

describe("deterministic routing", () => {
  it("normalizes exact sender keys", () => {
    expect(normalizeSender(" Sender@Example.COM ")).toBe("sender@example.com");
    expect(senderKey(makeEmail())).toBe("sender@example.com");
  });

  it("applies an exact sender rule before List-Unsubscribe", () => {
    const email = makeEmail({ hasListUnsubscribe: true });
    const routed = routeDeterministically(email ? [email] : [], new Map([
      ["sender@example.com", "auto-delete"],
    ]));

    expect(routed.modelEmails).toEqual([]);
    expect(routed.deterministic[0]).toMatchObject({
      tier: "auto-delete",
      reason: "Exact sender rule",
    });
  });

  it("auto-archives List-Unsubscribe mail without a model call", () => {
    const routed = routeDeterministically(
      [makeEmail({ hasListUnsubscribe: true })],
      new Map()
    );

    expect(routed.modelEmails).toEqual([]);
    expect(routed.deterministic[0]).toMatchObject({
      tier: "auto-archive",
      reason: "List-Unsubscribe header",
    });
  });

  it("routes a calendar invite to attention before rules and List-Unsubscribe", () => {
    const routed = routeDeterministically(
      [makeEmail({ hasCalendarInvite: true, hasListUnsubscribe: true })],
      new Map([["sender@example.com", "auto-delete"]])
    );

    expect(routed.modelEmails).toEqual([]);
    expect(routed.deterministic[0]).toMatchObject({
      tier: "attention",
      reason: "Calendar invite",
    });
  });

  it("sends unmatched mail to the model", () => {
    const email = makeEmail();
    const routed = routeDeterministically([email], new Map());

    expect(routed.deterministic).toEqual([]);
    expect(routed.modelEmails).toEqual([email]);
  });
});

describe("TrakrOps GitHub guard", () => {
  const github = (overrides: Partial<EmailSummary> = {}) =>
    makeEmail({
      from: [{ name: "Someone", email: "notifications@github.com" }],
      subject: "Re: [TrakrOps/TrakrOpsWeb] Fix the staging text (PR #32)",
      hasListUnsubscribe: true,
      ...overrides,
    });

  it.each(["assign", "author", "mention", "team_mention", "review_requested"])("keeps reason %s", (reason) => {
    expect(isTrakrOpsDirect(github({ githubReason: reason }))).toBe(true);
  });

  it("reads a combined reason header", () => {
    expect(isTrakrOpsDirect(github({ githubReason: "mention; comment" }))).toBe(true);
    expect(isTrakrOpsDirect(github({ githubReason: "comment; subscribed" }))).toBe(false);
  });

  it("keeps a mention found in the preview when the header is missing", () => {
    expect(isTrakrOpsDirect(github({ githubReason: null, preview: "@ericdfields can you look?" }))).toBe(true);
  });

  it("ignores subscriptions, CI, other repos, and other senders", () => {
    expect(isTrakrOpsDirect(github({ githubReason: "subscribed" }))).toBe(false);
    expect(isTrakrOpsDirect(github({ githubReason: "ci_activity" }))).toBe(false);
    expect(isTrakrOpsDirect(github({ githubReason: "author", subject: "[other/repo] PR" }))).toBe(false);
    expect(
      isTrakrOpsDirect(github({ githubReason: "author", from: [{ name: null, email: "fake@github.example" }] }))
    ).toBe(false);
  });

  it("beats a learned auto-delete sender rule and the List-Unsubscribe route", () => {
    const routed = routeDeterministically(
      [github({ githubReason: "author" }), github({ id: "email-2", githubReason: "subscribed" })],
      new Map([["notifications@github.com", "auto-delete"]])
    );
    expect(routed.deterministic.map((c) => [c.emailId, c.tier, c.reason])).toEqual([
      ["email-1", "attention", "TrakrOps GitHub notification for you"],
      ["email-2", "auto-delete", "Exact sender rule"],
    ]);
  });
});

describe("owner rules", () => {
  const route = (email: EmailSummary, rules = new Map()) => routeDeterministically([email], rules).deterministic[0];

  it("archives Argus reminders", () => {
    expect(route(makeEmail({ from: [{ name: null, email: "noreply@argus.build" }] }))).toMatchObject({
      tier: "auto-archive",
      reason: "Argus connection-expiry reminder",
    });
  });

  it("archives Brookfield Blooms order notifications, even forwarded, but not other mail from the shop", () => {
    const from = [{ name: "Alana", email: "alana@brookfield-blooms.com" }];
    expect(route(makeEmail({ from, subject: "Fwd: Brookfield Blooms: A New Order has Arrived (Fri)" }))).toMatchObject({
      tier: "auto-archive",
    });
    expect(route(makeEmail({ from, subject: "Fwd: grants for farm expansion" }))).toBeUndefined();
  });

  it("archives DistroKid billing notices over a learned delete rule, and leaves account changes alone", () => {
    const from = [{ name: null, email: "mailbot@distrokid.com" }];
    const rules = new Map([["mailbot@distrokid.com", "auto-delete"]]);
    expect(route(makeEmail({ from, subject: "ACTION REQUIRED: Update your billing info ASAP" }), rules)).toMatchObject({
      tier: "auto-archive",
      reason: "DistroKid billing notice",
    });
    expect(route(makeEmail({ from, subject: "Contact or payment details have been changed" }))).toBeUndefined();
  });

  it("calendar invites still win over owner rules", () => {
    expect(
      route(makeEmail({ from: [{ name: null, email: "noreply@argus.build" }], hasCalendarInvite: true }))
    ).toMatchObject({ tier: "attention" });
  });
});

describe("isJunk", () => {
  it("is true only for auto-delete with the scam reason", () => {
    expect(isJunk({ tier: "auto-delete", reason: "Scam or phishing" })).toBe(true);
    expect(isJunk({ tier: "auto-delete", reason: "Promotional or unsafe automated mail" })).toBe(false);
    expect(isJunk({ tier: "confirm", reason: "Scam or phishing" })).toBe(false);
  });
});
