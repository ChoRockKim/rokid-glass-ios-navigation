// "새로 누른 요청이 이긴다": 고르는 중·찾는 중에 새 길찾기가 오면 앞 흐름은 아무것도 시작하지 않고 조용히 끝난다.
// 대체된 고르기는 0번으로 가지 않는다. 시간 초과는 지금처럼 0번. fresh:true 면 30초 dedupe 를 건너뛴다 (가짜 카카오 서버)
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { LonLat } from "./kakao.js";
import type { ChooseMessage } from "./chooser.js";

const raw = JSON.parse(readFileSync(new URL("./fixtures/kakao-transit-sample.json", import.meta.url), "utf8"));
const twoRoutes = { ...raw, routes: [raw.routes[0], { ...raw.routes[0], properties: { ...raw.routes[0].properties, totalTime: raw.routes[0].properties.totalTime + 300 } }] };
const firstPoint: LonLat = raw.routes[0].steps[0].path.points[0];
const lastPoint: LonLat = raw.routes[0].steps.at(-1).path.points.at(-1);
const origin = { lon: firstPoint[0], lat: firstPoint[1] - 0.002 };
// 목적지: 멀리(대중교통 후보 2개) 둘, 가까이(약 220m → 도보) 하나
const places: Record<string, { x: number; y: number }> = {
  멀리A: { x: lastPoint[0], y: lastPoint[1] + 0.002 },
  멀리B: { x: lastPoint[0] + 0.001, y: lastPoint[1] + 0.002 },
  가까이: { x: origin.lon, y: origin.lat + 0.002 },
};
const nameAt = (x: number) => Object.entries(places).find(([, p]) => Math.abs(p.x - x) < 1e-7)?.[0] ?? "";

let srv: Server;
/** 목적지 이름별 카카오 응답 지연 (ms): 응답 순서 뒤집기 */
let delay: Record<string, number> = {};
before(async () => {
  srv = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    res.setHeader("content-type", "application/json");
    const later = (ms: number, body: unknown) => setTimeout(() => res.end(JSON.stringify(body)), ms);
    if (u.pathname.endsWith("keyword.json")) {
      const q = u.searchParams.get("query") ?? "";
      const p = places[q];
      return later(delay[q] ?? 0, { documents: p ? [{ place_name: q, address_name: "서울", x: String(p.x), y: String(p.y), distance: "100" }] : [] });
    }
    if (u.pathname.endsWith("publictraffic")) return later(delay[nameAt(Number(u.searchParams.get("end_x")))] ?? 0, twoRoutes);
    if (u.pathname.endsWith("walk")) {
      const sx = Number(u.searchParams.get("start_x"));
      const sy = Number(u.searchParams.get("start_y"));
      const ex = Number(u.searchParams.get("end_x"));
      const ey = Number(u.searchParams.get("end_y"));
      const pts: LonLat[] = [[sx, sy], [(sx + ex) / 2, (sy + ey) / 2], [ex, ey]];
      return later(delay[nameAt(ex)] ?? 0, { status: "OK", route: { properties: { totalDistance: 220, totalTime: 180 }, legs: [{ steps: [{ path: { points: pts }, properties: { distance: 220, guidance: "220m 이동", time: 180, x: sx, y: sy } }] }] } });
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, r));
  process.env.KAKAO_BASE = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(() => srv.close());
beforeEach(async () => {
  delay = {};
  (await import("./transit.js")).resetWalkMemo();
});

async function setup(timeoutMs = 5_000) {
  const { createApi } = await import("./api.js");
  const { Navigator } = await import("./navigation.js");
  const { Chooser } = await import("./chooser.js");
  const nav = new Navigator();
  nav.lastKnownPosition = { lon: origin.lon, lat: origin.lat, ts: Date.now() };
  const chooser = new Chooser(timeoutMs);
  const got: ChooseMessage[] = [];
  chooser.attach((m) => got.push(m));
  const logs: string[] = [];
  const favorites = {
    get: (id: string) => (places[id] ? { id, name: id, category: "", address: "", place: id, ...places[id] } : undefined),
    list: () => [],
    categories: () => [],
  };
  const api = createApi({ nav, apiToken: "a", kakaoKey: "k", log: (m) => logs.push(m), chooser, favorites: favorites as never });
  const http = createServer((q, r) => void api(q, r));
  await new Promise<void>((r) => http.listen(0, r));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const post = async (path: string, body: unknown) => (await (await fetch(`${base}${path}?token=a`, { method: "POST", body: JSON.stringify(body) })).json()) as Record<string, unknown>;
  const chooses = () => got.filter((m): m is Extract<ChooseMessage, { type: "choose" }> => m.type === "choose");
  const waitFor = async (cond: () => boolean, ms = 3_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`기다리다 시간 초과. got=${JSON.stringify(got.map((m) => [m.type, "id" in m ? m.id : ""]))}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const starts: string[] = [];
  nav.onChange(() => {
    const to = nav.current?.to.name;
    if (to && starts.at(-1) !== to) starts.push(to);
  });
  return { api, nav, chooser, got, logs, post, chooses, waitFor, starts, close: () => http.close() };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("고르는 중 같은 즐겨찾기 go 다시: 앞 흐름은 안내를 시작하지 않고, choose-done(앞 id) 뒤 새 choose", async () => {
  const s = await setup();
  const first = s.api.goFavorite("멀리A", "transit");
  await s.waitFor(() => s.chooses().length === 1);
  const id1 = s.chooses()[0]!.id;
  const second = s.api.goFavorite("멀리A", "transit");
  assert.equal(await first, null, "대체된 흐름은 알림 문장 없이 null");
  await s.waitFor(() => s.chooses().length === 2);
  const id2 = s.chooses()[1]!.id;
  const doneAt = s.got.findIndex((m) => m.type === "choose-done" && m.id === id1);
  const askAt = s.got.findIndex((m) => m.type === "choose" && m.id === id2);
  assert.ok(doneAt >= 0 && doneAt < askAt, "앞 고르기 닫힘 → 새 고르기");
  assert.equal(s.nav.current, null, "앞 흐름이 0번으로 안내를 시작하지 않음");
  assert.ok(s.logs.some((l) => /flow 1 superseded/.test(l)));
  assert.ok(!s.got.some((m) => m.type === "notice"), "대체됨은 알림 없음");
  s.chooser.answer(id2, 1);
  assert.equal(await second, "멀리A 안내 시작");
  assert.deepEqual(s.starts, ["멀리A"]);
  assert.equal(s.nav.current!.mode, "transit");
  s.close();
});

test("고르는 중 다른 목적지 walk go: 앞 고르기 닫히고 도보 안내, 시간 초과가 지나도 0번이 덮어쓰지 않음", async () => {
  const s = await setup(150);
  const first = s.api.goFavorite("멀리A", "transit");
  await s.waitFor(() => s.chooses().length === 1);
  const id1 = s.chooses()[0]!.id;
  assert.equal(await s.api.goFavorite("가까이", "walk"), "가까이 도보 안내 시작");
  assert.equal(await first, null);
  assert.ok(s.got.some((m) => m.type === "choose-done" && m.id === id1));
  await sleep(300); // 고르기 시간(150ms)을 넘겨도
  assert.equal(s.nav.current!.to.name, "가까이");
  assert.equal(s.nav.current!.mode, "walk");
  assert.deepEqual(s.starts, ["가까이"]);
  s.close();
});

test("카카오 응답 순서가 뒤집혀도 마지막에 보낸 요청만 고르기·안내 시작 (/transit, /route)", async () => {
  const s = await setup();
  delay = { 멀리A: 400 }; // 먼저 보낸 A 의 대중교통 응답이 늦게 온다
  const a = s.post("/transit", { to: "멀리A", lat: origin.lat, lon: origin.lon });
  await sleep(50);
  const b = await s.post("/transit", { to: "멀리B", lat: origin.lat, lon: origin.lon });
  assert.equal(b.choosing, true);
  assert.equal((await a).superseded, true);
  await sleep(100);
  assert.equal(s.chooses().length, 1, "A 는 고르기를 띄우지 않음");
  assert.match(s.chooses()[0]!.title, /멀리B/);
  s.chooser.answer(s.chooses()[0]!.id, 0);
  await s.waitFor(() => s.nav.current !== null);
  assert.equal(s.nav.current!.to.name, "멀리B");

  // 도보 바로 시작 (/route): 먼저 보낸 요청의 도보 길찾기가 늦어도 늦게 보낸 요청이 이긴다
  delay = { 가까이: 400 };
  const c = s.post("/route", { to: "가까이", lat: origin.lat, lon: origin.lon });
  await sleep(50);
  const d = await s.post("/route", { to: "멀리A", lat: origin.lat, lon: origin.lon });
  assert.equal(d.active, true);
  assert.equal((await c).superseded, true);
  assert.equal(s.nav.current!.to.name, "멀리A");
  assert.deepEqual(s.starts, ["멀리B", "멀리A"]);
  s.close();
});

test("옛 choose id 로 온 답(chosen)은 무시", async () => {
  const s = await setup();
  const first = s.api.goFavorite("멀리A", "transit");
  await s.waitFor(() => s.chooses().length === 1);
  const id1 = s.chooses()[0]!.id;
  const second = s.api.goFavorite("멀리B", "transit");
  await s.waitFor(() => s.chooses().length === 2);
  s.chooser.answer(id1, 1); // 옛 질문의 답
  await sleep(100);
  assert.equal(s.nav.current, null);
  assert.equal(await first, null);
  s.chooser.answer(s.chooses()[1]!.id, 0);
  assert.equal(await second, "멀리B 안내 시작");
  assert.deepEqual(s.starts, ["멀리B"]);
  s.close();
});

test("/transit 같은 본문 두 번: 필드 없으면 지난 응답, fresh:true 면 새로 계산·새 choose", async () => {
  const s = await setup();
  const body = { to: "멀리A", lat: origin.lat, lon: origin.lon };
  const r1 = await s.post("/transit", body);
  await s.waitFor(() => s.chooses().length === 1);
  const r2 = await s.post("/transit", body); // 단축어 재시도
  assert.deepEqual(r2, r1);
  await sleep(100);
  assert.equal(s.chooses().length, 1, "지난 응답만, 새 고르기 없음");
  assert.ok(!s.got.some((m) => m.type === "choose-done"), "떠 있는 고르기도 그대로");
  const r3 = await s.post("/transit", { ...body, fresh: true });
  assert.equal(r3.choosing, true);
  await s.waitFor(() => s.chooses().length === 2);
  assert.ok(s.got.some((m) => m.type === "choose-done" && m.id === s.chooses()[0]!.id));
  assert.equal(s.nav.current, null);
  s.chooser.answer(s.chooses()[1]!.id, 0);
  await s.waitFor(() => s.nav.current !== null);
  assert.deepEqual(s.starts, ["멀리A"]);
  s.close();
});

test("시간 초과면 지금처럼 0번 경로로 진행", async () => {
  const s = await setup(150);
  assert.equal(await s.api.goFavorite("멀리A", "transit"), "멀리A 안내 시작");
  assert.equal(s.nav.current!.mode, "transit");
  assert.equal(s.nav.current!.to.name, "멀리A");
  assert.ok(s.logs.some((l) => /choose: 경로 선택 · 멀리A → default/.test(l)));
  s.close();
});

test("안경 go: 대체된 흐름(null)은 notice 를 보내지 않는다", async () => {
  const { startGlassServer } = await import("./glass.js");
  const { Navigator } = await import("./navigation.js");
  const WebSocket = (await import("ws")).default;
  const results: (string | null)[] = [null, "멀리B 안내 시작"];
  const srv = startGlassServer({ port: 0, token: "t", nav: new Navigator(), log: () => {}, favorites: { list: () => ({}), go: async () => results.shift() ?? null } });
  await new Promise<void>((r) => (srv.listening ? r() : srv.once("listening", () => r())));
  const ws = new WebSocket(`ws://127.0.0.1:${(srv.address() as { port: number }).port}/glass?token=t`);
  const notices: string[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.type === "notice") notices.push(m.text);
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "go", id: "멀리A", mode: "transit" }));
  ws.send(JSON.stringify({ type: "go", id: "멀리B", mode: "transit" }));
  await sleep(150);
  assert.deepEqual(notices, ["멀리B 안내 시작"]);
  ws.close();
  srv.close();
});
