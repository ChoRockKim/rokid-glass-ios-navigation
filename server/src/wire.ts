/**
 * 화면으로 보내기 직전 좌표 정리 (glass.ts 의 send 한 곳에서만 부른다).
 *
 * 왜: 카카오 도보 단계를 이어 붙이면 앞 단계 끝점과 다음 단계 시작점이 같은 좌표라
 * 선 안에 같은 점이 연달아 나온다 (guide.ts 에서 points 를 flatMap). 반올림 뒤에 서로 다른 점이
 * 같아지기도 한다. 길이 0 구간은 받는 앱(rapp)에서 방향 계산이 NaN 이 되어 튕기므로, 서버에서 먼저 뺀다.
 * 위치 추적·투영에 쓰는 원래 점(GuideStep.points, RouteTracker)은 건드리지 않는다. 보내는 사본만 고친다.
 */

type Pt = [number, number];

const same = (a: Pt, b: Pt) => a[0] === b[0] && a[1] === b[1];

/** 연달아 같은 점은 하나만 (같은 좌표여도 떨어져 있으면 그대로: 닫힌 다각형의 끝점 등) */
export function dedupeLine(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of points) if (!out.length || !same(out[out.length - 1]!, p)) out.push(p);
  return out;
}

/** 경로선에서 한 점으로 줄어든 구간을 대신할 두 번째 점: 경도 +1e-6 (약 0.09 m, 소수 6자리로 정확히 표현됨) */
const nudge = (p: Pt): Pt => [Math.round((p[0] + 1e-6) * 1e6) / 1e6, p[1]];

const lineOk = (pts: Pt[]) => pts.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));

/**
 * map-route segments 정리. segments[i] 는 steps[i]·turns[i]·stops[].step 과 번호로 짝이라 구간을 빼지 않는다.
 * - 연속 중복 점 제거
 * - 서로 다른 점이 1개뿐인 구간: [p, p + 경도 1e-6] 두 점 (길이 0 이 아닌 아주 짧은 선. 화면에는 안 보임)
 * - 점이 아예 없는 구간: 앞 구간 끝점(없으면 뒤 구간 첫 점)으로 같은 방식. 경로 전체에 점이 없으면 빈 채로 둔다
 */
export function cleanSegments<S extends { points: Pt[] }>(segments: S[]): S[] {
  const lines = segments.map((s) => dedupeLine(s.points));
  return segments.map((s, i) => {
    let pts = lines[i]!;
    if (pts.length < 2) {
      const base =
        pts[0] ??
        lines.slice(0, i).reverse().find((l) => l.length)?.at(-1) ??
        lines.slice(i + 1).find((l) => l.length)?.[0];
      pts = base ? [base, nudge(base)] : [];
    }
    return { ...s, points: pts };
  });
}

/**
 * map-roads 정리. lines·major·kinds 는 번호로 짝이라 같이 거른다.
 * 도로선은 중복 제거 뒤 점 2개 미만이면 뺀다. 건물은 서로 다른 점 3개 미만(넓이 없음)이면 뺀다
 */
export function cleanRoads<R extends { lines: Pt[][]; major: boolean[]; kinds: unknown[]; buildings: Pt[][] }>(r: R): R {
  const lines: Pt[][] = [];
  const major: boolean[] = [];
  const kinds: unknown[] = [];
  r.lines.forEach((l, i) => {
    const d = dedupeLine(l);
    if (d.length < 2 || !lineOk(d)) return;
    lines.push(d);
    major.push(r.major[i] ?? false);
    kinds.push(r.kinds[i]);
  });
  const buildings = r.buildings
    .map(dedupeLine)
    .filter((b) => lineOk(b) && new Set(b.map((p) => `${p[0]},${p[1]}`)).size >= 3);
  return { ...r, lines, major, kinds, buildings } as R;
}

type Card = { legs: { path?: Pt[] }[]; walkBefore?: Pt[]; walkAfter?: Pt[] };

/** RouteCard 경로선: 중복 제거 뒤 2점 미만이면 그 필드를 뺀다 (선택 필드라 빠져도 예전과 같다). 다른 필드·순서는 그대로 */
export function cleanCard<C extends Card>(c: C): C {
  const fix = (p: Pt[] | undefined) => {
    if (!p) return undefined;
    const d = dedupeLine(p);
    return d.length >= 2 ? d : undefined;
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c)) {
    if (k === "legs") {
      out.legs = c.legs.map((l) => {
        const { path, ...rest } = l;
        const f = fix(path);
        return f ? { ...rest, path: f } : rest;
      });
    } else if (k === "walkBefore" || k === "walkAfter") {
      const f = fix(v as Pt[]);
      if (f) out[k] = f;
    } else out[k] = v;
  }
  return out as C;
}

/** 보내는 메시지 하나를 정리. 해당 없는 type 은 그대로 */
export function cleanForWire(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const m = data as { type?: string; segments?: { points: Pt[] }[]; routes?: Card[] };
  if (m.type === "map-route" && Array.isArray(m.segments)) return { ...m, segments: cleanSegments(m.segments) };
  if (m.type === "map-roads") return cleanRoads(m as never);
  if (m.type === "choose" && Array.isArray(m.routes)) return { ...m, routes: m.routes.map(cleanCard) };
  return data;
}
