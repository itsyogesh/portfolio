const assert = require('node:assert/strict');
const { test } = require('node:test');

// Load the real route and calendar service against an in-memory Prisma stub.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://localhost/test';
process.env.CALENDAR_ENCRYPTION_KEY = '01'.repeat(32);
const { encrypt } = require('../packages/calendar/src/encryption.ts');
const { includesDay, shiftDate } = require('../packages/calendar/src/dates.ts');
const eventType = {
  id: 'call',
  isActive: true,
  timezone: 'Pacific/Auckland',
  availability: { 1: [{ start: '09:00', end: '10:00' }] },
  durationMinutes: 30,
  minNotice: 0,
  maxFutureDays: 60,
  bufferBefore: 0,
  bufferAfter: 0,
  checkCalendars: [],
};
const booking = {
  findUnique: async () => null,
  findMany: async () => [],
  count: async () => 0,
};
global.prisma = {
  eventType: {
    findUnique: async () => eventType,
    findUniqueOrThrow: async () => eventType,
  },
  booking,
  googleAccount: {
    findUniqueOrThrow: async () => ({
      status: 'active',
      encryptedAccessToken: encrypt('test'),
      accessTokenExpiresAt: new Date(Date.now() + 3600000),
    }),
  },
};
const {
  getAvailableSlots,
} = require('../packages/calendar/src/availability.ts');
const { POST } = require('../apps/web/app/api/schedule/[slug]/book/route.ts');

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-03-01') });
  t.mock.method(global.prisma.eventType, 'findUniqueOrThrow', async () => ({
    ...eventType,
    ...overrides,
  }));
}

test('Monday in Auckland appears on Sunday in LA, including the DST change', async (t) => {
  setup(t);
  const slots = await getAvailableSlots(
    'call',
    '2030-03-10',
    'America/Los_Angeles',
  );
  assert.deepEqual(
    slots.map((s) => s.startTime),
    ['2030-03-10T20:00:00.000Z', '2030-03-10T20:30:00.000Z'],
  );
});

test('all-day edits preserve inclusive dates and exclusive ends across DST', () => {
  const event = {
    startTime: '2030-03-10T00:00:00Z',
    endTime: '2030-03-11T00:00:00Z',
  };
  const inclusive = shiftDate(event.endTime, -1);
  assert.equal(inclusive, '2030-03-10');
  assert.equal(shiftDate(inclusive, 1), '2030-03-11');
  assert.ok(includesDay(event, '2030-03-10'));
  assert.ok(!includesDay(event, '2030-03-11'));
  assert.ok(!includesDay(event, '2030-03-09'));
});

const checkCalendars = [
  { calendar: { googleCalendarId: 'primary', googleAccountId: 'owner' } },
];
test('all-day busy dates use the connected calendar timezone across pages', async (t) => {
  setup(t, { checkCalendars });
  t.mock.method(global, 'fetch', async (url) =>
    Response.json(
      url.includes('pageToken=next')
        ? {
            items: [
              { start: { date: '2030-03-10' }, end: { date: '2030-03-11' } },
            ],
          }
        : { timeZone: 'America/Los_Angeles', nextPageToken: 'next', items: [] },
    ),
  );
  assert.deepEqual(await getAvailableSlots('call', '2030-03-10', 'UTC'), []);
});

test('a failed calendar check does not open up busy slots', async (t) => {
  setup(t, { checkCalendars });
  t.mock.method(global, 'fetch', async () => new Response('', { status: 503 }));
  await assert.rejects(getAvailableSlots('call', '2030-03-10', 'UTC'), /503/);
});

test('buffers include bookings on the next day for a shared calendar', async (t) => {
  setup(t, { bufferAfter: 15, targetCalendarId: 'shared' });
  t.mock.method(booking, 'findMany', async ({ where }) => {
    assert.deepEqual(where.OR, [
      { eventTypeId: 'call' },
      { targetCalendarId: 'shared' },
    ]);
    const startTime = new Date('2030-03-10T21:00:00Z');
    return startTime < where.startTime.lt
      ? [{ startTime, endTime: new Date('2030-03-10T22:00:00Z') }]
      : [];
  });
  const slots = await getAvailableSlots('call', '2030-03-10', 'Asia/Riyadh');
  assert.deepEqual(
    slots.map((s) => s.startTime),
    ['2030-03-10T20:00:00.000Z'],
  );
});

const details = {
  bookerName: 'Guest',
  bookerEmail: 'guest@example.com',
  bookerTimezone: 'America/Los_Angeles',
  startTime: '2030-03-10T20:00:00.000Z',
  idempotencyKey: '75f53a84-2e0b-4c24-b945-23156af1c089',
};
function book(body = details) {
  return POST(
    new Request('http://localhost/', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug: 'call' }) },
  );
}

test('retry after losing the response returns the same confirmed booking', async (t) => {
  setup(t);
  let row = null;
  t.mock.method(booking, 'findUnique', async () => row);
  booking.create = t.mock.fn(async ({ data }) => ({ ...data, id: 'one' }));
  booking.update = async ({ data }) => {
    row = {
      ...booking.create.mock.calls[0].arguments[0].data,
      ...data,
      id: 'one',
    };
    return row;
  };
  assert.equal((await book()).status, 201);
  const retry = await book();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).id, 'one');
  assert.equal(booking.create.mock.callCount(), 1);
  assert.equal((await book({ ...details, notes: 'changed' })).status, 409);
  row.status = 'pending';
  assert.equal((await book()).status, 202);
  row.status = 'cancelled';
  assert.equal((await (await book()).json()).status, 'cancelled');
});
