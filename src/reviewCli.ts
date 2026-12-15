import { pathToFileURL } from "node:url";
import { BACKUP_MODEL, PRIMARY_MODEL } from "./classifier.js";
import { closeDb, ensureOptimizationTables, getTodayModelSpend, initDb, recordModelCall } from "./db.js";
import {
  fetchEmailContent,
  getMailboxIds,
  getSession,
  queryArchivedSince,
  queryFlaggedArchived,
} from "./jmap.js";
import { callJson } from "./openrouter.js";
import type { CallHooks } from "./openrouter.js";
import {
  buildReviewUserPrompt,
  downgradePastDue,
  fastmailLink,
  parseReviewResponse,
  REVIEW_SCHEMA,
  REVIEW_SYSTEM_PROMPT,
  reviewBudgetUsd,
  reviewText,
} from "./review.js";
import type { ReviewInput, ReviewKind, ReviewResult } from "./review.js";
import { ensureReviewTables, getReviewedEmailIds, recordFlagSignals, saveReviewItem } from "./reviewDb.js";
import type { EmailSummary, JMAPSession } from "./types.js";

// Daily archive review. Reads Fastmail, writes only the database, never changes mail.

const USAGE = `Usage: npm run review -- [--hours N] [--limit N] [--dry-run]

  --hours N    Review mail archived in the last N hours (default 24)
  --limit N    At most N archived and N flagged emails per run (default 200)
  --dry-run    Call the model and print results; save no review rows or flag signals`;

const BATCH_SIZE = 10;

export interface ReviewOptions {
  session: JMAPSession;
  hours: number;
  limit: number;
  dryRun: boolean;
  today?: string;
  log?: (line: string) => void;
}

export interface ReviewSummary {
  archived: number;
  flagged: number;
  pending: number;
  kinds: Record<ReviewKind, number>;
  failed: number;
  stoppedForBudget: boolean;
}

type Candidate = EmailSummary & { flagged: boolean };

/** Accounting hooks: purpose = review, with its own daily budget. */
export function reviewCallHooks(log: (line: string) => void): CallHooks {
  return {
    beforeAttempt: async () => {
      const spent = await getTodayModelSpend("review");
      const budget = reviewBudgetUsd();
      if (spent >= budget) {
        const error = new Error(`Daily review budget reached ($${spent.toFixed(4)} of $${budget.toFixed(2)})`);
        error.name = "DailyBudgetExceededError";
        throw error;
      }
    },
    onAttempt: async (attempt) => {
      await recordModelCall(null, attempt, "review");
      log(
        `    ${attempt.model} ${attempt.success ? "ok" : "failed"}: ` +
          `${attempt.usage.inputTokens} in, ${attempt.usage.outputTokens} out, ` +
          `$${attempt.usage.costUsd.toFixed(5)}, ${attempt.latencyMs}ms`
      );
    },
  };
}

function isBudgetError(error: unknown): boolean {
  return error instanceof Error && error.name === "DailyBudgetExceededError";
}

async function reviewBatch(
  inputs: ReviewInput[],
  today: string,
  hooks: CallHooks
): Promise<{ results: ReviewResult[]; model: string }> {
  const request = {
    system: REVIEW_SYSTEM_PROMPT,
    user: buildReviewUserPrompt(inputs, today),
    schemaName: "archive_review",
    schema: REVIEW_SCHEMA,
    maxTokens: Math.min(2500, 200 + inputs.length * 200),
    batchSize: inputs.length,
    timeoutMs: 90_000,
  };

  let primaryError: unknown;
  for (const [index, model] of [PRIMARY_MODEL, BACKUP_MODEL].entries()) {
    try {
      const { content } = await callJson({ ...request, model, attempt: index + 1 }, hooks);
      return { results: parseReviewResponse(content, inputs), model };
    } catch (error) {
      if (isBudgetError(error)) throw error;
      if (index === 0) {
        primaryError = error;
        continue;
      }
      throw new AggregateError([primaryError, error], "Review failed with both models");
    }
  }
  throw new Error("unreachable");
}

/** Merge recent archive and flagged archive, newest first, one entry per email. */
export function mergeCandidates(archived: Candidate[], flagged: Candidate[]): Candidate[] {
  const byId = new Map<string, Candidate>();
  for (const email of [...archived, ...flagged]) {
    const existing = byId.get(email.id);
    byId.set(email.id, existing ? { ...existing, flagged: existing.flagged || email.flagged } : email);
  }
  return [...byId.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

/** Skip reviewed mail, unless it was flagged since its unflagged review. */
export function needsReview(email: Candidate, reviewed: Map<string, boolean>): boolean {
  const reviewedFlagged = reviewed.get(email.id);
  return reviewedFlagged === undefined || (email.flagged && !reviewedFlagged);
}

function describe(email: Candidate, result: ReviewResult): string {
  const from = email.from[0]?.email ?? "unknown";
  const head = `  ${result.kind.padEnd(5)} ${email.flagged ? "F" : " "} ${from}: ${email.subject}`;
  const lines = [head];
  if (result.act) lines.push(`        act: ${result.act}${result.due ? ` (due ${result.due})` : ""}`);
  if (result.summary) lines.push(`        ${result.summary}`);
  if (result.kind !== "none") lines.push(`        ${fastmailLink(email.id)}`);
  for (const warning of result.warnings) lines.push(`        warning: ${warning}`);
  return lines.join("\n");
}

/** Review recently archived and flagged archived mail. Changes nothing in Fastmail. */
export async function runReview(options: ReviewOptions): Promise<ReviewSummary> {
  const log = options.log ?? console.log;
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const summary: ReviewSummary = {
    archived: 0,
    flagged: 0,
    pending: 0,
    kinds: { act: 0, brief: 0, none: 0 },
    failed: 0,
    stoppedForBudget: false,
  };

  const { archive } = await getMailboxIds(options.session);
  const since = new Date(Date.now() - options.hours * 3_600_000).toISOString();
  const archived = await queryArchivedSince(options.session, archive, since, options.limit);
  const flagged = await queryFlaggedArchived(options.session, archive, options.limit);
  summary.archived = archived.length;
  summary.flagged = flagged.length;

  if (!options.dryRun) await recordFlagSignals(flagged);

  const candidates = mergeCandidates(archived, flagged);
  const reviewed = await getReviewedEmailIds(candidates.map((email) => email.id));
  const pending = candidates.filter((email) => needsReview(email, reviewed));
  summary.pending = pending.length;
  log(
    `Review: ${archived.length} archived in ${options.hours}h, ${flagged.length} flagged in Archive, ` +
      `${pending.length} to review${options.dryRun ? " (dry run: nothing saved)" : ""}`
  );

  const hooks = reviewCallHooks(log);
  for (let start = 0; start < pending.length; start += BATCH_SIZE) {
    const chunk = pending.slice(start, start + BATCH_SIZE);
    try {
      const bodies = await fetchEmailContent(options.session, chunk.map((email) => email.id));
      const inputs: ReviewInput[] = chunk.map((email) => ({
        email,
        flagged: email.flagged,
        text: reviewText(bodies.get(email.id) ?? { text: null, html: null }),
      }));
      const { results, model } = await reviewBatch(inputs, today, hooks);

      for (const [index, raw] of results.entries()) {
        const email = chunk[index]!;
        const result = downgradePastDue(raw, email.flagged, today);
        summary.kinds[result.kind]++;
        log(describe(email, result));
        if (!options.dryRun) await saveReviewItem(email, email.flagged, result, model);
      }
    } catch (error) {
      if (isBudgetError(error)) {
        summary.stoppedForBudget = true;
        log(`Review: ${(error as Error).message}; stopping`);
        break;
      }
      // Nothing from this batch was saved, so the next run retries it.
      summary.failed += chunk.length;
      log(`  Batch failed (${chunk.length} emails): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  log(
    `Review: ${summary.kinds.act} act, ${summary.kinds.brief} brief, ${summary.kinds.none} none, ` +
      `${summary.failed} failed`
  );
  return summary;
}

function numberFlag(args: string[], name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} needs a positive whole number`);
  return value;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const known = new Set(["--hours", "--limit", "--dry-run"]);
  const unknown = args.filter((arg, i) => arg.startsWith("-") && !known.has(arg) && !known.has(args[i - 1] ?? ""));
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown[0]}\n\n${USAGE}`);

  initDb();
  await ensureOptimizationTables();
  await ensureReviewTables();
  const session = await getSession();
  const summary = await runReview({
    session,
    hours: numberFlag(args, "--hours", 24),
    limit: numberFlag(args, "--limit", 200),
    dryRun: args.includes("--dry-run"),
  });
  return summary.failed > 0 && summary.kinds.act + summary.kinds.brief + summary.kinds.none === 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(async (code) => {
      await closeDb().catch(() => {});
      process.exit(code);
    })
    .catch(async (error) => {
      console.error(error instanceof Error ? error.message : error);
      await closeDb().catch(() => {});
      process.exit(1);
    });
}
