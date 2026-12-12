// 안경에 선택지를 띄우고 고른 번호를 기다린다 (목적지 후보가 여럿일 때).
// 폰 단축어 요청은 "안경에서 고르세요"로 바로 응답하고, 고르기와 경로 시작은 그 뒤에 이어서 한다.
// (2026-11-04 응답을 20초 미뤘더니 폰 쪽에서 "네트워크 연결이 유실되었습니다" — 서버는 200 을 보냈지만 폰이 받지 못함)
// 선택지를 띄울 수 있는 화면(안경 APK 0.3.4+, WebSocket ?choose=1)이 없거나 시간이 지나면 null → 호출한 쪽이 기본값(가장 가까운 곳)을 쓴다.

import type { RouteCard } from "./transit.js";

export type ChooseMessage =
  /** routes 가 있으면 대중교통 후보: 안경은 카드(총 시간 + 구간 막대)로 그린다. items 는 예전 화면용 한 줄 */
  | { type: "choose"; id: number; title: string; items: string[]; timeoutSec: number; routes?: RouteCard[] }
  | { type: "choose-done"; id: number }
  | { type: "notice"; text: string };

export const CHOOSE_TIMEOUT_MS = 60_000;
/**
 * ask 결과: 새 길찾기 흐름이 시작돼 이 질문이 대체됨. 호출한 쪽은 0번으로 진행하지 않고 조용히 끝낸다
 * (취소와 같지만 "…취소" 알림도 보내지 않는다). 시간 초과(null → 0번 진행)와 다르다
 */
export const SUPERSEDED = -2;

export class Chooser {
  private screens = new Set<(m: ChooseMessage) => void>();
  private pending: { id: number; resolve: (i: number | null) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private seq = 0;

  constructor(private timeoutMs = CHOOSE_TIMEOUT_MS) {}

  /** 선택지를 띄울 수 있는 화면 등록. 해제 함수를 돌려준다 */
  attach(send: (m: ChooseMessage) => void): () => void {
    this.screens.add(send);
    return () => this.screens.delete(send);
  }

  get available() {
    return this.screens.size > 0;
  }

  /** 고른 번호(0부터), 취소면 -1, 새 질문·새 흐름에 대체되면 SUPERSEDED(-2), 화면이 없거나 시간이 지나면 null */
  ask(title: string, items: string[], routes?: RouteCard[]): Promise<number | null> {
    if (!this.available || items.length === 0) return Promise.resolve(null);
    this.finish(SUPERSEDED); // 이전 질문은 "대체됨"으로 끝낸다 (0번으로 진행하지 않음)
    const id = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(null), this.timeoutMs);
      this.pending = { id, resolve, timer };
      for (const send of this.screens) send({ type: "choose", id, title, items, timeoutSec: Math.round(this.timeoutMs / 1000), ...(routes ? { routes } : {}) });
    });
  }

  /** 선택지를 띄운 화면들에 짧은 알림 (예: "맥도날드 외대점까지 432m") */
  notice(text: string) {
    for (const send of this.screens) send({ type: "notice", text });
  }

  /** 떠 있는 고르기를 "대체됨"으로 닫는다 (choose-done 을 보냄). 새 길찾기 흐름이 시작될 때 */
  supersede() {
    this.finish(SUPERSEDED);
  }

  /** 안경이 보낸 답. index -1 = 취소. 지금 떠 있는 질문이 아닌 id 의 답은 무시 */
  answer(id: number, index: number) {
    if (this.pending?.id !== id) return;
    this.finish(Number.isInteger(index) && index >= -1 ? index : null);
  }

  private finish(result: number | null) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    for (const send of this.screens) send({ type: "choose-done", id: p.id });
    p.resolve(result);
  }
}
