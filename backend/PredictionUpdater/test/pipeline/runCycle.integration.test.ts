import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { EmailSender } from '../../src/notifications/emailSender.js';
import type { UsersLookup } from '../../src/notifications/appwriteUsers.js';
import { runCycle } from '../../src/pipeline/run.js';
import type { CycleResult } from '../../src/pipeline/types.js';
import type { CityInput, NormalizedForecast, WeatherProvider } from '../../src/providers/types.js';
import { ForecastsRepository } from '../../src/repositories/forecastsRepository.js';
import { NotificationsRepository } from '../../src/repositories/notificationsRepository.js';
import { SelectionsRepository } from '../../src/repositories/selectionsRepository.js';
import { seedUser } from '../support/seed.js';
import { startTestDb, truncateAll, type TestDb } from '../support/testDb.js';

// End-to-end UC11 cycles: the real runCycle, repositories and SQL Server. Only the outside
// world is faked - weather APIs (FakeProvider), Appwrite email lookup and SMTP.

let db: TestDb | undefined;
let prisma: PrismaClient;

beforeAll(async () => {
  db = await startTestDb();
  prisma = db.prisma;
}, 300_000);

afterAll(async () => {
  await db?.stop();
});

afterEach(async () => {
  await truncateAll(prisma);
});

// Returns whatever the test set for a city; a city with nothing set returns no forecasts.
class FakeProvider implements WeatherProvider {
  readonly forecastsByCityId = new Map<number, NormalizedForecast[]>();

  constructor(readonly serviceName: string) {}

  fetchForCity(city: CityInput): Promise<NormalizedForecast[]> {
    return Promise.resolve(this.forecastsByCityId.get(city.cityId) ?? []);
  }
}

// Records every email instead of sending it.
class RecordingEmailSender implements EmailSender {
  readonly sent: { to: string; subject: string; body: string }[] = [];

  send(to: string, subject: string, body: string): Promise<void> {
    this.sent.push({ to, subject, body });
    return Promise.resolve();
  }
}

const EMAILS: Record<string, string> = {
  alice: 'alice@example.test',
  dave: 'dave@example.test',
  bob: 'bob@example.test',
  carol: 'carol@example.test',
};

const fakeUsers: UsersLookup = {
  getEmails: (userIds) =>
    Promise.resolve(new Map(userIds.filter((id) => EMAILS[id]).map((id) => [id, EMAILS[id]!]))),
};

// A whole hour, one day ahead of the real clock: runCycle uses the real time, and only
// future forecasts count as active danger.
const FUTURE = new Date(Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 24 * 3_600_000);

function forecast(overrides: Partial<NormalizedForecast> = {}): NormalizedForecast {
  return {
    type: 'CURRENT',
    timestamp: FUTURE,
    offsetMinutes: 120,
    temperatureC: 20.0,
    humidityPct: 50.0,
    windSpeedKmh: 10.0,
    danger: false,
    ...overrides,
  };
}

// Athens/Open-Meteo is the (city, service) under test, picked by alice and dave.
// bob picked Athens/OpenWeatherMap (same city, other service) and carol picked
// Berlin/Open-Meteo (same service, other city) - neither is interested in Athens/Open-Meteo.
async function seedWorld() {
  const openMeteo = await prisma.forecastingService.create({
    data: { name: 'Open-Meteo', apiEndpoint: 'https://example.test/open-meteo' },
  });
  const openWeatherMap = await prisma.forecastingService.create({
    data: { name: 'OpenWeatherMap', apiEndpoint: 'https://example.test/owm' },
  });
  const athens = await prisma.city.create({
    data: { name: 'Athens', country: 'Greece', latitude: '37.98380000', longitude: '23.72750000' },
  });
  const berlin = await prisma.city.create({
    data: { name: 'Berlin', country: 'Germany', latitude: '52.52000000', longitude: '13.40500000' },
  });

  const athensOpenMeteo = await prisma.citySite.create({
    data: { cityId: athens.cityId, serviceId: openMeteo.serviceId },
  });
  const athensOpenWeatherMap = await prisma.citySite.create({
    data: { cityId: athens.cityId, serviceId: openWeatherMap.serviceId },
  });
  const berlinOpenMeteo = await prisma.citySite.create({
    data: { cityId: berlin.cityId, serviceId: openMeteo.serviceId },
  });

  for (const userId of Object.keys(EMAILS)) {
    await seedUser(prisma, userId);
  }
  const addedAt = new Date();
  await prisma.userCitySite.createMany({
    data: [
      { userId: 'alice', citySiteId: athensOpenMeteo.citySiteId, addedAt },
      { userId: 'dave', citySiteId: athensOpenMeteo.citySiteId, addedAt },
      { userId: 'bob', citySiteId: athensOpenWeatherMap.citySiteId, addedAt },
      { userId: 'carol', citySiteId: berlinOpenMeteo.citySiteId, addedAt },
    ],
  });

  const openMeteoProvider = new FakeProvider('Open-Meteo');
  const openWeatherMapProvider = new FakeProvider('OpenWeatherMap');

  // The other two (city, service) pairs always report calm weather.
  openWeatherMapProvider.forecastsByCityId.set(athens.cityId, [forecast()]);
  openMeteoProvider.forecastsByCityId.set(berlin.cityId, [forecast()]);

  return { athens, athensOpenMeteo, openMeteoProvider, openWeatherMapProvider };
}

function runCycleWith(
  providers: FakeProvider[],
  email: RecordingEmailSender,
): Promise<CycleResult> {
  return runCycle({
    registry: new Map(providers.map((p) => [p.serviceName, p])),
    selectionsRepo: new SelectionsRepository(prisma),
    forecastsRepo: new ForecastsRepository(prisma),
    notificationsRepo: new NotificationsRepository(prisma),
    users: fakeUsers,
    email,
  });
}

// The stored forecasts of one citySite, as plain numbers, ordered by type.
async function storedForecasts(citySiteId: number) {
  const rows = await prisma.forecast.findMany({ where: { citySiteId }, orderBy: { type: 'asc' } });
  return rows.map((r) => ({
    forecastId: r.forecastId,
    timestamp: r.timestamp,
    type: r.type,
    offsetMinutes: r.offsetMinutes,
    temperature: r.temperature.toNumber(),
    humidity: r.humidity.toNumber(),
    windSpeed: r.windSpeed.toNumber(),
    dangerFlag: r.dangerFlag,
    retrievedAt: r.retrievedAt,
  }));
}

describe('runCycle - storing forecasts', () => {
  it('stores newly fetched non-dangerous forecasts and notifies nobody', async () => {
    const world = await seedWorld();
    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [
      forecast({ type: 'CURRENT', temperatureC: 21.5, humidityPct: 40.25, windSpeedKmh: 12.5 }),
      forecast({ type: 'HOURLY', temperatureC: 23.0, humidityPct: 35.0, windSpeedKmh: 15.0 }),
    ]);
    const email = new RecordingEmailSender();

    const result = await runCycleWith([world.openMeteoProvider, world.openWeatherMapProvider], email);

    expect(result.store?.inserted).toBe(4); // 2 for Athens/Open-Meteo + 1 per calm pair
    const stored = await storedForecasts(world.athensOpenMeteo.citySiteId);
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({
      type: 'CURRENT', timestamp: FUTURE, offsetMinutes: 120,
      temperature: 21.5, humidity: 40.25, windSpeed: 12.5, dangerFlag: false,
    });
    expect(stored[1]).toMatchObject({
      type: 'HOURLY', timestamp: FUTURE, offsetMinutes: 120,
      temperature: 23.0, humidity: 35.0, windSpeed: 15.0, dangerFlag: false,
    });
    expect(await prisma.notification.count()).toBe(0);
    expect(email.sent).toEqual([]);
  });

  it('updates a stored forecast in place when the provider reports new values', async () => {
    const world = await seedWorld();
    const providers = [world.openMeteoProvider, world.openWeatherMapProvider];
    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [forecast({ temperatureC: 20.0 })]);
    await runCycleWith(providers, new RecordingEmailSender());
    const [before] = await storedForecasts(world.athensOpenMeteo.citySiteId);

    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [
      forecast({ temperatureC: 26.5, humidityPct: 30.5, windSpeedKmh: 22.0, offsetMinutes: 180 }),
    ]);
    const email = new RecordingEmailSender();
    const result = await runCycleWith(providers, email);

    expect(result.store).toMatchObject({ inserted: 0, updated: 1 });
    const stored = await storedForecasts(world.athensOpenMeteo.citySiteId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      forecastId: before!.forecastId, // same row, not a new one
      type: 'CURRENT', timestamp: FUTURE, offsetMinutes: 180,
      temperature: 26.5, humidity: 30.5, windSpeed: 22.0, dangerFlag: false,
    });
    expect(stored[0]!.retrievedAt.getTime()).toBeGreaterThan(before!.retrievedAt.getTime());
    expect(await prisma.notification.count()).toBe(0);
    expect(email.sent).toEqual([]);
  });
});

describe('runCycle - danger notifications', () => {
  // Interested users (alice, dave) get exactly one email and one Sent row each for the
  // dangerous forecast; bob and carol get nothing.
  async function expectOnlyInterestedUsersNotified(forecastId: number, email: RecordingEmailSender) {
    const notifications = await prisma.notification.findMany({ orderBy: { userId: 'asc' } });
    expect(notifications.map((n) => ({
      userId: n.userId, forecastId: n.forecastId, channel: n.channel, status: n.status,
    }))).toEqual([
      { userId: 'alice', forecastId, channel: 'email', status: 'Sent' },
      { userId: 'dave', forecastId, channel: 'email', status: 'Sent' },
    ]);

    const recipients = email.sent.map((m) => m.to).sort();
    expect(recipients).toEqual(['alice@example.test', 'dave@example.test']);
    for (const message of email.sent) {
      expect(message.subject).toBe('Weather warning for Athens');
      expect(message.body).toContain('Athens, Greece (Open-Meteo, CURRENT)');
    }
  }

  it('stores a new dangerous forecast and emails only the users interested in that city + service', async () => {
    const world = await seedWorld();
    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [
      forecast({ temperatureC: 45.0, windSpeedKmh: 120.0, danger: true }),
    ]);
    const email = new RecordingEmailSender();

    const result = await runCycleWith([world.openMeteoProvider, world.openWeatherMapProvider], email);

    const stored = await storedForecasts(world.athensOpenMeteo.citySiteId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      type: 'CURRENT', timestamp: FUTURE, temperature: 45.0, windSpeed: 120.0, dangerFlag: true,
    });
    expect(result.notify).toMatchObject({ dangerForecasts: 1, usersNotified: 2, deliveriesFailed: 0 });
    await expectOnlyInterestedUsersNotified(stored[0]!.forecastId, email);
  });

  it('emails only the interested users when a calm forecast becomes dangerous after an update', async () => {
    const world = await seedWorld();
    const providers = [world.openMeteoProvider, world.openWeatherMapProvider];
    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [forecast({ danger: false })]);
    const firstEmail = new RecordingEmailSender();
    await runCycleWith(providers, firstEmail);

    // Calm on the first cycle: stored, but nobody told.
    expect(await prisma.notification.count()).toBe(0);
    expect(firstEmail.sent).toEqual([]);

    world.openMeteoProvider.forecastsByCityId.set(world.athens.cityId, [
      forecast({ temperatureC: 44.0, windSpeedKmh: 110.0, danger: true }),
    ]);
    const email = new RecordingEmailSender();
    const result = await runCycleWith(providers, email);

    const stored = await storedForecasts(world.athensOpenMeteo.citySiteId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      type: 'CURRENT', timestamp: FUTURE, temperature: 44.0, windSpeed: 110.0, dangerFlag: true,
    });
    expect(result.store).toMatchObject({ inserted: 0, updated: 1 });
    expect(result.notify).toMatchObject({ dangerForecasts: 1, usersNotified: 2, deliveriesFailed: 0 });
    await expectOnlyInterestedUsersNotified(stored[0]!.forecastId, email);
  });
});
