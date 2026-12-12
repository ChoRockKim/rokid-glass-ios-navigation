// 경로 카드의 경로선(path, walkBefore/walkAfter): 줄이기·점 수 상한·크기, 앞뒤 도보가 실제 안내와 같은지,
// /transit 응답과 안경 choose 메시지 양쪽에 붙는지 (가짜 카카오 서버)
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { LonLat, TransitRoute } from "./kakao.js";

// 2026-11-04 실제 카카오 대중교통 응답 중 1개 (외대앞 → 1호선 → 제기동 → 도보 → 421번 → 성동구청). 앞뒤 도보는 없다
const raw = JSON.parse(readFileSync(new URL("./fixtures/kakao-transit-sample.json", import.meta.url), "utf8"));
// 후보가 둘이어야 안경에서 고른다: 같은 경로를 시간만 바꿔 하나 더
const twoRoutes = { ...raw, routes: [raw.routes[0], { ...raw.routes[0], properties: { ...raw.routes[0].properties, totalTime: raw.routes[0].properties.totalTime + 300 } }] };
const firstPoint: LonLat = raw.routes[0].steps[0].path.points[0];
const lastSteps = raw.routes[0].steps;
const lastPoint: LonLat = lastSteps[lastSteps.length - 1].path.points.at(-1);
// 출발지: 첫 탑승역에서 남쪽 약 220m. 도착지: 마지막 하차 정류장에서 북쪽 약 220m
const origin = { lon: firstPoint[0], lat: firstPoint[1] - 0.002 };
const dest = { lon: lastPoint[0], lat: lastPoint[1] + 0.002 };

let srv: Server;
let walkHits = 0;
let walkDelayMs = 0;
let walkFail = false;
before(async () => {
  srv = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    res.setHeader("content-type", "application/json");
    if (u.pathname.endsWith("keyword.json"))
      return res.end(JSON.stringify({ documents: [{ place_name: "성동구청 앞", address_name: "서울 성동구", x: String(dest.lon), y: String(dest.lat), distance: "5000" }] }));
    if (u.pathname.endsWith("publictraffic")) return res.end(JSON.stringify(twoRoutes));
    if (u.pathname.endsWith("walk")) {
      walkHits++;
      if (walkFail) return res.writeHead(500).end("{}");
      const sx = Number(u.searchParams.get("start_x"));
      const sy = Number(u.searchParams.get("start_y"));
      const ex = Number(u.searchParams.get("end_x"));
      const ey = Number(u.searchParams.get("end_y"));
      // 곧은 길 위 점 60개 + 가운데 꺾임 (줄이면 3점)
      const pts: LonLat[] = [];
      for (let i = 0; i <= 30; i++) pts.push([sx + ((ex - sx) * i) / 30 + 0.0003 * (i / 30), sy + ((ey - sy) * i) / 60]);
      for (let i = 1; i <= 30; i++) pts.push([ex + 0.0003 * (1 - i / 30), sy + (ey - sy) / 2 + ((ey - sy) * i) / 60]);
      const body = { status: "OK", route: { properties: { totalDistance: 230, totalTime: 200 }, legs: [{ steps: [{ path: { points: pts }, properties: { distance: 230, guidance: "탑승지까지 230m 이동", time: 200, x: sx, y: sy } }] }] } };
      setTimeout(() => res.end(JSON.stringify(body)), walkDelayMs);
      return;
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, r));
  process.env.KAKAO_BASE = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(() => srv.close());
beforeEach(async () => {
  walkHits = 0;
  walkDelayMs = 0;
  walkFail = false;
  (await import("./transit.js")).resetWalkMemo();
});

test("simplifyPath: 곧은 길의 점은 빼고 4m 넘게 굽은 점은 남긴다", async () => {
  const { simplifyPath } = await import("./transit.js");
  const straight: LonLat[] = Array.from({ length: 50 }, (_, i) => [127 + i * 0.0001, 37.5]);
  assert.deepEqual(simplifyPath(straight, 4), [straight[0], straight[49]]);
  // 가운데가 북쪽으로 약 11m (0.0001°) 휜 점은 남고, 2m 휜 점은 빠진다
  const bent: LonLat[] = [[127, 37.5], [127.001, 37.5001], [127.002, 37.5]];
  assert.equal(simplifyPath(bent, 4).length, 3);
  const slight: LonLat[] = [[127, 37.5], [127.001, 37.50002], [127.002, 37.5]];
  assert.equal(simplifyPath(slight, 4).length, 2);
});

test("routeCard: 구간마다 path (소수 5자리, 양끝 유지), 기존 필드는 그대로", async () => {
  const { parseTransit } = await import("./kakao.js");
  const { routeCard } = await import("./transit.js");
  const r = parseTransit(raw).routes[0]!;
  const card = routeCard(r);
  assert.equal(card.legs.length, r.legs.length);
  card.legs.forEach((leg, i) => {
    const pts = r.legs[i]!.points;
    assert.ok(leg.path && leg.path.length >= 2 && leg.path.length <= pts.length);
    for (const p of leg.path) for (const v of p) assert.equal(v, Math.round(v * 1e5) / 1e5);
    const q = (p: LonLat) => [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5];
    assert.deepEqual(leg.path[0], q(pts[0]!));
    assert.deepEqual(leg.path.at(-1), q(pts.at(-1)!));
  });
  // 앞뒤 도보를 안 구했으면 없음
  assert.equal(card.walkBefore, undefined);
  assert.equal(card.walkAfter, undefined);
  // path 를 빼면 예전 카드와 같다 (예전 클라이언트용 필드·순서 그대로)
  const old = { ...card, legs: card.legs.map(({ path: _p, ...l }) => l) };
  assert.deepEqual(Object.keys(old), ["minutes", "transfers", "fare", "walkMinutes", "legs"]);
  assert.deepEqual(old.legs[0], { kind: "subway", minutes: old.legs[0]!.minutes, label: r.legs[0]!.lines[0], board: r.legs[0]!.stops[0] });
});

test("점 수 상한: 아주 촘촘한 경로도 카드 하나 400점 이하, 카드 5장 JSON 수십 KB 이하", async () => {
  const { routeCard, CARD_MAX_POINTS } = await import("./transit.js");
  // 구불구불한 경로 (점 3000개, 약 10m 간격, 좌우 약 180m 로 굽이침) 3구간 × 5장. 4m 로 줄여도 400점이 넘는다
  const wiggly = (lon0: number): LonLat[] => Array.from({ length: 3000 }, (_, i) => [lon0 + 0.002 * Math.sin(i / 20), 37.5 + i * 0.00009]);
  const leg = (kind: "BUS" | "SUBWAY" | "WALKING", lon0: number) => ({ kind, guidance: "", distance: 30000, time: 1800, stops: ["a", "b"], lines: ["1"], points: wiggly(lon0) });
  const routes: TransitRoute[] = Array.from({ length: 5 }, (_, k) => ({
    type: "BUS", totalDistance: 90000, totalTime: 5400, transfers: 1, fare: 1500, legs: [leg("WALKING", 127 + k * 0.01), leg("BUS", 127.1 + k * 0.01), leg("SUBWAY", 127.2 + k * 0.01)],
  }));
  const { compactPaths } = await import("./transit.js");
  assert.ok(compactPaths(routes[0]!.legs.map((l) => l.points), Infinity).flat().length > CARD_MAX_POINTS, "4m 만으로는 상한을 넘는 경로");
  const cards = routes.map((r) => routeCard(r));
  for (const c of cards) {
    const n = c.legs.reduce((t, l) => t + (l.path?.length ?? 0), 0);
    assert.ok(n <= CARD_MAX_POINTS && n > CARD_MAX_POINTS / 4, `points=${n}`); // 상한 안, 너무 뭉개지지는 않게
  }
  const bytes = Buffer.byteLength(JSON.stringify(cards));
  assert.ok(bytes < 60_000, `bytes=${bytes}`);
  // 보통 경로 (실제 응답 fixture) 는 훨씬 작다
  const { parseTransit } = await import("./kakao.js");
  const real = Array.from({ length: 5 }, () => routeCard(parseTransit(raw).routes[0]!));
  assert.ok(Buffer.byteLength(JSON.stringify(real)) < 15_000);
});

test("앞뒤 도보: 카드의 walkBefore/walkAfter 는 고른 뒤 안내가 쓰는 도보와 같은 선, 카카오 도보는 한 번만", async () => {
  const { parseTransit } = await import("./kakao.js");
  const { routeCardsFor, buildTransitGuide } = await import("./transit.js");
  const plan = { from: { name: "출발", address: "", x: origin.lon, y: origin.lat }, to: { name: "도착", address: "", x: dest.lon, y: dest.lat }, options: parseTransit(raw).routes };
  const [card] = await routeCardsFor(plan, "k");
  assert.equal(walkHits, 2); // 앞 1 + 뒤 1
  assert.ok(card!.walkBefore && card!.walkAfter);
  assert.equal(card!.walkBefore.length, 3); // 곧은 점은 빠지고 꺾임만
  assert.deepEqual([card!.walkBeforeMin, card!.walkBeforeM, card!.walkAfterMin, card!.walkAfterM], [3, 230, 3, 230]); // 가짜 카카오 도보: 200초, 230m
  const { guide } = await buildTransitGuide(plan, plan.options[0]!, "k");
  assert.equal(walkHits, 2, "기억한 도보를 그대로 씀");
  const q = (p: LonLat) => [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5];
  const head = guide[0]!.points;
  const tail = guide.at(-1)!.points;
  assert.deepEqual(card!.walkBefore[0], q(head[0]!));
  assert.deepEqual(card!.walkBefore.at(-1), q(head.at(-1)!));
  assert.deepEqual(card!.walkAfter.at(-1), q(tail.at(-1)!));
  // 카드 순서 = 안내 순서: walkBefore 끝 = 첫 탑승 구간 시작 (카카오 응답), 마지막 구간 끝 = walkAfter 시작
  assert.deepEqual(card!.walkBefore.at(-1), card!.legs[0]!.path![0]);
  assert.deepEqual(card!.legs.at(-1)!.path!.at(-1), card!.walkAfter[0]);
});

test("앞뒤 도보가 늦으면 그 선만 빼고 timeoutMs 안에", async () => {
  const { parseTransit } = await import("./kakao.js");
  const { routeCardsFor } = await import("./transit.js");
  walkDelayMs = 1000;
  const plan = { from: { name: "출발", address: "", x: origin.lon, y: origin.lat }, to: { name: "도착", address: "", x: dest.lon, y: dest.lat }, options: parseTransit(raw).routes };
  const t0 = Date.now();
  const [card] = await routeCardsFor(plan, "k", { timeoutMs: 150 });
  assert.ok(Date.now() - t0 < 800);
  assert.equal(card!.walkBefore, undefined);
  assert.ok(card!.legs.every((l) => l.path && l.path.length >= 2)); // 카카오 대중교통 구간 선은 그대로
  await new Promise((r) => setTimeout(r, 1100)); // 늦은 응답 정리
});

test("/transit 응답과 안경 choose 메시지 양쪽에 경로선", async () => {
  const { createApi } = await import("./api.js");
  const { Navigator } = await import("./navigation.js");
  const { Chooser } = await import("./chooser.js");
  type Msg = { type: string; id?: number; routes?: { legs: { path?: unknown[] }[]; walkBefore?: unknown[]; walkAfter?: unknown[] }[] };
  const chooser = new Chooser(5_000);
  const got: Msg[] = [];
  let resolveChoose!: (m: Msg) => void;
  const chose = new Promise<Msg>((r) => (resolveChoose = r));
  chooser.attach((m) => {
    got.push(m as Msg);
    if (m.type === "choose") resolveChoose(m as Msg);
  });
  const api = createApi({ nav: new Navigator(), apiToken: "a", kakaoKey: "k", log: () => {}, chooser });
  const http = createServer((q, r) => void api(q, r));
  await new Promise<void>((r) => http.listen(0, r));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/transit?token=a`;
  const res = (await (await fetch(url, { method: "POST", body: JSON.stringify({ to: "성동구청", lat: origin.lat, lon: origin.lon }) })).json()) as Msg & { choosing?: boolean; options?: string[] };
  assert.equal(res.choosing, true);
  assert.deepEqual(res.options, ["① 안경에서 고르는 중"]); // 예전 단축어용 그대로
  const m = await chose;
  for (const routes of [res.routes!, m.routes!]) {
    assert.equal(routes.length, 2);
    for (const c of routes) {
      assert.ok(c.legs.every((l) => Array.isArray(l.path) && l.path.length >= 2));
      assert.ok(c.walkBefore && c.walkAfter);
    }
  }
  // 두 곳이 같은 카드 (choose 쪽은 실시간이 붙을 수 있지만 여기선 키가 없어 없음)
  assert.deepEqual(m.routes, res.routes);
  chooser.answer(m.id!, -1); // 취소
  http.close();
});

test("앞뒤 도보 시간·거리: 있음 / 앞만 / 뒤만 / 없음, minutes·walkMinutes 는 그대로, cleanCard 뒤에도 남는다", async () => {
  const { parseTransit } = await import("./kakao.js");
  const { routeCard } = await import("./transit.js");
  const { cleanCard } = await import("./wire.js");
  const r = parseTransit(raw).routes[0]!;
  const walk = (time: number, distance: number, pts: LonLat[]) => ({ totalTime: time, totalDistance: distance, steps: [{ guidance: "", distance, time, x: pts[0]![0], y: pts[0]![1], points: pts }] });
  const before = walk(200, 230.4, [[origin.lon, origin.lat], firstPoint]);
  const after = walk(20, 31, [lastPoint, lastPoint]); // 선은 한 점이라 walkAfter 는 빠지지만 시간은 있다
  const plain = routeCard(r);
  const both = cleanCard(routeCard(r, { before, after }));
  const onlyBefore = cleanCard(routeCard(r, { before, after: null }));
  const onlyAfter = cleanCard(routeCard(r, { before: null, after }));
  const none = cleanCard(routeCard(r, { before: null, after: null }));

  assert.deepEqual([both.walkBeforeMin, both.walkBeforeM, both.walkAfterMin, both.walkAfterM], [3, 230, 1, 31]); // 200초 → 3분, 20초 → 최소 1분
  assert.ok(both.walkBefore && !both.walkAfter);
  assert.deepEqual([onlyBefore.walkBeforeMin, onlyBefore.walkBeforeM, onlyBefore.walkAfterMin, onlyBefore.walkAfterM], [3, 230, undefined, undefined]);
  assert.deepEqual([onlyAfter.walkBeforeMin, onlyAfter.walkBeforeM, onlyAfter.walkAfterMin, onlyAfter.walkAfterM], [undefined, undefined, 1, 31]);
  for (const k of ["walkBeforeMin", "walkBeforeM", "walkAfterMin", "walkAfterM", "walkBefore", "walkAfter"]) assert.equal(k in none, false, k);
  for (const c of [both, onlyBefore, onlyAfter, none]) {
    assert.equal(c.minutes, plain.minutes);
    assert.equal(c.walkMinutes, plain.walkMinutes);
    assert.deepEqual(c.legs.map((l) => l.minutes), plain.legs.map((l) => l.minutes));
  }
  // 기존 필드 뒤에
  assert.deepEqual(Object.keys(both), ["minutes", "transfers", "fare", "walkMinutes", "legs", "walkBefore", "walkBeforeMin", "walkBeforeM", "walkAfterMin", "walkAfterM"]);
});

test("앞뒤 도보 길찾기가 실패하면 선도 시간도 없이 (카드는 그대로)", async () => {
  const { parseTransit } = await import("./kakao.js");
  const { routeCardsFor } = await import("./transit.js");
  walkFail = true;
  const plan = { from: { name: "출발", address: "", x: origin.lon, y: origin.lat }, to: { name: "도착", address: "", x: dest.lon, y: dest.lat }, options: parseTransit(raw).routes };
  const [card] = await routeCardsFor(plan, "k");
  assert.ok(walkHits >= 2);
  for (const k of ["walkBeforeMin", "walkBeforeM", "walkAfterMin", "walkAfterM", "walkBefore", "walkAfter"]) assert.equal(k in card!, false, k);
  assert.ok(card!.legs.every((l) => l.path && l.path.length >= 2));
});
