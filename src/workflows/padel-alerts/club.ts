// Reading the club's public activities timetable (no login), and working out which watched
// events can be booked right now.
import { padelConfig } from './config.js';

/** One activity card as the site sends it. An event on three courts is three of these. */
export interface RawActivity {
  Actividad: string;
  StrHoraInicio: string;
  StrHoraFin: string;
  Espacio: string;
  PlazasReservadas: number;
  PlazasTotales: number;
  Link: string;
}

interface RawWeek {
  NumeroSemana: number;
  Anyo: number;
  StrFechaInicioSemana: string;
  StrFechaFinSemana: string;
}

export interface CourtPlaces { court: string; free: number; total: number; url: string }

/** Every court of one activity at one date and time. This is what one email is about. */
export interface PadelEvent {
  key: string;
  name: string;
  /** YYYY-MM-DD */
  date: string;
  start: string;
  end: string;
  free: number;
  courts: CourtPlaces[];
}

export interface Timetable { activities: RawActivity[]; weeksRead: number; errors: string[] }

/** DD/MM/YYYY or DD-MM-YYYY to YYYY-MM-DD. */
export function isoDate(s: string): string {
  const m = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  if (!m) throw new Error(`unexpected date from the club site: "${s}"`);
  return `${m[3]}-${m[2]}-${m[1]}`;
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The date and time in London, whatever time zone this machine is in. */
export function londonNow(now: Date): { date: string; time: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export const normaliseName = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

async function post(fetchFn: typeof fetch, path: string, body: unknown): Promise<unknown[]> {
  const res = await fetchFn(`${padelConfig.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': 'local-jobs padel-alerts (personal availability check)',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(padelConfig.requestTimeoutMs),
  });
  if (!res.ok) throw new Error(`${path} answered HTTP ${res.status}`);
  const d = ((await res.json()) as { d?: unknown }).d;
  if (!Array.isArray(d)) throw new Error(`${path} did not return a list, so the site may have changed`);
  return d;
}

function checkActivity(a: RawActivity): RawActivity {
  const ok = typeof a.Actividad === 'string' && typeof a.Link === 'string'
    && /^\d{2}:\d{2}$/.test(a.StrHoraInicio) && /^\d{2}:\d{2}$/.test(a.StrHoraFin)
    && Number.isFinite(a.PlazasReservadas) && Number.isFinite(a.PlazasTotales);
  if (!ok) throw new Error('an activity is missing its name, time, places or link, so the site may have changed');
  return a;
}

/**
 * Read every published week that can hold a bookable session, one request at a time. A week that
 * cannot be read is reported in `errors` and the others are still used.
 */
export async function readTimetable(now: Date, fetchFn: typeof fetch = fetch): Promise<Timetable> {
  const today = londonNow(now).date;
  const lastDate = addDays(today, padelConfig.onSaleDaysAhead);
  const weeks = ((await post(fetchFn, '/ActBooking/srvc.aspx/ObtenerSemanas', {})) as RawWeek[])
    .filter((w) => isoDate(w.StrFechaFinSemana) >= today && isoDate(w.StrFechaInicioSemana) <= lastDate);
  if (weeks.length === 0) throw new Error('the club site listed no current weeks, so it may have changed');

  const out: Timetable = { activities: [], weeksRead: 0, errors: [] };
  for (const w of weeks) {
    try {
      const list = (await post(fetchFn, '/ActBooking/srvc.aspx/ObtenerCuadroActividadesSemanal', {
        idCentro: padelConfig.centreId, idGrupoActividad: '0', idActividad: '0',
        'tiraSemanaAño': `${w.NumeroSemana},${w.Anyo}`,
      })) as RawActivity[];
      out.activities.push(...list.map(checkActivity));
      out.weeksRead++;
    } catch (e) {
      out.errors.push(`week from ${w.StrFechaInicioSemana}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

/**
 * Places show as free on the timetable before they go on sale, so "free" alone is not enough:
 * a session can be booked from 08:00 London time, 41 days before its date, until it starts.
 */
export function isBookable(date: string, start: string, now: Date): boolean {
  const t = londonNow(now);
  const onSaleDate = addDays(date, -padelConfig.onSaleDaysAhead);
  const onSale = t.date > onSaleDate || (t.date === onSaleDate && t.time >= padelConfig.onSaleTime);
  const started = t.date > date || (t.date === date && t.time >= start);
  return onSale && !started;
}

/** The watched events, courts grouped together, in date order. */
export function groupEvents(activities: RawActivity[], watched: readonly string[]): PadelEvent[] {
  const names = new Set(watched.map(normaliseName));
  const events = new Map<string, PadelEvent>();
  for (const a of activities) {
    const id = normaliseName(a.Actividad);
    if (!names.has(id)) continue;
    const url = new URL(a.Link, padelConfig.baseUrl);
    url.searchParams.delete('return_url');
    const date = isoDate(url.searchParams.get('d') ?? '');
    const key = `${date}|${a.StrHoraInicio}|${id}`;
    const ev: PadelEvent = events.get(key)
      ?? { key, name: a.Actividad.trim(), date, start: a.StrHoraInicio, end: a.StrHoraFin, free: 0, courts: [] };
    const free = Math.max(0, a.PlazasTotales - a.PlazasReservadas);
    ev.free += free;
    // "Court 7: Some Sponsor" is just Court 7.
    ev.courts.push({ court: (a.Espacio ?? '').split(':')[0].trim() || 'Court not given', free, total: a.PlazasTotales, url: url.href });
    events.set(key, ev);
  }
  for (const ev of events.values()) ev.courts.sort((x, y) => x.court.localeCompare(y.court));
  return [...events.values()].sort((x, y) => x.key.localeCompare(y.key));
}
