// step 메시지의 길 방향(routeHeading, snapped)과 다음 동작 지점(nextPoint)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Navigator, type GlassMessage } from "./navigation.js";
import { parseTransit, type LonLat, type WalkRoute } from "./kakao.js";
import { rideStep } from "./transit.js";

type Step = Extract<GlassMessage, { type: "step" }>;
const stepOf = (nav: Navigator): Step => {
  const m = nav.snapshot();
  assert.equal(m.type, "step");
  return m as Step;
};

// 위도 0.001° ≈ 110.5m, 경도 0.001° ≈ 88m (위도 37.5 기준). 북쪽 221m → 서쪽 176m (좌회전)
const north: LonLat[] = [[127, 37.5], [127, 37.501], [127, 37.502]];
const west: LonLat[] = [[127, 37.502], [126.999, 37.502], [126.998, 37.502]];
const route: WalkRoute = {
  totalDistance: 397,
  totalTime: 400,
  steps: [
    { guidance: "A역 1번 출구 진출 후 221m 이동", distance: 221, time: 221, x: 127, y: 37.5, points: north },
    { guidance: "B교차로에서 C사거리까지 176m 이동(서쪽로)", distance: 176, time: 176, x: 127, y: 37.502, points: west },
  ],
};
const place = { name: "C사거리", address: "", x: 126.998, y: 37.502 };

test("위치가 경로 위면 snapped + routeHeading, 다음 회전 지점이 nextPoint", () => {
  const nav = new Navigator(() => 0);
  nav.start({ from: place, to: place, route, startedBy: "t" });
  // 위치를 아직 못 받음: 방향은 빼고, 다음 지점은 준다
  let m = stepOf(nav);
  assert.equal(m.snapped, false);
  assert.equal("routeHeading" in m, false);
  assert.deepEqual(m.nextPoint, { lon: 127, lat: 37.502 });
  // 북쪽 구간 위
  nav.updatePositions([{ lon: 127.00002, lat: 37.5005, acc: 5, ts: 1 }]);
  m = stepOf(nav);
  assert.equal(m.snapped, true);
  assert.equal(m.routeHeading, 0);
  assert.deepEqual(m.nextPoint, { lon: 127, lat: 37.502 });
  // 기존 필드는 그대로
  assert.equal(m.index, 0);
  assert.ok(m.remaining !== null && m.remaining > 100);
  // 서쪽 구간으로 들어서면 270°, 다음 지점은 목적지 쪽 끝
  nav.updatePositions([{ lon: 126.9995, lat: 37.502, acc: 5, ts: 2 }]);
  m = stepOf(nav);
  assert.equal(m.index, 1);
  assert.equal(m.routeHeading, 270);
  assert.deepEqual(m.nextPoint, { lon: 126.998, lat: 37.502 });
});

test("이탈 중이면 snapped=false, routeHeading 없음", () => {
  const nav = new Navigator(() => 0);
  nav.start({ from: place, to: place, route, startedBy: "t" });
  nav.updatePositions([{ lon: 127, lat: 37.5005, acc: 5, ts: 1 }]);
  nav.updatePositions([{ lon: 127.002, lat: 37.5005, acc: 5, ts: 2 }]); // 동쪽 약 176m
  const m = stepOf(nav);
  assert.equal(m.offRoute, true);
  assert.equal(m.snapped, false);
  assert.equal("routeHeading" in m, false);
  // 안경에 실제로 나간 메시지도 (JSON 왕복)
  const sent: GlassMessage[] = [];
  nav.onChange((x) => sent.push(x));
  nav.updatePositions([{ lon: 127.0021, lat: 37.5006, acc: 5, ts: 3 }]);
  const last = JSON.parse(JSON.stringify(sent.at(-1) ?? m));
  assert.equal(last.routeHeading, undefined);
});

test("미리보기: nextPoint 는 미리 보는 단계 기준, routeHeading 은 실제 위치 기준", () => {
  const nav = new Navigator(() => 0);
  nav.start({ from: place, to: place, route, startedBy: "t" });
  nav.updatePositions([{ lon: 127, lat: 37.5005, acc: 5, ts: 1 }]);
  nav.move(1);
  let m = stepOf(nav);
  assert.equal(m.index, 1);
  assert.equal(m.remaining, null); // 미리보기
  assert.deepEqual(m.nextPoint, { lon: 126.998, lat: 37.502 }); // 미리 보는 서쪽 단계의 끝
  assert.equal(m.snapped, true);
  assert.equal(m.routeHeading, 0); // 나는 아직 북쪽 구간
  nav.move(-1);
  m = stepOf(nav);
  assert.deepEqual(m.nextPoint, { lon: 127, lat: 37.502 });
});

// 현지 평면(m) → 경위도 (위도 37.5 근처)
const KX = 111_320 * Math.cos((37.5 * Math.PI) / 180);
const KY = 110_540;
const ll = (x: number, y: number): LonLat => [127 + x / KX, 37.5 + y / KY];
const rad = (d: number) => (d * Math.PI) / 180;

test("359°/1° 근처: 360 이 아니라 0, 그 사이를 지나도 step 을 다시 보내지 않는다", () => {
  // 358° 로 100m, 꺾여서 2° 로 100m (한 단계)
  const a: [number, number] = [100 * Math.sin(rad(-2)), 100 * Math.cos(rad(-2))];
  const b: [number, number] = [a[0] + 100 * Math.sin(rad(2)), a[1] + 100 * Math.cos(rad(2))];
  const pts = [ll(0, 0), ll(...a), ll(...b)];
  const bent: WalkRoute = { totalDistance: 200, totalTime: 200, steps: [{ guidance: "D까지 200m 이동", distance: 200, time: 200, x: 127, y: 37.5, points: pts }] };
  const nav = new Navigator(() => 0);
  nav.start({ from: place, to: place, route: bent, startedBy: "t" });
  const sent: Step[] = [];
  nav.onChange((x) => x.type === "step" && sent.push(x));
  // 첫 구간 97m 지점 (남은 103m)
  nav.updatePositions([{ lon: ll(a[0] * 0.97, a[1] * 0.97)[0], lat: ll(a[0] * 0.97, a[1] * 0.97)[1], acc: 5, ts: 1 }]);
  const first = stepOf(nav);
  assert.equal(first.routeHeading, 358);
  assert.equal(sent.length, 1);
  // 꺾인 뒤 1m (남은 99m, 남은 거리는 같은 10m 칸): 2° 지만 358° 와 같은 15° 칸이라 다시 안 보냄
  const c = ll(a[0] + Math.sin(rad(2)), a[1] + Math.cos(rad(2)));
  nav.updatePositions([{ lon: c[0], lat: c[1], acc: 5, ts: 2 }]);
  assert.equal(stepOf(nav).routeHeading, 2);
  assert.equal(sent.length, 1);

  // 359.6° → 반올림해도 360 이 아니라 0
  const nearly = [ll(0, 0), ll(100 * Math.sin(rad(-0.4)), 100 * Math.cos(rad(-0.4)))];
  const nav2 = new Navigator(() => 0);
  nav2.start({ from: place, to: place, route: { totalDistance: 100, totalTime: 100, steps: [{ guidance: "E까지 100m 이동", distance: 100, time: 100, x: 127, y: 37.5, points: nearly }] }, startedBy: "t" });
  nav2.updatePositions([{ lon: nearly[0]![0], lat: 37.5 + 30 / KY, acc: 5, ts: 1 }]);
  const h = stepOf(nav2).routeHeading!;
  assert.ok(h >= 0 && h < 360, `h=${h}`);
  assert.equal(h, 0);
});

test("길 방향이 15° 넘게 바뀌면 step 을 다시 보낸다", () => {
  const nav = new Navigator(() => 0);
  // 북쪽 100m → 30° 로 100m (한 단계). 남은 거리는 같은 10m 칸이지만 방향 칸이 바뀌면 다시 보낸다
  const a: [number, number] = [0, 100];
  const b: [number, number] = [a[0] + 100 * Math.sin(rad(30)), a[1] + 100 * Math.cos(rad(30))];
  const pts = [ll(0, 0), ll(...a), ll(...b)];
  nav.start({ from: place, to: place, route: { totalDistance: 200, totalTime: 200, steps: [{ guidance: "F까지 200m 이동", distance: 200, time: 200, x: 127, y: 37.5, points: pts }] }, startedBy: "t" });
  const sent: Step[] = [];
  nav.onChange((x) => x.type === "step" && sent.push(x));
  nav.updatePositions([{ lon: ll(0, 97)[0], lat: ll(0, 97)[1], acc: 5, ts: 1 }]);
  const n = sent.length;
  const c = ll(a[0] + Math.sin(rad(30)), a[1] + Math.cos(rad(30)));
  nav.updatePositions([{ lon: c[0], lat: c[1], acc: 5, ts: 2 }]);
  assert.equal(sent.length, n + 1);
  assert.equal(sent.at(-1)!.routeHeading, 30);
});

test("버스: 타기 전엔 탈 정류장, 탄 뒤엔 내릴 곳이 nextPoint", () => {
  // 2026-11-04 실제 카카오 대중교통 응답 (버스 421 구간)
  const raw = JSON.parse(readFileSync(new URL("./fixtures/kakao-transit-sample.json", import.meta.url), "utf8"));
  const leg = parseTransit(raw).routes[0]!.legs[2]!;
  const step = rideStep(leg);
  const nav = new Navigator(() => 0);
  nav.start({ from: place, to: place, route: { totalDistance: 1, totalTime: 1, steps: [] }, guide: [step], mode: "transit", startedBy: "t" });
  const board = leg.points[0]!;
  const end = leg.points[leg.points.length - 1]!;
  let m = stepOf(nav);
  assert.deepEqual(m.nextPoint, { lon: Math.round(board[0] * 1e6) / 1e6, lat: Math.round(board[1] * 1e6) / 1e6 });
  // 구간 가운데쯤(탑승 뒤)
  const mid = leg.points[Math.floor(leg.points.length / 2)]!;
  nav.updatePositions([{ lon: mid[0], lat: mid[1], acc: 5, ts: 1 }]);
  m = stepOf(nav);
  assert.equal(m.ride?.boarded, true);
  assert.deepEqual(m.nextPoint, { lon: Math.round(end[0] * 1e6) / 1e6, lat: Math.round(end[1] * 1e6) / 1e6 });
  assert.equal(m.snapped, true);
  assert.ok(typeof m.routeHeading === "number");
});
