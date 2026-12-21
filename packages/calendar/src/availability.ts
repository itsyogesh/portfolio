import { database } from '@packages/db';
import { shiftDate } from './dates';
import { listAllEvents } from './google-api';
import { getValidAccessToken } from './token-manager';
import type { AvailabilitySchedule, AvailableSlot, TimeSlot } from './types';

/**
 * Get available booking slots for an event type on a given date.
 *
 * The `date` is a YYYY-MM-DD string representing the day the *booker* selected
 * in their local timezone (`bookerTimezone`). We convert that day into the
 * corresponding host-timezone window so that cross-timezone bookings surface
 * all correct slots (e.g. late-evening host slots that are the next calendar
 * day for the booker).
 */
export async function getAvailableSlots(
  eventTypeId: string,
  date: string, // YYYY-MM-DD in booker's local timezone
  bookerTimezone: string,
): Promise<AvailableSlot[]> {
  const eventType = await database.eventType.findUniqueOrThrow({
    where: { id: eventTypeId },
    include: {
      checkCalendars: {
        include: {
          calendar: {
            select: { googleCalendarId: true, googleAccountId: true },
          },
        },
      },
    },
  });

  if (!eventType.isActive || eventType.durationMinutes <= 0) return [];

  const availability =
    eventType.availability as unknown as AvailabilitySchedule;
  const tz = eventType.timezone;

  // Convert the booker's selected day boundaries to UTC
  const bookerDayStartUTC = parseTimeInTimezone(date, '00:00', bookerTimezone);
  const bookerDayEndUTC = parseTimeInTimezone(
    shiftDate(date, 1),
    '00:00',
    bookerTimezone,
  );

  // Determine which host-timezone day(s) the booker's day spans.
  // The booker's day may cover parts of two host days (e.g. booker in Tokyo
  // selects March 10, but the host in LA is still on March 9 for some hours).
  const hostDays = getHostDaysCoveredByBookerDay(
    bookerDayStartUTC,
    bookerDayEndUTC,
    tz,
  );

  // Generate candidate slots for every host day that overlaps
  let candidates: AvailableSlot[] = [];
  for (const hostDate of hostDays) {
    const dayOfWeek = new Date(hostDate).getUTCDay();
    const daySlots = availability[dayOfWeek];
    if (!daySlots || daySlots.length === 0) continue;
    candidates = candidates.concat(
      generateCandidateSlots(hostDate, daySlots, eventType.durationMinutes, tz),
    );
  }

  // Keep only slots whose start falls within the booker's selected day
  candidates = candidates.filter((slot) => {
    const start = new Date(slot.startTime);
    return start >= bookerDayStartUTC && start < bookerDayEndUTC;
  });

  // Apply minNotice filter
  const now = new Date();
  const minNoticeMs = eventType.minNotice * 60 * 1000;
  const earliestStart = new Date(now.getTime() + minNoticeMs);

  // Apply maxFutureDays filter
  const maxFutureDate = new Date();
  maxFutureDate.setDate(maxFutureDate.getDate() + eventType.maxFutureDays);

  const filtered = candidates.filter((slot) => {
    const start = new Date(slot.startTime);
    return start >= earliestStart && start <= maxFutureDate;
  });

  if (filtered.length === 0) return [];

  // A late meeting or its buffers can overlap a busy interval on another day.
  const bufferBeforeMs = eventType.bufferBefore * 60 * 1000;
  const bufferAfterMs = eventType.bufferAfter * 60 * 1000;
  const dayStartISO = new Date(
    bookerDayStartUTC.getTime() - bufferBeforeMs,
  ).toISOString();
  const dayEndISO = new Date(
    bookerDayEndUTC.getTime() +
      eventType.durationMinutes * 60 * 1000 +
      bufferAfterMs,
  ).toISOString();

  const busyTimes = await fetchBusyTimes(
    eventType.checkCalendars,
    dayStartISO,
    dayEndISO,
  );

  // Also check existing bookings — use overlapping range check, not fully-contained
  const existingBookings = await database.booking.findMany({
    where: {
      OR: [
        { eventTypeId },
        ...(eventType.targetCalendarId
          ? [{ targetCalendarId: eventType.targetCalendarId }]
          : []),
      ],
      status: { in: ['pending', 'confirmed'] },
      startTime: { lt: new Date(dayEndISO) },
      endTime: { gt: new Date(dayStartISO) },
    },
    select: { startTime: true, endTime: true },
  });

  const allBusy = [
    ...busyTimes,
    ...existingBookings.map((b) => ({
      start: b.startTime.toISOString(),
      end: b.endTime.toISOString(),
    })),
  ];

  return filtered.filter((slot) => {
    const slotStart = new Date(slot.startTime).getTime() - bufferBeforeMs;
    const slotEnd = new Date(slot.endTime).getTime() + bufferAfterMs;

    return !allBusy.some((busy) => {
      const busyStart = new Date(busy.start).getTime();
      const busyEnd = new Date(busy.end).getTime();
      // Overlap check using half-open intervals [start, end)
      return slotStart < busyEnd && slotEnd > busyStart;
    });
  });
}

function getHostDaysCoveredByBookerDay(
  start: Date,
  end: Date,
  timeZone: string,
): string[] {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const first = formatter.format(start);
  const last = formatter.format(end.getTime() - 1);
  const days = [first];
  for (let day = first; day < last; ) {
    day = shiftDate(day, 1);
    days.push(day);
  }
  return days;
}

function generateCandidateSlots(
  date: string,
  daySlots: TimeSlot[],
  durationMinutes: number,
  timezone: string,
): AvailableSlot[] {
  const candidates: AvailableSlot[] = [];
  const durationMs = durationMinutes * 60 * 1000;

  for (const slot of daySlots) {
    // Create times in the event type's timezone
    const windowStart = parseTimeInTimezone(date, slot.start, timezone);
    const windowEnd = parseTimeInTimezone(date, slot.end, timezone);

    let current = windowStart.getTime();
    while (current + durationMs <= windowEnd.getTime()) {
      const slotStart = new Date(current);
      const slotEnd = new Date(current + durationMs);
      candidates.push({
        startTime: slotStart.toISOString(),
        endTime: slotEnd.toISOString(),
      });
      // Advance by duration (slots are back-to-back, no gaps)
      current += durationMs;
    }
  }

  return candidates;
}

/**
 * Convert a local date+time in a given timezone to a UTC Date.
 *
 * Uses a two-pass approach to handle DST transitions correctly:
 * 1. Guess the UTC offset by checking what local time the "naive UTC" instant
 *    maps to in the target timezone.
 * 2. Verify the offset at the resulting instant (it may differ by ±1h near
 *    a DST boundary) and correct if needed.
 */
function parseTimeInTimezone(
  date: string,
  time: string,
  timezone: string,
): Date {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);

  // Express the desired local time as a UTC millisecond value (naive)
  const targetLocalMs = Date.UTC(year, month - 1, day, hour, minute, 0);

  // Pass 1: derive offset at the naive instant
  const offset1 = getTimezoneOffsetMs(targetLocalMs, timezone);
  const utcGuess = targetLocalMs - offset1;

  // Pass 2: verify offset at the resolved instant (handles DST edge cases)
  const offset2 = getTimezoneOffsetMs(utcGuess, timezone);
  if (offset2 !== offset1) {
    return new Date(targetLocalMs - offset2);
  }

  return new Date(utcGuess);
}

/**
 * Return the UTC offset (in ms) for `timezone` at the given UTC instant.
 * offset = localTime - utcTime  (positive east of Greenwich).
 */
function getTimezoneOffsetMs(utcMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false,
  });

  const parts = formatter.formatToParts(new Date(utcMs));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);

  let localHour = get('hour');
  if (localHour === 24) localHour = 0; // midnight edge case in some locales

  const localAsUtcMs = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    localHour,
    get('minute'),
    get('second'),
  );

  return localAsUtcMs - utcMs;
}

interface BusyTime {
  start: string;
  end: string;
}

async function fetchBusyTimes(
  checkCalendars: Array<{
    calendar: {
      googleCalendarId: string;
      googleAccountId: string;
    };
  }>,
  timeMin: string,
  timeMax: string,
): Promise<BusyTime[]> {
  const busyTimes: BusyTime[] = [];

  // Group calendars by account to reuse access tokens
  const byAccount = new Map<string, string[]>();
  for (const { calendar } of checkCalendars) {
    const accountId = calendar.googleAccountId;
    const calendars = byAccount.get(accountId) || [];
    calendars.push(calendar.googleCalendarId);
    byAccount.set(accountId, calendars);
  }

  // A failed check must not make an occupied calendar appear free.
  for (const [accountId, calendars] of byAccount) {
    const token = await getValidAccessToken(accountId);
    for (const calendar of calendars) {
      const { events, timeZone } = await listAllEvents(token, calendar, {
        timeMin,
        timeMax,
      });
      for (const event of events) {
        if (
          event.status === 'cancelled' ||
          event.transparency === 'transparent'
        )
          continue;
        const { start, end } = event;
        if (start.dateTime && end.dateTime) {
          busyTimes.push({ start: start.dateTime, end: end.dateTime });
        } else if (start.date && end.date) {
          const zone = start.timeZone || timeZone;
          if (!zone) throw new Error('Missing all-day calendar timezone');
          busyTimes.push({
            start: parseTimeInTimezone(start.date, '00:00', zone).toISOString(),
            end: parseTimeInTimezone(end.date, '00:00', zone).toISOString(),
          });
        }
      }
    }
  }

  return busyTimes;
}
