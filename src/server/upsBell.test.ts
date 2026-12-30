import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject } from './types';
import { bellAlarm, bellNotice, UpsBellService, withBellAlarm } from './upsBell';

/* fkeil: the "Klingel an" push (upsBell.ts), on scans as UPS sent them in 2026. */

beforeEach(() => { vi.stubEnv('UPS_HOME_CITY', 'Musterstadt'); });
afterEach(() => { vi.unstubAllEnvs(); });

const DEPOT = 'Depotstadt, Germany';
const scan = (occurred_at: string, stage: string, provider_code: string, location = DEPOT): JsonObject => ({
  occurred_at, stage, location, raw_data: { provider_code },
});
const parcel = (values: JsonObject = {}): JsonObject => ({
  id: 'p1', user_id: 'u1', label: 'Kabel', current_stage: 'in_transit', expected_delivery: null,
  carrier_data: { destination_city: 'MUSTERSTADT' }, ...values,
});
const time = (iso: string) => Date.parse(iso);
const left = scan('2026-12-30T02:54:00+01:00', 'in_transit', 'DP', 'Langenhagen, Germany');
const depot = scan('2026-12-30T07:26:00+01:00', 'in_transit', 'DS');
const van = scan('2026-12-30T08:43:02+01:00', 'out_for_delivery', 'OT');
const accessPoint = scan('2026-12-30T09:01:09+01:00', 'failed_attempt', '5R', 'MUSTERSTADT, Germany');

describe('the day UPS names', () => {
  const today = parcel({ expected_delivery: '2026-12-30' });

  it('is announced from 7:00, before the depot and the van', () => {
    expect(bellNotice(today, [left], time('2026-12-30T06:59:00+01:00'))).toBeNull();
    expect(bellNotice(today, [left], time('2026-12-30T07:00:00+01:00'))).toEqual({
      day: '2026-12-30', title: 'Klingel an: Kabel kommt heute', body: 'UPS nennt heute als Liefertag.',
    });
  });

  it('comes with the depot and the window when UPS gives them', () => {
    expect(bellNotice(parcel({ expected_delivery: '2026-12-30 08:45–11:45' }), [depot, left], time('2026-12-30T07:41:00+01:00'))?.body)
      .toBe('Das Paket liegt im Zustelldepot Depotstadt.\nZwischen 08:45 und 11:45 Uhr.');
  });

  it('goes before the depot scan when it is a later one', () => {
    expect(bellNotice(parcel({ expected_delivery: '2026-12-31' }), [depot], time('2026-12-30T07:41:00+01:00'))).toBeNull();
  });

  it('is over once UPS missed the receiver or takes the parcel to an Access Point', () => {
    expect(bellNotice(today, [accessPoint, van, depot], time('2026-12-30T09:05:00+01:00'))).toBeNull();
    expect(bellNotice(today, [accessPoint], time('2026-12-31T09:05:00+01:00'))).toBeNull();
    expect(bellNotice(today, [scan('2026-12-29T14:13:00+01:00', 'ready_for_pickup', '2Q')], time('2026-12-30T09:05:00+01:00'))).toBeNull();
    expect(bellNotice(parcel({ expected_delivery: '2026-12-30', current_stage: 'delivered' }), [van], time('2026-12-30T09:05:00+01:00'))).toBeNull();
  });

  it('is announced again when a van takes the parcel once more after a miss', () => {
    const second = scan('2026-12-30T13:10:00+01:00', 'out_for_delivery', 'OT');
    expect(bellNotice(today, [second, accessPoint, van, depot], time('2026-12-30T13:11:00+01:00'))).toEqual({
      day: '2026-12-30', title: 'Klingel an: Kabel kommt heute noch einmal',
      body: 'Zweiter Versuch: Das Paket ist wieder im Zustellfahrzeug.', since: '2026-12-30T13:10:00+01:00',
    });
    const held = scan('2026-12-30T13:10:00+01:00', 'out_for_delivery', 'Q9');
    expect(bellNotice(today, [held, accessPoint, van, depot], time('2026-12-30T13:11:00+01:00'))).toBeNull();
  });

  it('is not announced when the parcel goes elsewhere', () => {
    expect(bellNotice(parcel({ expected_delivery: '2026-12-30', carrier_data: { destination_city: 'ANDERSWO' } }), [depot], time('2026-12-30T08:00:00+01:00'))).toBeNull();
  });
});

describe('without a day from UPS', () => {
  it('reads the depot scan of a working day as that day', () => {
    expect(bellNotice(parcel(), [depot], time('2026-12-30T07:41:00+01:00'))?.title).toBe('Klingel an: Kabel kommt wohl heute');
    expect(bellNotice(parcel(), [left], time('2026-12-30T07:41:00+01:00'))).toBeNull();
  });

  it('reads one on a Saturday as Monday', () => {
    const saturday = [scan('2026-12-12T07:36:00+01:00', 'in_transit', 'DS')];
    expect(bellNotice(parcel(), saturday, time('2026-12-12T08:00:00+01:00'))).toBeNull();
    expect(bellNotice(parcel(), saturday, time('2026-12-14T07:00:00+01:00'))?.day).toBe('2026-12-14');
    expect(bellNotice(parcel(), saturday, time('2026-12-15T07:00:00+01:00'))).toBeNull();
  });

  it('expects the second attempt the working day after a missed one', () => {
    const missed = [scan('2026-10-27T13:43:20+01:00', 'failed_attempt', 'KX')];
    expect(bellNotice(parcel({ current_stage: 'failed_attempt' }), missed, time('2026-10-27T15:00:00+01:00'))).toBeNull();
    expect(bellNotice(parcel({ current_stage: 'failed_attempt' }), missed, time('2026-10-28T07:00:00+01:00'))?.body).toBe('UPS versucht es heute noch einmal.');
  });

  it('still says so when the van is the first sign', () => {
    expect(bellNotice(parcel({ label: '', current_stage: 'out_for_delivery' }), [van], time('2026-12-30T08:44:00+01:00'))).toEqual({
      day: '2026-12-30', title: 'Klingel an: UPS-Paket kommt heute', body: 'Das Paket ist schon im Zustellfahrzeug.',
    });
  });
});

describe('the alarm', () => {
  const today = parcel({ expected_delivery: '2026-12-30' });
  const left843 = time('2026-12-30T08:43:12+01:00');

  it('rings when the van leaves, not before', () => {
    expect(bellAlarm(today, [left], time('2026-12-29T20:52:00+01:00'))).toBeNull();
    expect(bellAlarm(today, [depot, left], time('2026-12-30T08:00:00+01:00'))).toBeNull();
    expect(bellAlarm(today, [van, depot, left], left843)).toEqual({ day: '2026-12-30', key: '2026-12-30', title: 'Klingel an: Kabel kommt heute' });
  });

  it('is over once the parcel is missed, delivered or goes elsewhere', () => {
    const now = time('2026-12-30T09:04:00+01:00');
    const missed = scan('2026-12-30T09:01:09+01:00', 'failed_attempt', 'KX');
    expect(bellAlarm(today, [accessPoint, van], now)).toBeNull();
    expect(bellAlarm(today, [missed, van], now)).toBeNull();
    expect(bellAlarm({ ...today, current_stage: 'delivered' }, [van], now)).toBeNull();
    expect(bellAlarm({ ...today, carrier_data: { destination_city: 'ANDERSWO' } }, [van], now)).toBeNull();
  });

  it('is another one for a second round that day', () => {
    const second = scan('2026-12-30T13:10:00+01:00', 'out_for_delivery', 'OT');
    expect(bellAlarm(today, [second, accessPoint, van], time('2026-12-30T13:11:00+01:00')))
      .toEqual({ day: '2026-12-30', key: '2026-12-30 2026-12-30T13:10:00+01:00', title: 'Klingel an: Kabel kommt heute noch einmal' });
  });

  it('goes with the pushes about a UPS parcel, and never holds one up', async () => {
    const payload = { aps: { alert: 'x' }, parcel_id: 'p1' };
    const client = (found: JsonObject[], scans: JsonObject[]) => ({ request: async (path: string) => (path.startsWith('/rest/v1/packages') ? found : scans) }) as never;
    expect(await withBellAlarm(client([today], [van, depot]), payload, 'p1', left843))
      .toEqual({ aps: { alert: 'x', 'mutable-content': 1, 'content-available': 1 }, parcel_id: 'p1', bell: { day: '2026-12-30', key: '2026-12-30', title: 'Klingel an: Kabel kommt heute' } });
    expect(await withBellAlarm(client([today], [depot]), payload, 'p1', left843)).toMatchObject({ bell: {} });
    expect(await withBellAlarm(client([], []), payload, 'p1', left843)).toEqual(payload);
    expect(await withBellAlarm({ request: async () => { throw new Error('away'); } } as never, payload, 'p1', left843)).toEqual(payload);
  });
});

describe('UpsBellService', () => {
  function setup(now: string, fail = false, scans = [depot, left], notices: JsonObject[] = []) {
    const request = vi.fn(async (path: string, options: { method?: string; body?: unknown } = {}) => {
      if (path.startsWith('/rest/v1/packages')) return [parcel({ expected_delivery: '2026-12-30' })];
      if (path.startsWith('/rest/v1/tracking_events')) return scans;
      if (path.startsWith('/rest/v1/native_push_devices')) return [{ id: 'd1', token: 'a' }, { id: 'd2', token: 'b' }];
      if (options.method === 'POST') { notices.push(options.body as JsonObject); return null; }
      return notices;
    });
    const send = vi.fn(async () => { if (fail) throw new Error('APNs away'); });
    const service = new UpsBellService(
      { request, updateNativePushDevice: vi.fn() } as never,
      { send, payload: (title: string, body: string, id: string | null) => ({ title, body, id }), isExpired: () => false } as never,
      () => time(now),
    );
    return { service, send, notices, request };
  }

  it('sends one notice a day to each iPhone, apart from the scans', async () => {
    const { service, send, notices } = setup('2026-12-30T07:41:00+01:00');
    expect(await service.dispatch()).toBe(1);
    expect(await service.dispatch()).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }),
      expect.objectContaining({ id: 'p1', aps: { 'mutable-content': 1, 'content-available': 1 }, bell: {} }), 'bell-p1');
    expect(notices).toEqual([{ package_id: 'p1', day: '2026-12-30', sent_at: '2026-12-30T06:41:00.000Z' }]);
  });

  it('sends a second one that day for a second round, once', async () => {
    const second = scan('2026-12-30T13:10:00+01:00', 'out_for_delivery', 'OT');
    const { service, send } = setup('2026-12-30T13:11:00+01:00', false, [second, accessPoint, van, depot],
      [{ package_id: 'p1', day: '2026-12-30', sent_at: '2026-12-30T06:00:00+00:00' }]);
    expect(await service.dispatch()).toBe(1);
    expect(await service.dispatch()).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('tries again when no iPhone took it', async () => {
    const { service, notices } = setup('2026-12-30T07:41:00+01:00', true);
    expect(await service.dispatch()).toBe(0);
    expect(notices).toEqual([]);
  });

  it('asks nothing at night', async () => {
    const { service, request } = setup('2026-12-30T03:00:00+01:00');
    expect(await service.dispatch()).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });
});
