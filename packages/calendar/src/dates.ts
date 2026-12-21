// Cached all-day values encode calendar dates as UTC midnight, not instants.
export function shiftDate(value: string, days: number): string {
  const date = new Date(value.slice(0, 10));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function includesDay(
  event: { startTime: string; endTime: string },
  date: string,
) {
  return (
    event.startTime.slice(0, 10) <= date && date < event.endTime.slice(0, 10)
  );
}
