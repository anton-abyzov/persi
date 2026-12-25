/** Small checks shared by the parsers of the broker link and the desktop side socket (2018). */

export type Fields = Record<string, unknown>;

export const asFields = (value: unknown): Fields | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The one JSON object in these bytes, or null for anything else, bad UTF-8 included. */
export const readJsonFields = (bytes: Uint8Array): Fields | null => {
  try {
    return asFields(JSON.parse(decoder.decode(bytes)));
  } catch {
    return null;
  }
};

export const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/** Request, answer and connection numbers. */
export const isNumber = (value: unknown): value is number =>
  isWhole(value, 1, Number.MAX_SAFE_INTEGER);

export const isFiniteWithin = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;

/** A text of 1 to `max` UTF-16 units. */
export const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export const isOneOf = <const T extends string>(
  value: unknown,
  list: ReadonlyArray<T>,
): value is T => typeof value === "string" && (list as ReadonlyArray<string>).includes(value);
