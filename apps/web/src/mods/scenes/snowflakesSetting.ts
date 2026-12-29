/**
 * Whether snowflakes fall in New Year mode. Off until a person turns it on.
 *
 * The app keeps this choice, not the `new-year` mod: a mod has no storage, and an edited mod is
 * paused until a person approves it again. Open windows of one browser follow each other.
 */
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const SNOWFLAKES_KEY = "studio:new-year-snowflakes";

export const useSnowflakesSetting = () => useLocalStorage(SNOWFLAKES_KEY, false, Schema.Boolean);
