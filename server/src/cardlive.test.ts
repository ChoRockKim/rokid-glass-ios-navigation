// 경로 카드 첫 탑승지 실시간: 붙는 경우, 같은 정류장 한 번만, 시간 초과·실패·키 없음·한도 초과면 그 카드만 빼고
import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { parseTransit, type TransitLeg, type TransitRoute } from "./kakao.js";
import { routeCard } from "./transit.js";
import { withCardLive, resetCardLiveCache } from "./cardlive.js";
import { resetBusQuota, seoulBusProvider, type ArrivalProvider } from "./realtime.js";

// 2026-11-04 실제 카카오 대중교통 응답 중 1개 (외대앞 → 1호선 → 제기동 → 도보 → 421번 → 성동구청)
const raw = JSON.parse(readFileSync(new URL("./fixtures/kakao-transit-sample.json", import.meta.url), "utf8"));

const walk = (): TransitLeg => ({ kind: "WALKING", guidance: "", distance: 100, time: 120, stops: ["a", "b"], lines: [], points: [[127, 37.5], [127.001, 37.5]] });
const bus = (lines: string[], board: string, p: [number, number] = [127.0551, 37.5966]): TransitLeg => ({
  kind: "BUS", guidance: "", distance: 2000, time: 600, stops: [board, "중간", "내릴곳"], lines, points: [p, [127.06, 37.6]],
});
const route = (legs: TransitLeg[]): TransitRoute => ({ type: "BUS", totalDistance: 1, totalTime: legs.reduce((t, l) => t + l.time, 0), transfers: 0, fare: 1500, legs });

let srv: Server;
let hits: string[] = [];
let quota = false;
let base = "";
before(async () => {
  srv = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    hits.push(u.pathname.split("/").pop()!);
    if (quota) return res.writeHead(401).end(JSON.stringify({ message: "유효하지 않은 서비스키입니다: 서비스 요청제한 횟수 초과 에러" }));
    res.setHeader("content-type", "application/json");
    if (u.pathname.endsWith("getStationByPos"))
      return res.end(JSON.stringify({ msgBody: { itemList: [{ stationNm: "다른정류장", arsId: "1", dist: "20" }, { stationNm: "외대앞", arsId: "06123", dist: "40" }] } }));
    assert.equal(u.searchParams.get("arsId"), "06123"); // 이름이 맞는 정류장 (안내 때와 같은 방식)
    res.end(JSON.stringify({ msgBody: { itemList: [
      { rtNm: "146", arrmsg1: "3분12초후[2번째 전]", arrmsg2: "9분후[5번째 전]" },
      { rtNm: "341", arrmsg1: "곧 도착", arrmsg2: "15분후[8번째 전]" },
      { rtNm: "N13", arrmsg1: "운행종료", arrmsg2: "" },
      { rtNm: "999", arrmsg1: "1분후[1번째 전]", arrmsg2: "" },
    ] } }));
  });
  await new Promise<void>((r) => srv.listen(0, r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(() => srv.close());
beforeEach(() => {
  hits = [];
  quota = false;
  resetBusQuota();
  resetCardLiveCache();
});

const cardsOf = (routes: TransitRoute[]) => routes.map((r) => routeCard(r));

test("첫 탑승 구간에 live: 그 구간 노선만, 노선마다 가까운 2개. 같은 정류장은 한 번만 조회", async () => {
  const routes = [
    route([walk(), bus(["146"], "외대앞"), walk(), bus(["421"], "다른곳", [127.1, 37.6])]),
    route([walk(), bus(["341", "146"], "외대앞")]),
    route([walk(), bus(["146"], "외대앞")]),
  ];
  const cards = cardsOf(routes);
  const before = JSON.stringify(cards);
  const t0 = Date.now();
  const out = await withCardLive(routes, cards, [seoulBusProvider("k", base)]);
  // 정류장 1곳: 정류장 찾기 1번 + 도착 1번
  assert.deepEqual(hits, ["getStationByPos", "getStationByUid"]);
  assert.equal(JSON.stringify(cards), before, "원래 카드는 그대로");
  assert.deepEqual(out[0]!.legs[1]!.live, [
    { line: "146", etaSec: 192, text: "4분" },
    { line: "146", etaSec: 540, text: "9분" },
  ]);
  assert.ok(out[0]!.legs[1]!.liveAt! >= t0 && out[0]!.legs[1]!.liveAt! <= Date.now());
  // 두 번째 탑승 구간·도보에는 안 붙는다
  assert.equal(out[0]!.legs[3]!.live, undefined);
  assert.equal(out[0]!.legs[0]!.live, undefined);
  // 노선이 둘이면 둘 다, 빨리 오는 노선부터
  assert.deepEqual(out[1]!.legs[1]!.live, [
    { line: "341", etaSec: 0, text: "곧 도착" },
    { line: "341", etaSec: 900, text: "15분" },
    { line: "146", etaSec: 192, text: "4분" },
    { line: "146", etaSec: 540, text: "9분" },
  ]);
  // 기존 필드는 그대로 (예전 클라이언트용)
  const { live: _l, liveAt: _a, ...rest } = out[1]!.legs[1]!;
  assert.deepEqual(rest, cards[1]!.legs[1]);
  // 1분 안에 또 고르면 기억한 걸로 (호출 없음)
  hits = [];
  const again = await withCardLive(routes, cards, [seoulBusProvider("k", base)]);
  assert.deepEqual(hits, []);
  assert.equal(again[2]!.legs[1]!.live?.length, 2);
});

test("지하철: 실제 카카오 응답의 첫 탑승(1호선 외대앞), 노선·방향이 맞는 것만", async () => {
  const routes = parseTransit(raw).routes.slice(0, 1);
  const leg = routes[0]!.legs[0]!;
  assert.equal(leg.kind, "SUBWAY");
  let calls = 0;
  const subway: ArrivalProvider = {
    name: "fake-subway",
    supports: (r) => r.kind === "subway",
    fetch: async (r) => {
      calls++;
      assert.equal(r.board, leg.stops[0]);
      return [
        { line: "1호선", etaSec: 120, message: "2분 후", direction: `청량리행 - ${leg.stops[1]}방면` },
        { line: "1호선", etaSec: 60, message: "곧 도착", direction: "광운대행 - 신이문방면" }, // 반대 방향
        { line: "1호선", etaSec: null, message: "6역 전", direction: `청량리행 - ${leg.stops[1]}방면` },
        { line: "경의중앙선", etaSec: 30, message: "곧 도착", direction: `문산행 - ${leg.stops[1]}방면` }, // 다른 노선
      ];
    },
  };
  const out = await withCardLive(routes, cardsOf(routes), [subway]);
  assert.equal(calls, 1);
  assert.deepEqual(out[0]!.legs[0]!.live, [
    { line: "1호선", etaSec: 120, text: "2분" },
    { line: "1호선", etaSec: null, text: "6역 전" },
  ]);
});

test("시간 초과: 늦는 정류장 카드만 live 없이, 기다림은 timeoutMs 까지", async () => {
  const routes = [route([bus(["146"], "느린곳")]), route([bus(["146"], "빠른곳", [127.2, 37.7])])];
  const p: ArrivalProvider = {
    name: "fake",
    supports: () => true,
    fetch: (r) => (r.board === "느린곳" ? new Promise(() => {}) : Promise.resolve([{ line: "146", etaSec: 300, message: "5분후" }])),
  };
  const t0 = Date.now();
  const out = await withCardLive(routes, cardsOf(routes), [p], { timeoutMs: 200 });
  const took = Date.now() - t0;
  assert.ok(took >= 190 && took < 1000, `took ${took}ms`);
  assert.equal(out[0]!.legs[0]!.live, undefined);
  assert.deepEqual(out[1]!.legs[0]!.live, [{ line: "146", etaSec: 300, text: "5분" }]);
});

test("기본 대기 한도는 3초", async () => {
  const { CARD_LIVE_TIMEOUT_MS } = await import("./cardlive.js");
  assert.equal(CARD_LIVE_TIMEOUT_MS, 3000);
});

test("실패: 그 카드만 live 없이, throw 하지 않는다", async () => {
  const routes = [route([bus(["146"], "고장")]), route([bus(["146"], "정상", [127.2, 37.7])])];
  const logs: string[] = [];
  const p: ArrivalProvider = {
    name: "fake",
    supports: () => true,
    fetch: async (r) => {
      if (r.board === "고장") throw new Error("ws.bus.go.kr 500: boom");
      return [{ line: "146", etaSec: 61, message: "1분1초후" }];
    },
  };
  const out = await withCardLive(routes, cardsOf(routes), [p], { log: (m) => logs.push(m) });
  assert.equal(out[0]!.legs[0]!.live, undefined);
  assert.deepEqual(out[1]!.legs[0]!.live, [{ line: "146", etaSec: 61, text: "2분" }]);
  assert.ok(logs.some((m) => m.includes("card live 실패")));
  // 실패는 기억하지 않아 다음엔 다시 부른다
  let n = 0;
  await withCardLive(routes.slice(0, 1), cardsOf(routes.slice(0, 1)), [{ ...p, fetch: async () => (n++, []) }]);
  assert.equal(n, 1);
});

test("키 없음: providers 가 비면 부르지 않고 카드 그대로", async () => {
  const routes = [route([walk(), bus(["146"], "외대앞")])];
  const cards = cardsOf(routes);
  const out = await withCardLive(routes, cards, []);
  assert.equal(out, cards);
  assert.deepEqual(hits, []);
  // 지하철 키만 있으면 버스 카드는 그대로
  const subwayOnly: ArrivalProvider = { name: "s", supports: (r) => r.kind === "subway", fetch: async () => assert.fail("부르면 안 됨") };
  const out2 = await withCardLive(routes, cards, [subwayOnly]);
  assert.equal(out2[0]!.legs[1]!.live, undefined);
});

test("버스 한도 초과: live 없이, 막힌 동안은 서버에 가지 않는다", async () => {
  const routes = [route([walk(), bus(["146"], "외대앞")])];
  quota = true;
  const p = seoulBusProvider("k", base);
  const out = await withCardLive(routes, cardsOf(routes), [p]);
  assert.equal(out[0]!.legs[1]!.live, undefined);
  assert.equal(hits.length, 1);
  hits = [];
  resetCardLiveCache();
  const out2 = await withCardLive(routes, cardsOf(routes), [p]);
  assert.equal(out2[0]!.legs[1]!.live, undefined);
  assert.deepEqual(hits, []); // busGet 이 자정까지 막음
});

test("기억한 값을 다시 쓰면 지난 시간만큼 etaSec 를 빼서 보내는 시각 기준으로 (0 아래로는 안 감), liveAt 은 원래 조회 시각", async () => {
  const routes = [route([walk(), bus(["341", "146"], "외대앞")])];
  const first = await withCardLive(routes, cardsOf(routes), [seoulBusProvider("k", base)]);
  const liveAt = first[0]!.legs[1]!.liveAt!;
  assert.deepEqual(first[0]!.legs[1]!.live!.map((x) => x.etaSec), [0, 900, 192, 540]);
  // 45초 뒤 다시 고름 (1분 안이라 호출 없이 기억한 값)
  hits = [];
  const realNow = Date.now;
  const now = mock.method(Date, "now", () => liveAt + 45_000);
  try {
    const again = await withCardLive(routes, cardsOf(routes), [seoulBusProvider("k", base)]);
    assert.deepEqual(hits, []);
    assert.deepEqual(again[0]!.legs[1]!.live, [
      { line: "341", etaSec: 0, text: "곧 도착" }, // 0 - 45 → 0
      { line: "341", etaSec: 855, text: "15분" },
      { line: "146", etaSec: 147, text: "3분" }, // 192 - 45, 문구도 같은 기준
      { line: "146", etaSec: 495, text: "9분" },
    ]);
    assert.equal(again[0]!.legs[1]!.liveAt, liveAt);
  } finally {
    now.mock.restore();
  }
  assert.equal(Date.now, realNow);
});
