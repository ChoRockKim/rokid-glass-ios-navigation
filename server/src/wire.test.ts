// 보내기 직전 좌표 정리: 연속 중복 점(길이 0 구간)이 화면으로 나가지 않게. 내부 경로 점은 그대로
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import type { GuideStep } from "./guide.js";
import type { LonLat } from "./kakao.js";

type Pt = [number, number];
const dupCount = (l: Pt[]) => l.filter((p, i) => i > 0 && p[0] === l[i - 1]![0] && p[1] === l[i - 1]![1]).length;

const step = (points: LonLat[], line1: string): GuideStep => ({
  turn: "straight", angle: null, at: null, target: null, road: null, distance: 50, time: 40, crossings: 0,
  line1, line2: "", raw: [], points,
});

// 실서버 덤프와 같은 모양: 단계 이음매에 같은 점이 두 번 + 반올림하면 같아지는 점 + 한 점으로 줄어드는 단계
const guide = (): GuideStep[] => [
  step([[127.0589, 37.5960], [127.059135, 37.596182]], "● 출발"),
  step([[127.059135, 37.596182], [127.059069, 37.596261], [127.059069, 37.596261], [127.059251, 37.596399]], "← 좌회전"),
  step([[127.059251, 37.596399], [127.0600001, 37.5965], [127.06000004, 37.50650001 + 0.09], [127.060216, 37.596606]], "→ 우회전"),
  step([[127.060216, 37.596606], [127.0602160001, 37.5966060004]], "↑ 직진"),
  step([[127.060216, 37.596606], [127.060425, 37.596509], [127.060425, 37.596509], [127.060709, 37.596362]], "도착"),
];

test("map-route: 중복 점이 든 guide 로 보내도 화면에 가는 선에는 중복 0, 단계 번호 대응 유지, 내부 점은 그대로", async () => {
  const { startGlassServer } = await import("./glass.js");
  const { Navigator } = await import("./navigation.js");
  const nav = new Navigator();
  const place = { name: "x", address: "", x: 127.0589, y: 37.596 };
  const g = guide();
  const internal = JSON.stringify(g.map((s) => s.points));
  assert.ok(g.some((s) => dupCount(s.points as Pt[]) > 0)); // 전제: 원래 guide 에는 중복이 있다
  nav.start({ from: place, to: { ...place, name: "도착지" }, route: { distance: 300, time: 240, steps: [] } as never, startedBy: "t", guide: g });

  const srv = startGlassServer({ port: 0, token: "t", nav, log: () => {} });
  await new Promise<void>((r) => (srv.listening ? r() : srv.once("listening", () => r())));
  const port = (srv.address() as { port: number }).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/glass?map=1&token=t`);
  const got: { type: string; segments?: { points: Pt[] }[]; turns?: Pt[]; steps?: unknown[] }[] = [];
  ws.on("message", (d) => got.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once("open", r));
  await new Promise((r) => setTimeout(r, 100));
  ws.close();
  srv.close();

  const mr = got.find((m) => m.type === "map-route")!;
  assert.ok(mr, "map-route 를 받아야 한다");
  assert.equal(mr.segments!.length, g.length);
  assert.equal(mr.turns!.length, g.length);
  assert.equal(mr.steps!.length, g.length);
  for (const [i, s] of mr.segments!.entries()) {
    assert.equal(dupCount(s.points), 0, `segment ${i} 에 연속 중복 점`);
    assert.ok(s.points.length >= 2, `segment ${i} 점 2개 이상`);
    for (let k = 1; k < s.points.length; k++) {
      const [a, b] = [s.points[k - 1]!, s.points[k]!];
      assert.ok(Math.hypot(b[0] - a[0], b[1] - a[1]) > 0, "길이 0 구간 없음");
    }
    assert.deepEqual(mr.turns![i], s.points[0]); // turns[i] 는 여전히 그 구간의 시작점
  }
  // 한 점으로 줄어든 단계(3)는 그 점 + 경도 1e-6 두 점
  assert.deepEqual(mr.segments![3]!.points, [[127.060216, 37.596606], [127.060217, 37.596606]]);
  // 내부 경로(위치 추적용)는 손대지 않음
  assert.equal(JSON.stringify(nav.current!.guide.map((s) => s.points)), internal);
});

test("cleanSegments: 빈 구간은 앞 구간 끝점으로, 경로 전체가 비면 빈 채로", async () => {
  const { cleanSegments } = await import("./wire.js");
  const out = cleanSegments([{ kind: "walk", points: [[1, 2], [1, 3]] as Pt[] }, { kind: "bus", points: [] }, { kind: "walk", points: [[1, 4], [1, 4]] as Pt[] }]);
  assert.deepEqual(out.map((s) => s.kind), ["walk", "bus", "walk"]);
  assert.deepEqual(out[1]!.points, [[1, 3], [1.000001, 3]]);
  assert.deepEqual(out[2]!.points, [[1, 4], [1.000001, 4]]);
  assert.deepEqual(cleanSegments([{ points: [] as Pt[] }]), [{ points: [] }]);
});

test("cleanForWire: map-roads 는 lines·major·kinds 를 같이 거르고, 넓이 없는 건물은 뺀다", async () => {
  const { cleanForWire } = await import("./wire.js");
  const out = cleanForWire({
    type: "map-roads",
    lines: [[[1, 1], [1, 1], [1, 2]], [[2, 2], [2, 2]], [[3, 3], [3, 4]]],
    major: [true, false, false],
    kinds: ["major", "path", "road"],
    buildings: [[[0, 0], [0, 1], [1, 1], [0, 0]], [[5, 5], [5, 5], [5, 6], [5, 5]]],
  }) as { lines: Pt[][]; major: boolean[]; kinds: string[]; buildings: Pt[][] };
  assert.deepEqual(out.lines, [[[1, 1], [1, 2]], [[3, 3], [3, 4]]]);
  assert.deepEqual(out.major, [true, false]);
  assert.deepEqual(out.kinds, ["major", "road"]);
  assert.deepEqual(out.buildings, [[[0, 0], [0, 1], [1, 1], [0, 0]]]); // 닫는 끝점(첫 점과 같은)은 그대로
  // 다른 type 은 그대로
  const step = { type: "step", nextPoint: { lon: 1, lat: 2 } };
  assert.equal(cleanForWire(step), step);
});

test("cleanCard: 경로선 중복 제거, 2점 미만이면 그 필드만 뺀다 (나머지 필드·순서 그대로)", async () => {
  const { cleanCard } = await import("./wire.js");
  const card = {
    minutes: 10, transfers: 0, fare: 1500, walkMinutes: 3,
    legs: [{ kind: "walk", minutes: 1, label: "", board: "", path: [[1, 1], [1, 1]] as Pt[] }, { kind: "bus", minutes: 9, label: "1번", board: "a", path: [[1, 1], [1, 2], [1, 2], [1, 3]] as Pt[] }],
    walkBefore: [[0, 0], [0, 0]] as Pt[],
    walkAfter: [[2, 2], [2, 3]] as Pt[],
  };
  const out = cleanCard(card);
  assert.equal("path" in out.legs[0]!, false);
  assert.deepEqual(out.legs[1]!.path, [[1, 1], [1, 2], [1, 3]]);
  assert.equal("walkBefore" in out, false);
  assert.deepEqual(out.walkAfter, [[2, 2], [2, 3]]);
  assert.deepEqual(Object.keys(out), ["minutes", "transfers", "fare", "walkMinutes", "legs", "walkAfter"]);
});
