import type { Classification, EmailSummary, Tier } from "./types.js";

export function normalizeSender(sender: string): string {
  return sender.trim().toLowerCase();
}

export function senderKey(email: EmailSummary): string {
  return normalizeSender(email.from.map((from) => from.email).join(", "));
}

function localClassification(email: EmailSummary, tier: Tier, reason: string): Classification {
  return {
    emailId: email.id,
    subject: email.subject,
    from: email.from.map((from) => from.email).join(", "),
    receivedAt: email.receivedAt,
    tier,
    reason,
    hasListUnsubscribe: email.hasListUnsubscribe,
  };
}

/** Reason stored on scam and phishing classifications; applyActions moves these to Junk. */
export const JUNK_REASON = "Scam or phishing";

export function isJunk(classification: Pick<Classification, "tier" | "reason">): boolean {
  return classification.tier === "auto-delete" && classification.reason === JUNK_REASON;
}

const GITHUB_SENDER = "notifications@github.com";
const GITHUB_LOGIN = "ericdfields";
/** X-GitHub-Reason values that mean the owner is asked for something on a thread. */
const GITHUB_DIRECT_REASONS = new Set(["assign", "author", "mention", "team_mention", "review_requested"]);

function fromAddress(email: EmailSummary, address: string): boolean {
  return email.from.some((from) => normalizeSender(from.email) === address);
}

function fromDomain(email: EmailSummary, domain: string): boolean {
  return email.from.some((from) => {
    const host = normalizeSender(from.email).split("@")[1] ?? "";
    return host === domain || host.endsWith(`.${domain}`);
  });
}

/**
 * A TrakrOps GitHub notification that asks the owner for something: an assignment, a
 * mention, a review request, or activity on a PR or issue he opened.
 */
export function isTrakrOpsDirect(email: EmailSummary): boolean {
  if (!fromAddress(email, GITHUB_SENDER) || !/trakrops/i.test(email.subject)) return false;
  // GitHub joins several reasons in one header, e.g. "mention; comment".
  const reasons = (email.githubReason ?? "").toLowerCase().split(/[;,\s]+/);
  if (reasons.some((reason) => GITHUB_DIRECT_REASONS.has(reason))) return true;
  return new RegExp(`@${GITHUB_LOGIN}\\b`, "i").test(email.preview);
}

interface OwnerRule {
  reason: string;
  tier: Tier;
  matches: (email: EmailSummary) => boolean;
}

/**
 * Rules the owner stated directly. They are newer than learned sender rules, so they run
 * first. Each one is narrow: a sender plus, where the sender also sends real mail, a subject.
 */
export const OWNER_RULES: OwnerRule[] = [
  {
    reason: "Argus connection-expiry reminder",
    tier: "auto-archive",
    matches: (email) => fromAddress(email, "noreply@argus.build"),
  },
  {
    reason: "Brookfield Blooms order notification",
    tier: "auto-archive",
    matches: (email) => /brookfield blooms:? a new order has arrived/i.test(email.subject),
  },
  {
    reason: "DistroKid billing notice",
    tier: "auto-archive",
    matches: (email) =>
      fromDomain(email, "distrokid.com") &&
      /billing|credit card|\bcharge|payment (failed|declined)|renew|subscription|invoice|receipt/i.test(email.subject),
  },
];

export function routeDeterministically(
  emails: EmailSummary[],
  senderRules: Map<string, Tier>
): { deterministic: Classification[]; modelEmails: EmailSummary[] } {
  const deterministic: Classification[] = [];
  const modelEmails: EmailSummary[] = [];

  for (const email of emails) {
    // Guards run first and only raise a tier. A missed invite costs more than a stray one.
    if (email.hasCalendarInvite) {
      deterministic.push(localClassification(email, "attention", "Calendar invite"));
      continue;
    }
    if (isTrakrOpsDirect(email)) {
      deterministic.push(localClassification(email, "attention", "TrakrOps GitHub notification for you"));
      continue;
    }

    const ownerRule = OWNER_RULES.find((rule) => rule.matches(email));
    if (ownerRule) {
      deterministic.push(localClassification(email, ownerRule.tier, ownerRule.reason));
      continue;
    }

    const ruleTier = senderRules.get(senderKey(email));
    if (ruleTier) {
      deterministic.push(localClassification(email, ruleTier, "Exact sender rule"));
    } else if (email.hasListUnsubscribe) {
      deterministic.push(localClassification(email, "auto-archive", "List-Unsubscribe header"));
    } else {
      modelEmails.push(email);
    }
  }

  return { deterministic, modelEmails };
}
