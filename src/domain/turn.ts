export interface Source {
  url: string;
  title: string;
  pageAge?: string;
  cited: boolean;
}

export interface Fact {
  key: string;
  value: string;
  statedAt: number;
}

export interface RecentChat {
  threadId: string;
  title: string;
  summary: string | null;
  updatedAt: number;
}

export interface ChatListItem {
  threadId: string;
  title: string;
  updatedAt: number;
  pinned: boolean;
}

export type TurnStatus = "ok" | "streaming" | "interrupted" | "failed";

/** Turns whose answer is final, whole or stopped. Only these are replayed, summarized or searched as history. */
export const SETTLED_STATUSES = ["ok", "interrupted"] as const satisfies readonly TurnStatus[];

export const isSettled = (turn: { status: TurnStatus }) => (SETTLED_STATUSES as readonly TurnStatus[]).includes(turn.status);

/** The same rule as a SQL condition on the turns table. */
export const SETTLED_SQL = `status IN (${SETTLED_STATUSES.map((s) => `'${s}'`).join(", ")})`;

export interface Turn {
  id: number;
  threadId: string;
  createdAt: number;
  userText: string;
  assistantText: string;
  sources: Source[];
  queries: string[];
  status: TurnStatus;
}

export interface HistoryQuery {
  query?: string;
  pattern?: string;
  from?: string;
  to?: string;
  chatId?: string;
  page?: number;
}
