/**
 * Local calendar date helpers using the user's operating system timezone (never UTC).
 */
export function getLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns the ISO timestamp corresponding to the next local day at 00:00:05 local time.
 */
export function getNextLocalDayStartIso(date: Date = new Date()): string {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 5, 0);
  return next.toISOString();
}
