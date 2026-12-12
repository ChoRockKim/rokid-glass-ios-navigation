// 경로 고르기 카드에 첫 탑승지 실시간 도착을 붙인다 (폰·안경 카드의 "146번 3분·9분").
// choose 를 보내기 직전에 경로들의 첫 탑승 정류장·역을 한꺼번에 조회한다.
// - 길안내 중 실시간과 같은 ArrivalProvider 를 쓴다 (버스는 busGet 을 거쳐 하루 한도(QuotaError)를 지키고,
//   boardPoint → arsId 도 안내 때와 같은 방식·같은 기억을 쓴다)
// - 같은 정류장·역은 한 번만 부르고, 정류장별로 잠깐 기억한다 (버스 BUS_POLL_MS = 1분, 지하철 POLL_MS)
// - 전체 대기는 최대 CARD_LIVE_TIMEOUT_MS. 늦거나 실패한 카드는 live 없이 보낸다 (choose 가 늦어지거나 실패하면 안 됨)
import type { TransitRoute } from "./kakao.js";
import type { Arrival, RideInfo } from "./guide.js";
import { BUS_POLL_MS, POLL_MS, stationName, type ArrivalProvider } from "./realtime.js";
import { rideStep, type CardLive, type RouteCard } from "./transit.js";

export const CARD_LIVE_TIMEOUT_MS = 3000;
/** 노선마다 가까운 도착 몇 개까지 */
const PER_LINE = 2;

type Entry = { at: number; job: Promise<Arrival[]>; done: boolean };
const cache = new Map<string, Entry>();

/** 테스트용 */
export function resetCardLiveCache() {
  cache.clear();
}

/** 같은 정류장·역이면 같은 키. 버스는 탑승 좌표까지(같은 이름의 길 건너 정류장 구분), 지하철은 역 이름 */
function stopKey(r: RideInfo): string {
  if (r.kind === "subway") return `subway:${stationName(r.board)}`;
  const p = r.boardPoint ? `${r.boardPoint[0].toFixed(5)},${r.boardPoint[1].toFixed(5)}` : "";
  return `bus:${r.board}:${p}`;
}

/** 정류장의 모든 도착 (내 노선 거르기는 카드마다 따로). 기억한 게 있으면 그대로 */
function arrivalsAt(r: RideInfo, provider: ArrivalProvider, now: number): Entry {
  const key = stopKey(r);
  const ttl = r.kind === "bus" ? BUS_POLL_MS : POLL_MS;
  const hit = cache.get(key);
  if (hit && (!hit.done || now - hit.at < ttl)) return hit;
  // 노선·방향을 비워 정류장 전체를 받는다 (같은 정류장을 다른 노선으로 타는 카드가 있어도 한 번만 부르게)
  const job = provider.fetch({ ...r, lines: [], stops: [r.board] });
  const e: Entry = { at: now, job, done: false };
  cache.set(key, e);
  job.then(
    () => {
      e.done = true;
      e.at = Date.now();
    },
    () => {
      if (cache.get(key) === e) cache.delete(key); // 실패는 기억하지 않음
    },
  );
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return e;
}

/** 이 구간에서 탈 수 있는 노선·방향인지 (realtime.ts 의 mine 판단과 같은 기준) */
function mine(r: RideInfo, a: Arrival): boolean {
  if (r.kind === "bus") return r.lines.map((l) => l.replace(/번$/, "")).includes(a.line);
  const lineOk = !r.lines.length || r.lines.some((l) => a.line && l.includes(a.line.replace("선", "")));
  const next = r.stops[1] ? stationName(r.stops[1]) : null;
  const dirOk = !next || !a.direction || a.direction.includes(`${next}방면`);
  return lineOk && dirOk;
}

const textOf = (sec: number | null, msg: string) =>
  sec === null ? msg.replace(/\[.*?\]/g, "").trim() || msg : sec <= 60 ? "곧 도착" : `${Math.ceil(sec / 60)}분`;

/**
 * 내 노선만, 노선마다 가까운 순 PER_LINE 개. 빨리 오는 노선부터.
 * ageSec = 받아 온 뒤 지난 초 (기억한 값을 다시 쓸 때). etaSec·text 를 보내는 시각 기준으로 맞춘다 (nearby.ts busBoard 와 같은 방식).
 * 폰과 서버 시계가 어긋날 수 있어 클라이언트는 liveAt 없이 받은 시각부터 etaSec 로 카운트다운한다
 */
export function liveFor(r: RideInfo, arrivals: Arrival[], ageSec = 0): CardLive[] {
  const by = new Map<string, CardLive[]>();
  const rows = arrivals.filter((x) => mine(r, x)).map((a) => ({ a, sec: a.etaSec === null ? null : Math.max(0, a.etaSec - ageSec) }));
  for (const { a, sec } of rows.sort((x, y) => (x.sec ?? 1e9) - (y.sec ?? 1e9))) {
    const g = by.get(a.line) ?? [];
    if (g.length < PER_LINE) g.push({ line: a.line, etaSec: sec, text: textOf(sec, a.message) });
    by.set(a.line, g);
  }
  // Map 은 넣은 순서 = 각 노선의 첫 도착이 빠른 순서
  return [...by.values()].flat();
}

/**
 * routes[i] 의 카드 cards[i] 첫 탑승 구간에 live·liveAt 을 붙인 새 카드들.
 * 키가 없으면(providers 비었음) 부르지 않고 그대로. 절대 throw 하지 않는다
 */
export async function withCardLive(
  routes: TransitRoute[],
  cards: RouteCard[],
  providers: ArrivalProvider[],
  opts: { timeoutMs?: number; log?: (m: string) => void } = {},
): Promise<RouteCard[]> {
  if (!providers.length) return cards;
  const timeoutMs = opts.timeoutMs ?? CARD_LIVE_TIMEOUT_MS;
  const started = Date.now();
  try {
    const wants = routes.map((route, i) => {
      const li = route.legs.findIndex((l) => l.kind !== "WALKING");
      const ride = li >= 0 ? rideStep(route.legs[li]!).ride : undefined;
      const provider = ride && providers.find((p) => p.supports(ride));
      if (!ride || !provider || !cards[i]?.legs[li]) return null;
      return { i, li, ride, entry: arrivalsAt(ride, provider, started) };
    });
    const entries = [...new Set(wants.flatMap((w) => (w ? [w.entry] : [])))];
    const results = new Map<Entry, Arrival[]>();
    const settled = Promise.allSettled(
      entries.map((e) =>
        e.job.then(
          (list) => void results.set(e, list),
          (err) => opts.log?.(`card live 실패: ${err instanceof Error ? err.message : String(err)}`),
        ),
      ),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      settled.then(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    const out = cards.map((c) => ({ ...c, legs: [...c.legs] }));
    let n = 0;
    for (const w of wants) {
      const list = w && results.get(w.entry);
      if (!w || !list) continue;
      // 보내는 시각 기준으로 (기억한 값이면 지난 만큼 뺀다)
      const live = liveFor(w.ride, list, Math.max(0, Math.floor((Date.now() - w.entry.at) / 1000)));
      if (!live.length) continue;
      out[w.i]!.legs[w.li] = { ...out[w.i]!.legs[w.li]!, live, liveAt: w.entry.at };
      n++;
    }
    opts.log?.(`card live: ${n}/${cards.length}장, 정류장 ${entries.length}곳, ${Date.now() - started}ms${timedOut ? " (시간 초과)" : ""}`);
    return out;
  } catch (e) {
    opts.log?.(`card live 건너뜀: ${e instanceof Error ? e.message : String(e)}`);
    return cards;
  }
}
