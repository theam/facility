/** Redact string content without treating JSON numbers or booleans as secret text. */
export function redactEvent(value: unknown, secrets: string[]): Record<string, unknown> {
  function visit(input: unknown): unknown {
    if (typeof input === "string") return redactString(input, secrets);
    if (Array.isArray(input)) return input.map(visit);
    if (input && typeof input === "object")
      return Object.fromEntries(
        Object.entries(input).map(([key, item]) => [redactString(key, secrets), visit(item)]),
      );
    return input;
  }
  return visit(value) as Record<string, unknown>;
}

/**
 * Secrets can overlap: a password is often also inside a declared connection URL.
 * Replacing them one by one in list order would let a shorter secret break the
 * longer one's match and leave the rest of it in the output, so every match is
 * found in the original text first and overlapping matches are hidden together.
 */
export function redactString(value: string, secrets: string[]) {
  const matches: Array<[start: number, end: number]> = [];
  for (const secret of new Set(secrets)) {
    if (!secret) continue;
    for (let at = value.indexOf(secret); at !== -1; at = value.indexOf(secret, at + 1))
      matches.push([at, at + secret.length]);
  }
  if (matches.length === 0) return value;
  matches.sort((a, b) => a[0] - b[0]);
  let redacted = "";
  let cursor = 0;
  let [start, end] = matches[0] as [number, number];
  for (const [nextStart, nextEnd] of matches.slice(1)) {
    if (nextStart < end) {
      end = Math.max(end, nextEnd);
      continue;
    }
    redacted += `${value.slice(cursor, start)}[REDACTED]`;
    cursor = end;
    [start, end] = [nextStart, nextEnd];
  }
  return `${redacted}${value.slice(cursor, start)}[REDACTED]${value.slice(end)}`;
}
