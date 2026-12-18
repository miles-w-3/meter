import type { z } from "zod";
import type { scheduleSpec } from "../contracts/schemas.ts";

export type Spec = z.infer<typeof scheduleSpec>;
const day = 86400000;

// Encode local fields as UTC numbers only for calendar arithmetic. Probe
// both offsets around transitions and choose the earliest exact match.
function calendar(zone: string) {
  if (!zone || /^[+-]/.test(zone)) throw new Error("Use an IANA time zone such as America/Chicago");
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric",
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  function local(t: number) {
    const p = Object.fromEntries(fmt.formatToParts(t).map(part => [part.type, part.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  }
  function instant(wall: number) {
    const offsets = [wall-day*2, wall, wall+day*2].map(t => local(t)-t);
    const candidates = [...new Set(offsets)].map(offset => wall-offset).sort((a,b) => a-b);
    for (const t of candidates) if (local(t) === wall) return t;
    // In a gap, move to the transition itself (02:30 becomes 03:00).
    let lo = candidates[0], hi = candidates.at(-1)!;
    while (hi-lo > 1000) {
      const mid = lo + Math.floor((hi-lo)/2000)*1000;
      if (local(mid) < wall) lo = mid; else hi = mid;
    }
    return hi;
  }
  return { local, instant };
}

export function nextTime(spec: Spec, after: number, minimum = 5) {
  const { start, repeat, minutes, zone } = spec;
  const iso = start.length === 16 ? start + ":00" : start;
  const wall = Date.parse(iso + "Z");
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0,19) !== iso || wall < 0)
    throw new Error("Use a valid local date and time YYYY-MM-DDTHH:mm");
  const { local, instant } = calendar(zone);
  const first = instant(wall);
  if (repeat === "interval") {
    if (!minutes || minutes < minimum) throw new Error("Minimum interval is " + minimum + " minutes");
    const step = minutes * 60000;
    return first + Math.max(0, Math.floor((after-first)/step)+1)*step;
  }
  if (first > after || repeat === "once") return first;
  if (repeat === "monthly") {
    const anchor = new Date(wall), today = new Date(local(after));
    let month = Math.max(anchor.getUTCMonth(), (today.getUTCFullYear()-anchor.getUTCFullYear())*12 + today.getUTCMonth());
    for (;; month++) {
      const date = new Date(wall);
      const last = new Date(Date.UTC(anchor.getUTCFullYear(), month+1, 0)).getUTCDate();
      date.setUTCMonth(month, Math.min(last, anchor.getUTCDate()));
      const at = instant(date.getTime());
      if (at > after) return at;
    }
  }
  const step = repeat === "weekly" ? day*7 : day;
  let n = Math.max(0, Math.floor((local(after)-wall)/step));
  while (instant(wall+n*step) <= after) n++;
  return instant(wall+n*step);
}

export function display(t: number, zone: string) {
  if (!t) return "—";
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(t) + " " + zone;
}
