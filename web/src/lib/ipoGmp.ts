// Extracts a percentage like "17%" or "17.5 %" out of free-text GMP notes
// (e.g. "GMP: ₹95-96 (17%)") — returns null if none is present, since manual
// entries and some ipoji cards don't always include one.
export function parseGmpPercent(gmpNotes: string | null | undefined): number | null {
  if (!gmpNotes) return null
  const match = gmpNotes.match(/(-?\d+(?:\.\d+)?)\s*%/)
  if (!match) return null
  const value = Number(match[1])
  return Number.isNaN(value) ? null : value
}

// GMP moves daily, so a figure untouched this long no longer says much.
const GMP_FRESH_MS = 2 * 24 * 60 * 60 * 1000

// The label to show beside an old GMP, or null when it is recent (or there is
// none). No timestamp means it was saved before we tracked it — old.
export function oldGmpLabel(
  gmpNotes: string | null | undefined,
  gmpUpdatedAt: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!gmpNotes) return null
  if (!gmpUpdatedAt) return 'old'
  const updated = new Date(gmpUpdatedAt)
  if (now.getTime() - updated.getTime() <= GMP_FRESH_MS) return null
  return `old, from ${updated.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })}`
}
