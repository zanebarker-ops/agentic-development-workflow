/**
 * Convert arbitrary text into a URL-safe slug.
 *
 * - lowercases and trims
 * - replaces any run of non-alphanumeric characters with a single dash
 * - strips leading/trailing dashes
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
