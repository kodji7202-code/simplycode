import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Which bot a scheduled occurrence ran as, frozen at dispatch time: the
  // task's bot binding can be edited mid-run, but identity must not move.
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_bot_identities (
      message_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
});
