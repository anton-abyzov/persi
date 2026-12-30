import { sql } from "drizzle-orm";

import { relayAccountDeletions } from "./schema.ts";

/** SQL condition: the account's deletion has not started. No user id passes. */
export const accountNotDeleted = (userId: string | null) => sql`not exists (
  select 1 from ${relayAccountDeletions} as d where d.user_id = ${userId}
)`;
