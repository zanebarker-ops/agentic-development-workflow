/**
 * Truncate text to at most `maxLength` UTF-16 code units.
 *
 * - returns `text` unchanged when it already fits
 * - otherwise clips to exactly `maxLength` characters, replacing the final
 *   character with a single-character ellipsis ("…")
 * - returns `""` for non-positive `maxLength`
 */
export function truncate(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return "";
  }
  if (text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength - 1) + "…";
}
