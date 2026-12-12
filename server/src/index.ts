import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Navigator, type SavedRoute } from "./navigation.js";
import { startGlassServer } from "./glass.js";
import { createApi } from "./api.js";
import { RoadFeed } from "./roads.js";
import { providersFromEnv, seoulRouteStops, seoulStopsAlong, startRealtimePoller } from "./realtime.js";
import { startSlack } from "./slack.js";
import { Pairing } from "./pairing.js";
import { Ota } from "./ota.js";
import { Chooser } from "./chooser.js";
import { Favorites } from "./favorites.js";
import { nearbyBoards } from "./nearby.js";
import { Recent } from "./recent.js";
import { clovaSpeech, localWhisper } from "./voice.js";
import { kakaoStopLocator } from "./transit.js";
import { StopCache } from "./stopcache.js";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`환경 변수 ${name} 가 없습니다.`);
    process.exit(1);
  }
  return v;
}

const KAKAO_REST_KEY = requireEnv("KAKAO_REST_KEY");
const GLASS_TOKEN = requireEnv("GLASS_TOKEN");
/** 안경 APK 에 빌드 때 넣는 전용 토큰 (선택). 새면 이것만 바꾸고 APK 를 다시 빌드한다 */
const GLASS_DEVICE_TOKEN = process.env.GLASS_DEVICE_TOKEN ?? "";
const PORT = Number(process.env.PORT ?? 8787);
/** 폰(단축어, Overland)용 API 토큰. 없으면 API 를 끈다 */
const API_TOKEN = process.env.API_TOKEN ?? "";
/** Slack 은 선택. 두 토큰이 다 있을 때만 켠다 */
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN ?? "";
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN ?? "";

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const nav = new Navigator();
// 버스·지하철 구간의 정류장 위치 (지도에 점, "다음 정류장" 표시용). 카카오 키워드 검색
nav.stopLocator = kakaoStopLocator(
  KAKAO_REST_KEY,
  log,
  process.env.DATA_GO_KR_KEY ? seoulRouteStops(process.env.DATA_GO_KR_KEY, undefined, log) : undefined,
  new StopCache(process.env.STOPS_FILE ?? "/data/stops.json"),
  process.env.DATA_GO_KR_KEY ? seoulStopsAlong(process.env.DATA_GO_KR_KEY) : undefined,
);
const chooser = new Chooser();
const favorites = new Favorites(process.env.FAVORITES_FILE ?? "/data/favorites.json");
const recents = new Recent(process.env.RECENT_FILE ?? "/data/recent.json");

// 진행 중인 경로를 볼륨에 저장해 두고 재시작하면 이어서 안내한다 (배포·재시작 때 안내가 사라지던 문제)
const STATE_FILE = process.env.STATE_FILE ?? "/data/nav.json";
const STATE_MAX_AGE_MS = 12 * 3600_000;
try {
  if (existsSync(STATE_FILE)) {
    const saved = JSON.parse(readFileSync(STATE_FILE, "utf8")) as SavedRoute | null;
    if (saved?.v === 1 && Date.now() - saved.savedAt < STATE_MAX_AGE_MS) {
      nav.restore(saved);
      log(`restored route: ${saved.to.name} step ${saved.index + 1}/${saved.guide.length}`);
    }
  }
} catch (e) {
  log(`restore failed: ${e instanceof Error ? e.message : String(e)}`);
}
let saveWarned = false;
nav.onSave((s) => {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE + ".tmp", JSON.stringify(s));
    renameSync(STATE_FILE + ".tmp", STATE_FILE);
  } catch (e) {
    if (!saveWarned) log(`경로 저장 실패 (${STATE_FILE}): ${e instanceof Error ? e.message : String(e)}`);
    saveWarned = true;
  }
});

// 단계가 바뀔 때만 (위치마다 같은 단계를 다시 보내므로 다 남기면 로그가 찬다)
let lastNavLog = "";
nav.onChange((m) => {
  const t = `nav -> ${m.type}${m.type === "step" ? ` ${m.index + 1}/${m.total}` : ""}`;
  if (t !== lastNavLog) log(t);
  lastNavLog = t;
});

let slack: Awaited<ReturnType<typeof startSlack>> | null = null;

/** 안경 음성 검색 (CLOVA Speech). 둘 다 있을 때만 켠다 */
const CLOVA_SPEECH_INVOKE_URL = process.env.CLOVA_SPEECH_INVOKE_URL ?? "";
const CLOVA_SPEECH_SECRET = process.env.CLOVA_SPEECH_SECRET ?? "";
/**
 * 기본은 서버에서 직접 돌리는 Whisper (키 없음, Docker 이미지에 faster-whisper small 포함). CLOVA 키가 있으면 CLOVA.
 * WHISPER_DISABLED=1 이면 서버 음성 인식을 끈다
 */
const stt = CLOVA_SPEECH_INVOKE_URL && CLOVA_SPEECH_SECRET
  ? clovaSpeech(CLOVA_SPEECH_INVOKE_URL, CLOVA_SPEECH_SECRET)
  : process.env.WHISPER_DISABLED === "1"
    ? undefined
    : localWhisper({ log });
log(`안경 음성 검색: ${stt ? (CLOVA_SPEECH_SECRET ? "CLOVA Speech" : "서버 Whisper (키 없음, 첫 요청 때 모델 로드)") : "꺼짐"}`);

/** 실시간 도착 (길안내 폴러와 경로 카드가 같이 써서 정류장 arsId 기억·버스 한도를 공유) */
const providers = providersFromEnv(log);
const api = API_TOKEN
  ? createApi({ nav, apiToken: API_TOKEN, kakaoKey: KAKAO_REST_KEY, log, notify: (t) => slack?.notify(t), pairing: new Pairing(GLASS_TOKEN), chooser, favorites, recents, stt, providers })
  : undefined;
if (!api) log("API_TOKEN 이 없어 폰용 HTTP API(/location, /route, /nav, /status)를 끕니다");

const roads = new RoadFeed(nav, log);
/** 안경 APK 보관 폴더 (Railway 볼륨 /data). 업로드 토큰이 없으면 업로드만 막힌다 */
const ota = new Ota(process.env.APP_DIR ?? "/data/app", process.env.OTA_UPLOAD_TOKEN ?? "", [GLASS_TOKEN, GLASS_DEVICE_TOKEN].filter(Boolean), log);
const glass = startGlassServer({ port: PORT, token: GLASS_TOKEN, extraTokens: GLASS_DEVICE_TOKEN ? [GLASS_DEVICE_TOKEN] : [], nav, log, api, onPositions: api?.ingest, onReroute: api?.rerouteNow, roads, ota, chooser, favorites: api ? { list: api.favoritesForGlasses, go: api.goFavorite } : undefined, voice: api?.goVoice, voiceText: api?.goVoiceText,
  nearby: () => nearbyBoards(nav.lastKnownPosition, { kakao: KAKAO_REST_KEY, bus: process.env.DATA_GO_KR_KEY, subway: process.env.SEOUL_SUBWAY_KEY }, log) });
// 안경 앱(?choose=1 로 연결)이 붙어 있을 때만 실시간 조회. "버스·지하철 시간" 메뉴는 연 동안만 안경이 요청한다
// 오래 방치된 경로 자동 종료: 위치가 STALE_ROUTE_MS 동안 안 오고 안경도 안 붙어 있으면
// (2026-11-06: 아침에 시작한 경로가 저녁까지 남아 실시간 조회·재시작 복원이 계속됨)
const STALE_ROUTE_MS = Number(process.env.STALE_ROUTE_MS ?? 90 * 60_000);
const staleTimer = setInterval(() => {
  const idle = nav.idleMs();
  if (idle !== null && idle > STALE_ROUTE_MS && !chooser.available) {
    log(`경로 자동 종료: ${nav.current?.to.name} (위치 ${Math.round(idle / 60_000)}분 없음, 안경 연결 없음)`);
    nav.stop();
  }
}, 5 * 60_000);
const stopPoller = startRealtimePoller(nav, providers, log, () => chooser.available);

if (SLACK_BOT_TOKEN && SLACK_APP_TOKEN) {
  slack = await startSlack({ botToken: SLACK_BOT_TOKEN, appToken: SLACK_APP_TOKEN, nav, kakaoKey: KAKAO_REST_KEY, log, notifyUser: process.env.SLACK_NOTIFY_USER });
} else {
  log("Slack 토큰이 없어 Slack 을 끕니다 (단축어·HTTP API 로 사용)");
}

const shutdown = async () => {
  log("shutting down");
  stopPoller();
  clearInterval(staleTimer);
  glass.close();
  await slack?.stop();
  process.exit(0);
};
// 놓친 오류: Promise 거부는 기록만 하고 계속, 예외는 기록하고 종료 (Railway 가 다시 띄우고 경로는 디스크에서 이어 감)
process.on("unhandledRejection", (e) => log(`unhandledRejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
process.on("uncaughtException", (e) => {
  log(`uncaughtException (종료 후 재시작): ${e.stack ?? e.message}`);
  setTimeout(() => process.exit(1), 200);
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
