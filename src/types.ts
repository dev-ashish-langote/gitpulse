// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ashish Langote
// Shared GitPulse types.

/** A GitHub issue, e.g. acme/app#12. */
export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
  url?: string;
}

/** How an issue came to be assigned to a session. */
export type SubscriptionSource = "manual" | "branch" | "commit" | "conversation";

export interface DetectedRef extends IssueRef {
  source: SubscriptionSource;
}

/** Issue fields whose changes are reported. */
export interface IssueSnapshot {
  title: string;
  state: string;
  stateReason: string | null;
  bodyLength: number;
  bodyHash: string;
  labels: string[];
  assignees: string[];
  milestone: string | null;
}

export interface Watch {
  key: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
  title: string | null;
  state: string | null;
  /** Watched explicitly (polled until stopped), as opposed to only through auto-detection. */
  manual: boolean;
  createdAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
  issueEtag: string | null;
  lastIssueUpdated: string | null;
  snapshot: IssueSnapshot | null;
  commentsEtag: string | null;
  commentsSince: string | null;
  /** comment id → updated_at */
  seenComments: Record<string, string>;
}

export interface WatchWithSessions extends Watch {
  sessions: string[];
}

export type WatchUpdate = Partial<Pick<Watch,
  "title" | "state" | "lastCheckedAt" | "lastError" | "issueEtag" | "lastIssueUpdated" |
  "snapshot" | "commentsEtag" | "commentsSince" | "seenComments">>;

export type EventSource = "poll" | "webhook" | "import" | "unknown";

/** What a poller or webhook reports; the store assigns id, fingerprint and timestamps. */
export interface NewEvent {
  issueKey: string;
  type: string;
  summary: string;
  source: EventSource;
  url?: string | null;
  externalId?: string | null;
  fingerprint?: string;
  /** GitHub login of whoever caused the event, when known. */
  actor?: string | null;
  /** The actor's relationship to the repository (GitHub author_association: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE…). */
  association?: string | null;
}

export interface GitPulseEvent {
  id: string;
  fingerprint: string;
  issueKey: string;
  url: string | null;
  type: string;
  summary: string;
  source: string;
  externalId: string | null;
  actor: string | null;
  association: string | null;
  createdAt: string;
  acknowledged: boolean;
  acknowledgedAt: string | null;
}

/** An event as just recorded, with the sessions it was routed to. */
export interface RoutedEvent extends GitPulseEvent {
  recipients: string[];
}

/** An event in one session's inbox. */
export interface SessionEvent extends GitPulseEvent {
  deliveredAt: string | null;
}

export interface Subscription {
  key: string;
  source: SubscriptionSource;
  createdAt: string;
  url: string | null;
  title: string | null;
  state: string | null;
}

export interface Session {
  id: string;
  cwd: string | null;
  repo: string | null;
  branch: string | null;
  transcriptPath: string | null;
  createdAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  active: boolean;
  subscriptions: Subscription[];
  pending: number;
}

export interface Detection {
  repo: string | null;
  branch: string | null;
  refs: DetectedRef[];
}

export type HookEventName = "SessionStart" | "UserPromptSubmit" | "PostToolUse" | "Stop" | "SessionEnd";

/** The subset of Claude Code's hook input that GitPulse reads. */
export interface ClaudeHookInput {
  hook_event_name: HookEventName | string;
  session_id: string;
  cwd?: string;
  transcript_path?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  stop_hook_active?: boolean;
}

/** What the hook script sends to the daemon (never includes the prompt text). */
export interface HookRequest {
  hook_event_name: string;
  session_id: string;
  cwd?: string;
  transcript_path?: string;
  source?: string;
  stop_hook_active?: boolean;
  detected?: Detection & { branchScanned?: boolean };
}

export type HookOutput =
  // systemMessage is shown to the user; additionalContext goes to Claude.
  | { hookSpecificOutput: { hookEventName: string; additionalContext: string }; systemMessage?: string }
  | { decision: "block"; reason: string }
  | Record<string, never>;

/** The parts of GitHub's issue payload GitPulse reads (REST API and webhooks). */
export interface GithubIssue {
  number: number;
  title?: string;
  state?: string;
  state_reason?: string | null;
  body?: string | null;
  labels?: Array<string | { name?: string }>;
  assignees?: Array<{ login: string }>;
  milestone?: { title?: string } | null;
  updated_at?: string;
}

export interface GithubComment {
  id: number;
  body?: string | null;
  user?: { login?: string } | null;
  author_association?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface GithubWebhookPayload {
  action?: string;
  repository?: { name: string; owner?: { login?: string } };
  issue?: GithubIssue;
  pull_request?: GithubIssue;
  comment?: GithubComment;
  review?: { id?: number; state?: string; user?: { login?: string }; author_association?: string };
  sender?: { login?: string };
  label?: { name?: string };
  assignee?: { login?: string };
}

export type GithubGetResult<T = unknown> =
  | { notModified: true; etag: string | null | undefined; data?: undefined }
  | { notModified?: false; data: T; etag: string | null };

export type GithubGet = (url: string, etag?: string | null) => Promise<GithubGetResult<any>>;

export interface Notifier {
  push(events: RoutedEvent[]): void;
  flush?(): void;
}
