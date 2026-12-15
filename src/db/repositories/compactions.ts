import type { DatabaseSync } from "node:sqlite";

export interface Compaction {
  text: string;
  /** Every turn up to this id is folded into the text; only later turns are sent word for word. */
  throughTurnId: number;
  /** Times this chat has been compacted. */
  count: number;
}

/** One compacted summary per chat: what the model sees in place of the turns it replaced. */
export class CompactionRepository {
  constructor(private db: DatabaseSync) {}

  get(threadId: string): Compaction | null {
    const row = this.db.prepare(`SELECT text, through_turn_id, count FROM chat_compactions WHERE thread_id = ?`).get(threadId) as
      | { text: string; through_turn_id: number; count: number }
      | undefined;
    return row ? { text: row.text, throughTurnId: row.through_turn_id, count: row.count } : null;
  }

  /** A compaction finishing after its chat was deleted finds no turns here, so it is dropped. */
  save(threadId: string, text: string, throughTurnId: number, updatedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO chat_compactions (thread_id, text, through_turn_id, count, updated_at)
         SELECT ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM turns WHERE thread_id = ?)
         ON CONFLICT(thread_id) DO UPDATE SET text = excluded.text, through_turn_id = excluded.through_turn_id,
           count = chat_compactions.count + 1, updated_at = excluded.updated_at`,
      )
      .run(threadId, text, throughTurnId, updatedAt, threadId);
  }
}
