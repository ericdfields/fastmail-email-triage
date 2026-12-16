export interface EmailSummary {
  id: string;
  threadId: string;
  subject: string;
  from: { name: string | null; email: string }[];
  receivedAt: string; // ISO 8601
  preview: string; // ~256 char snippet from JMAP
  hasListUnsubscribe: boolean;
  listUnsubscribeUrls: string[] | null;
  hasCalendarInvite?: boolean; // a text/calendar or .ics part anywhere in the message
  githubReason?: string | null; // X-GitHub-Reason header on GitHub notifications
}

export type Tier = "auto-delete" | "auto-archive" | "confirm" | "attention";

export interface Classification {
  emailId: string;
  subject: string;
  from: string;
  receivedAt: string;
  tier: Tier;
  reason: string; // One-line explanation
  hasListUnsubscribe: boolean;
}

export interface JMAPSession {
  apiUrl: string;
  accountId: string;
}

export interface MailboxIds {
  inbox: string;
  archive: string;
  trash: string;
  junk: string;
}

export interface ActionResult {
  emailId: string;
  tier: Tier;
  success: boolean;
  error?: string;
}

export interface UnsubscribeHeaders {
  emailId: string;
  urls: string[] | null;
  listUnsubscribePost: string | null;
  authenticationResults: string[];
  dkimSignatures: string[];
}
