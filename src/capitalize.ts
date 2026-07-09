/**
 * Capitalize text by uppercasing the first character and lowercasing the rest.
 *
 * - returns `""` for empty input
 * - single-character input is simply uppercased
 * - idempotent on already-capitalized input
 */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}
