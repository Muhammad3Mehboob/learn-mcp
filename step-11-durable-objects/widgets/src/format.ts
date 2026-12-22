// Formatting helpers shared by the widgets.

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

// Order totals are stored in whole cents. The bootcamp's demo company uses
// USD, so show dollars; the server keeps sending the raw *_cents values.
export function formatCents(totalCents: number): string {
  return usdFormatter.format(totalCents / 100);
}

export function pluralize(
  count: number,
  singular: string,
  plural: string = `${singular}s`
): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

const monthFormatter = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

// "2026-12" -> "Dec 2026"; leave anything unexpected as-is.
export function formatMonthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return month;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return month;
  return monthFormatter.format(new Date(Date.UTC(year, monthIndex, 1)));
}
