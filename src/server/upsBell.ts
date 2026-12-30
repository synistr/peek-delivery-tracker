import 'server-only';

import { DateTime } from 'luxon';
import { errorType, inBackgroundScope, logOperationalEvent } from './observability';
import type { NativePushNotificationService } from './push';
import type { SupabaseServiceClient } from './supabase';
import { isRecord, type JsonObject } from './types';

/*
 * fkeil: "Klingel an", one push on the morning a UPS parcel comes. UPS scans a parcel "Wird heute
 * zugestellt" only when the van leaves, 15 to 20 minutes before the bell for some, too late to
 * switch the doorbell on. It knows the day before that: it names it (expected_delivery), and scans
 * the parcel at the depot that delivers it (activity code DS, UPS's destination scan) one to five
 * hours ahead. Sent from 7:00 on, once per parcel and day (table ups_bell_notices), beside the pushes
 * of the scans, which stay; once more when the van takes it again the day it was missed. The push
 * that says the van left also makes the app ring an alarm (`bell`). Written by
 * ~/peek/fork.sh on the server, not part of upstream.
 */

const ZONE = 'Europe/Berlin';
/** The city parcels come to (UPS_HOME_CITY); one going elsewhere is a return, whose bell rings there. */
const homeCity = () => (process.env.UPS_HOME_CITY ?? '').trim().toUpperCase();
const FROM_HOUR = 7;
const UNTIL_HOUR = 21;
/** A destination scan from this hour on is for the next working day's round. */
const NEXT_ROUND_HOUR = 14;
const EVERY_MS = 30_000;

/** `since`: the scan of a second round that day, which a notice from before it doesn't cover. */
export interface BellNotice { day: string; title: string; body: string; since?: string }

const string = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const code = (scan: JsonObject): string => (isRecord(scan.raw_data) ? string(scan.raw_data.provider_code) : '');
const at = (scan: JsonObject): DateTime => DateTime.fromISO(string(scan.occurred_at), { zone: ZONE });

/** The first day from this one on that UPS delivers on without saying so: Monday to Friday. */
function workingDay(day: DateTime): string | null {
  return (day.weekday > 5 ? day.plus({ days: 8 - day.weekday }) : day).toISODate();
}

/** The day a scan points to where UPS names none. */
function roundOf(scan: JsonObject): string | null {
  const time = at(scan);
  const sameDay = scan.stage !== 'failed_attempt' && time.hour < NEXT_ROUND_HOUR;
  return workingDay(sameDay ? time : time.plus({ days: 1 }));
}

/** The alarm the app rings at once. One a day; another key is another one: a second round the same day. */
export interface BellAlarm { day: string; key: string; title: string }

interface Round { day: string; named: RegExpExecArray | null; onVan: boolean; missed: boolean; again?: JsonObject }

/** The next round that brings the parcel, today's or a later one, from its scans, newest first. */
function nextRound(parcel: JsonObject, scans: JsonObject[], now: number): Round | null {
  const today = DateTime.fromMillis(now, { zone: ZONE }).toISODate()!;
  if (['delivered', 'returned', 'ready_for_pickup'].includes(string(parcel.current_stage))) return null;
  const city = isRecord(parcel.carrier_data) ? string(parcel.carrier_data.destination_city).toUpperCase() : '';
  const home = homeCity();
  if (home && city && city !== home) return null;
  // At the Access Point or on its way there (5R) nobody rings any more, and missed today not before the
  // next round, unless a van takes it again after that (UPS's own scan of it, not wording read as one).
  if (scans.some((scan) => scan.stage === 'ready_for_pickup')) return null;
  const missed = scans.find((scan) => scan.stage === 'failed_attempt');
  const missedToday = missed !== undefined && at(missed).toISODate() === today;
  const van = missed && scans.find((scan) => ['OT', 'OF'].includes(code(scan)) && at(scan) > at(missed));
  if (missed && !van && code(missed) === '5R') return null;

  const over = missedToday && !van;
  const onVan = !over && scans.some((scan) => scan.stage === 'out_for_delivery' && at(scan).toISODate() === today);
  const date = /^(\d{4}-\d{2}-\d{2})(?:[ T]+(\d{2}:\d{2})[–-](\d{2}:\d{2}))?/.exec(string(parcel.expected_delivery));
  const named = date && (over ? date[1]! > today : date[1]! >= today) ? date : null;
  const scan = scans.find((entry) => code(entry) === 'DS' || entry.stage === 'failed_attempt');
  const day = onVan ? today : named ? named[1]! : scan ? roundOf(scan) : null;
  if (!day || day < today) return null;
  return { day, named, onVan, missed: missed !== undefined, ...(missedToday && van ? { again: van } : {}) };
}

function titleOf(parcel: JsonObject, round: Round): string {
  const when = round.again ? 'heute noch einmal' : round.named || round.onVan ? 'heute' : 'wohl heute';
  return `Klingel an: ${string(parcel.label) || 'UPS-Paket'} kommt ${when}`;
}

function alarmOf(parcel: JsonObject, round: Round): BellAlarm {
  const since = string(round.again?.occurred_at);
  return { day: round.day, key: since ? `${round.day} ${since}` : round.day, title: titleOf(parcel, round) };
}

/** The alarm while the parcel is on the van today, from UPS's "Wird heute zugestellt" on; null before and after. */
export function bellAlarm(parcel: JsonObject, scans: JsonObject[], now: number): BellAlarm | null {
  const round = nextRound(parcel, scans, now);
  return round?.onVan ? alarmOf(parcel, round) : null;
}

/** The notice due for a parcel now; null when it doesn't come today. */
export function bellNotice(parcel: JsonObject, scans: JsonObject[], now: number): BellNotice | null {
  const local = DateTime.fromMillis(now, { zone: ZONE });
  if (local.hour < FROM_HOUR || local.hour >= UNTIL_HOUR) return null;
  const round = nextRound(parcel, scans, now);
  if (!round || round.day !== local.toISODate()) return null;

  const newest = scans[0];
  const depot = newest && code(newest) === 'DS' ? string(newest.location).split(',')[0]! : '';
  const where = round.again ? 'Zweiter Versuch: Das Paket ist wieder im Zustellfahrzeug.'
    : round.onVan ? 'Das Paket ist schon im Zustellfahrzeug.'
      : round.missed ? 'UPS versucht es heute noch einmal.'
        : depot ? `Das Paket liegt im Zustelldepot ${depot}.`
          : 'UPS nennt heute als Liefertag.';
  const window = round.named?.[1] === round.day && round.named[2] ? `Zwischen ${round.named[2]} und ${round.named[3]} Uhr.` : '';
  return {
    day: round.day,
    title: titleOf(parcel, round),
    body: [where, window].filter(Boolean).join('\n'),
    ...(round.again ? { since: string(round.again.occurred_at) } : {}),
  };
}

type Requests = Pick<SupabaseServiceClient, 'request'>;

async function scansOf(client: Requests, id: string): Promise<JsonObject[]> {
  return rows(await client.request(`/rest/v1/tracking_events?${new URLSearchParams({
    select: 'stage,location,occurred_at,raw_data', package_id: `eq.${id}`, stage: 'neq.pending', order: 'occurred_at.desc', limit: '100',
  })}`));
}

/**
 * The app rings the alarm, or stops it; {} means none. Its notification extension does (mutable-content),
 * also when the app was swiped away, and the app itself (content-available).
 */
function withAlarm(payload: JsonObject, alarm: BellAlarm | null): JsonObject {
  return { ...payload, aps: { ...(isRecord(payload.aps) ? payload.aps : {}), 'mutable-content': 1, 'content-available': 1 }, bell: alarm ?? {} };
}

/**
 * A scan's push with the parcel's alarm. As it was for other carriers, or when the database is away:
 * the push matters more.
 */
export async function withBellAlarm(client: Requests, payload: JsonObject, packageId: string, now = Date.now()): Promise<JsonObject> {
  try {
    const parcel = rows(await client.request(`/rest/v1/packages?${new URLSearchParams({
      select: 'label,current_stage,expected_delivery,carrier_data', id: `eq.${packageId}`, carrier: 'eq.ups',
    })}`))[0];
    return parcel ? withAlarm(payload, bellAlarm(parcel, await scansOf(client, packageId), now)) : payload;
  } catch (error) {
    logOperationalEvent('ups_bell_alarm_failed', { package_id: packageId, error_type: errorType(error) }, 'error');
    return payload;
  }
}

const rows = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isRecord) : []);

export class UpsBellService {
  constructor(
    readonly client: Pick<SupabaseServiceClient, 'request' | 'updateNativePushDevice'>,
    readonly native: Pick<NativePushNotificationService, 'send' | 'payload' | 'isExpired'>,
    readonly now: () => number = Date.now,
  ) {}

  /** Sends the notices due now; returns how many parcels got one. */
  async dispatch(): Promise<number> {
    const { hour } = DateTime.fromMillis(this.now(), { zone: ZONE });
    if (hour < FROM_HOUR || hour >= UNTIL_HOUR) return 0;
    const parcels = rows(await this.client.request(`/rest/v1/packages?${new URLSearchParams({
      select: 'id,user_id,label,current_stage,expected_delivery,carrier_data',
      carrier: 'eq.ups', archived_at: 'is.null', one_off: 'is.false', notifications_muted: 'is.false',
      current_stage: 'not.in.(delivered,returned,ready_for_pickup)',
    })}`));
    let sent = 0;
    for (const parcel of parcels) {
      const id = string(parcel.id);
      const scans = await scansOf(this.client, id);
      const notice = bellNotice(parcel, scans, this.now());
      if (!notice) continue;
      const before = rows(await this.client.request(`/rest/v1/ups_bell_notices?${new URLSearchParams({
        select: 'sent_at', package_id: `eq.${id}`, day: `eq.${notice.day}`,
      })}`));
      const covered = before.some((row) => !notice.since || Date.parse(string(row.sent_at)) >= Date.parse(notice.since));
      if (covered || !await this.send(parcel, notice, bellAlarm(parcel, scans, this.now()))) continue;
      await this.client.request('/rest/v1/ups_bell_notices', {
        method: 'POST', body: { package_id: id, day: notice.day, sent_at: new Date(this.now()).toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal',
      });
      logOperationalEvent('ups_bell_notice_sent', { package_id: id, day: notice.day });
      sent += 1;
    }
    return sent;
  }

  /** To each iPhone; whether one took it. If none did, the next run tries again. */
  private async send(parcel: JsonObject, notice: BellNotice, alarm: BellAlarm | null): Promise<boolean> {
    const id = string(parcel.id);
    const devices = rows(await this.client.request(`/rest/v1/native_push_devices?${new URLSearchParams({
      select: 'id,token,environment', user_id: `eq.${string(parcel.user_id)}`, disabled_at: 'is.null',
    })}`));
    let taken = false;
    for (const device of devices) {
      try {
        // A collapse id of its own: the parcel's next scan replaces the last scan's push, not this one.
        await this.native.send(device, withAlarm(this.native.payload(notice.title, notice.body, id), alarm), `bell-${id}`);
        taken = true;
      } catch (error) {
        logOperationalEvent('ups_bell_notice_failed', { package_id: id, error_type: errorType(error) }, 'error');
        if (this.native.isExpired(error)) {
          await this.client.updateNativePushDevice(string(device.id), { disabled_at: new Date().toISOString(), last_error: 'APNs device token expired' });
        }
      }
    }
    return taken;
  }
}

/** Looks every 30 seconds, beside the parcel checks. */
export class UpsBellWorker {
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(readonly service: UpsBellService | null) {}

  start(): void {
    if (this.#timer || !this.service) return;
    this.#timer = setInterval(() => { void inBackgroundScope('ups-bell', () => this.run()); }, EVERY_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  private async run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.service!.dispatch();
    } catch (error) {
      logOperationalEvent('ups_bell_notice_failed', { error_type: errorType(error) }, 'error');
    } finally {
      this.#running = false;
    }
  }
}
