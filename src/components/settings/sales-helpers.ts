/**
 * Shared helpers for the Sales settings managers (Worker D).
 *
 * The API contracts pin the item shapes but not the list envelope, so
 * list reads accept the conventional `<plural>` key, an `items` key,
 * or a bare array — whichever the route returns. A route that answers
 * with something else still renders as an empty list, never a crash.
 */
export function extractList<T>(
  data: unknown,
  keys: string[],
): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    for (const key of keys) {
      const value = (data as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}
