'use strict';

/* =========================================================
   오르멍 — 제주 오름 등반로 상황 공유 웹앱
   ---------------------------------------------------------
   1. 설정 / 기본 데이터
   2. 공용 도구 (저장, 요청, 날짜, 알림)
   3. 날씨 (기상청 API + 보조 API + 캐시) 와 신호등 판단
   4. 게시물 저장소 (Google Sheets / 체험 모드)
   5. 지도 (Leaflet) 와 오름 정보 패널
   6. 게시판 (오름 선택 → 목록 → 상태 변경)
   7. 게시물 작성 폼
   8. 화면 이동, 글자 크기, 시작
   ========================================================= */

/* ---------- 1. 설정 ---------- */
const CONFIG = {
  // 기상청 API허브 인증키 (요구사항 명세서 5장)
  // ※ 브라우저 코드에 들어간 키는 누구나 볼 수 있어요. 공개 배포 전에는 apps-script 쪽으로 옮기는 것을 권장해요.
  KMA_AUTH_KEY: 'voL3XGuWQ1uC91xrlgNbGA',

  // Google Apps Script 웹앱 주소 (README의 'Google Sheets 연결' 참고)
  // 비워 두면 '체험 모드'로 동작해 게시물이 이 브라우저에만 저장돼요.
  SHEET_API_URL: 'https://script.google.com/macros/s/AKfycbw3GqEATtN5uNJFJiKCwGtRWBqrkVFPSr9UpL_C6heUlf-ZLJx_AVdCFEBp8FKB3wB3mA/exec',

  REQUEST_TIMEOUT_MS: 8000,   // API 응답이 이 시간보다 늦으면 중단
  WEATHER_CACHE_MIN: 10,      // 같은 오름 날씨를 다시 부르지 않는 시간(분)
};

const STATUS = {
  OPEN: '해결 미완료',
  PROGRESS: '신고 완료 및 조치 중',
  DONE: '해결 완료',
};

const CATEGORIES = [
  { value: '등산로 훼손', example: '야자매트 밀림, 계단 파손 등' },
  { value: '불쾌감 유발', example: '음식물 쓰레기, 동물 사체 등' },
  { value: '제공된 정보와 불일치', example: '안내판·지도와 다른 현장 등' },
  { value: '기타', example: '그 밖의 불편' },
];

const KEYS = {
  font: 'ormung_font',
  favs: 'ormung_favorites',
  localPosts: 'ormung_posts_local_v3',
  postsCache: 'ormung_posts_cache_v2',
  seeded: 'ormung_seeded_v3',
  weather: (id) => `ormung_weather_${id}`,
};


/* ---------- 2. 공용 도구 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const pad = (n) => String(n).padStart(2, '0');

function escapeHTML(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// localStorage가 막혀 있어도(사파리 사생활 보호 모드 등) 앱이 멈추지 않도록 감쌉니다.
const storage = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  },
};

// 시간 제한이 있는 fetch — 응답이 늦으면 TIMEOUT 오류를 냅니다.
async function fetchWithTimeout(url, options = {}, timeout = CONFIG.REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error('HTTP_' + res.status);
    return res;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('TIMEOUT');
    if (!navigator.onLine) throw new Error('OFFLINE');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// 사용자의 기기 시간대와 관계없이 한국 시간(KST)으로 계산
function kst(date = new Date()) {
  const d = new Date(date.getTime() + 9 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), min: d.getUTCMinutes() };
}
function formatDateTime(value) {
  const date = new Date(value);
  if (isNaN(date)) return '';
  const p = kst(date);
  return `${p.y}.${pad(p.m)}.${pad(p.d)} ${pad(p.h)}:${pad(p.min)}`;
}
function formatClock(value) {
  const p = kst(new Date(value));
  return `${pad(p.h)}:${pad(p.min)}`;
}
function timeAgo(value) {
  const diff = (Date.now() - new Date(value).getTime()) / 1000;
  if (isNaN(diff)) return '';
  if (diff < 60) return '방금 전';
  if (diff < 3600) return `${Math.floor(diff / 60)}분 전`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}시간 전`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}일 전`;
  return formatDateTime(value).slice(0, 10);
}
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (v, unit, digits = 1) => (isNum(v) ? `${Number(v.toFixed(digits))}${unit}` : '정보 없음');

let toastTimer = null;
function showToast(message, type = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast is-show toast--${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 4500);
}

// 오류를 사용자가 이해하기 쉬운 문장으로 바꿉니다.
function friendlyError(err, what = '정보를', verb = '불러오지') {
  const code = (err && err.message) || '';
  if (code === 'OFFLINE' || !navigator.onLine) return `인터넷 연결이 끊어져 ${what} ${verb} 못했어요. 연결을 확인한 뒤 다시 시도해 주세요.`;
  if (code === 'TIMEOUT') return `서버 응답이 늦어지고 있어요. 잠시 후 다시 시도해 주세요.`;
  if (code === 'QUOTA') return '이 기기의 저장 공간이 가득 찼어요. 사진 없이 올리거나 사진을 빼고 다시 시도해 주세요.';
  if (code.startsWith('HTTP_')) return `서버에 문제가 생겨 ${what} ${verb} 못했어요. 잠시 후 다시 시도해 주세요.`;
  return `${what} ${verb} 못했어요. 잠시 후 다시 시도해 주세요.`;
}

const state = {
  mapFilter: { region: 'all', trail: false, parking: false, toilet: false, issue: false, fav: false },
  favs: new Set(),
  oreums: [],
  posts: [],
  postsStatus: 'loading', // loading | ok | stale | error
  selectedOreumId: null,
  map: null,
  markers: {},
  chart: null,
  board: { oreumId: null, filter: 'all' },
  font: 1,
  imageDataUrl: null,
  submitting: false,
  pendingStatus: null,
};

const findOreum = (id) => state.oreums.find((o) => o.id === id) || null;

/* ---------- 3. 날씨 ---------- */

// 위경도 → 기상청 격자(nx, ny) 변환 (기상청 공식 람베르트 정각원추도법)
function toKmaGrid(lat, lng) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0, SLAT2 = 60.0, OLON = 126.0, OLAT = 38.0, XO = 43, YO = 136;
  const DEG = Math.PI / 180;
  const re = RE / GRID;
  const slat1 = SLAT1 * DEG, slat2 = SLAT2 * DEG, olon = OLON * DEG, olat = OLAT * DEG;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = (Math.pow(sf, sn) * Math.cos(slat1)) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = (re * sf) / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * DEG * 0.5);
  ra = (re * sf) / Math.pow(ra, sn);
  let theta = lng * DEG - olon;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5) };
}

// 초단기실황은 매시 정각 자료가 약 40분 뒤에 나오므로 45분 전 기준 시각을 사용
function kmaBaseTime() {
  const p = kst(new Date(Date.now() - 45 * 60 * 1000));
  return { date: `${p.y}${pad(p.m)}${pad(p.d)}`, time: `${pad(p.h)}00` };
}

// 기상청 단기예보 조회서비스 — 초단기실황 (현재 기온·습도·풍속·강수)
async function fetchKmaNow(oreum) {
  const { nx, ny } = toKmaGrid(oreum.lat, oreum.lng);
  const base = kmaBaseTime();
  const url = 'https://apihub.kma.go.kr/api/typ02/openApi/VilageFcstInfoService_2.0/getUltraSrtNcst'
    + `?pageNo=1&numOfRows=100&dataType=JSON&base_date=${base.date}&base_time=${base.time}`
    + `&nx=${nx}&ny=${ny}&authKey=${encodeURIComponent(CONFIG.KMA_AUTH_KEY)}`;
  const res = await fetchWithTimeout(url);
  const data = await res.json();
  const items = data && data.response && data.response.body && data.response.body.items && data.response.body.items.item;
  if (!Array.isArray(items) || !items.length) throw new Error('KMA_EMPTY');
  const v = {};
  items.forEach((it) => { v[it.category] = parseFloat(it.obsrValue); });
  if (!isNum(v.T1H)) throw new Error('KMA_EMPTY');
  return {
    temp: v.T1H,
    humidity: isNum(v.REH) ? v.REH : null,
    wind: isNum(v.WSD) ? v.WSD : null,
    rain1h: isNum(v.RN1) ? v.RN1 : 0,
    pty: isNum(v.PTY) ? v.PTY : 0,
    code: null,
  };
}

// 보조 API (Open-Meteo) — 어제·오늘 날씨와 시간별 기온 그래프용, 기상청 실패 시 현재 날씨도 대신 제공
async function fetchOpenMeteo(oreum) {
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${oreum.lat}&longitude=${oreum.lng}`
    + '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation,weather_code'
    + '&hourly=temperature_2m,wind_speed_10m'
    + '&daily=weather_code,precipitation_sum,temperature_2m_max,temperature_2m_min,wind_speed_10m_max'
    + '&past_days=1&forecast_days=1&timezone=Asia%2FSeoul&wind_speed_unit=ms';
  const res = await fetchWithTimeout(url);
  const d = await res.json();
  if (!d.current || !d.daily || !d.daily.time) throw new Error('OM_EMPTY');
  const days = d.daily.time.map((date, i) => ({
    date,
    code: d.daily.weather_code[i],
    rain: d.daily.precipitation_sum[i],
    tmax: d.daily.temperature_2m_max[i],
    tmin: d.daily.temperature_2m_min[i],
    windMax: d.daily.wind_speed_10m_max[i],
  }));
  const today = days[days.length - 1];
  const hourly = (d.hourly && d.hourly.time ? d.hourly.time : [])
    .map((time, i) => ({ time, temp: d.hourly.temperature_2m[i], wind: d.hourly.wind_speed_10m[i] }))
    .filter((h) => h.time.startsWith(today.date));
  return {
    current: {
      temp: d.current.temperature_2m,
      humidity: d.current.relative_humidity_2m,
      wind: d.current.wind_speed_10m,
      rain1h: d.current.precipitation || 0,
      pty: null,
      code: d.current.weather_code,
    },
    yesterday: days.length > 1 ? days[0] : null,
    today,
    hourly,
  };
}

/* 날씨 가져오기 순서
   ① 10분 안에 불러온 기록이 있으면 그대로 사용
   ② 기상청 + 보조 API를 함께 요청 (현재 날씨는 기상청 우선)
   ③ 둘 다 실패하면 마지막으로 성공한 기록을 '지난 정보'로 표시
   ④ 그것도 없으면 오류 */
async function getWeather(oreum, force = false) {
  const key = KEYS.weather(oreum.id);
  const cached = storage.get(key, null);
  const fresh = cached && Date.now() - cached.savedAt < CONFIG.WEATHER_CACHE_MIN * 60000;
  if (!force && fresh) return { ...cached.data, savedAt: cached.savedAt, stale: false };

  if (!navigator.onLine) {
    if (cached) return { ...cached.data, savedAt: cached.savedAt, stale: true };
    throw new Error('OFFLINE');
  }

  const [kma, om] = await Promise.allSettled([fetchKmaNow(oreum), fetchOpenMeteo(oreum)]);
  const kmaOk = kma.status === 'fulfilled';
  const omData = om.status === 'fulfilled' ? om.value : null;

  if (!kmaOk && !omData) {
    if (cached) return { ...cached.data, savedAt: cached.savedAt, stale: true };
    throw (kma.reason || om.reason || new Error('WEATHER_FAIL'));
  }

  const data = {
    current: kmaOk ? { ...kma.value, code: omData ? omData.current.code : null } : omData.current,
    source: kmaOk ? '기상청 초단기실황' : 'Open-Meteo (기상청 연결 실패로 대신 표시)',
    yesterday: omData ? omData.yesterday : null,
    today: omData ? omData.today : null,
    hourly: omData ? omData.hourly : [],
  };
  const savedAt = Date.now();
  storage.set(key, { savedAt, data });
  return { ...data, savedAt, stale: false };
}

const WMO = {
  0: ['☀️', '맑음'], 1: ['🌤️', '대체로 맑음'], 2: ['⛅', '구름 조금'], 3: ['☁️', '흐림'],
  45: ['🌫️', '안개'], 48: ['🌫️', '짙은 안개'],
  51: ['🌦️', '약한 이슬비'], 53: ['🌦️', '이슬비'], 55: ['🌧️', '강한 이슬비'],
  56: ['🌧️', '어는 이슬비'], 57: ['🌧️', '어는 이슬비'],
  61: ['🌧️', '약한 비'], 63: ['🌧️', '비'], 65: ['🌧️', '강한 비'], 66: ['🌧️', '어는 비'], 67: ['🌧️', '어는 비'],
  71: ['🌨️', '약한 눈'], 73: ['🌨️', '눈'], 75: ['❄️', '많은 눈'], 77: ['🌨️', '싸락눈'],
  80: ['🌦️', '소나기'], 81: ['🌧️', '소나기'], 82: ['⛈️', '강한 소나기'], 85: ['🌨️', '눈 소나기'], 86: ['🌨️', '눈 소나기'],
  95: ['⛈️', '뇌우'], 96: ['⛈️', '우박 동반 뇌우'], 99: ['⛈️', '우박 동반 뇌우'],
};
const PTY = { 1: ['🌧️', '비'], 2: ['🌨️', '비 또는 눈'], 3: ['❄️', '눈'], 5: ['🌦️', '빗방울'], 6: ['🌨️', '빗방울·눈날림'], 7: ['❄️', '눈날림'] };
const RAIN_CODES = [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82];
const SNOW_CODES = [71, 73, 75, 77, 85, 86];
const STORM_CODES = [95, 96, 99];

function describeNow(c) {
  if (c.pty && PTY[c.pty]) return PTY[c.pty];
  if (c.code != null && WMO[c.code]) return WMO[c.code];
  if (c.rain1h > 0) return ['🌧️', '비'];
  return ['🌡️', '현재 관측값'];
}
function describeDay(day) {
  if (!day) return { icon: '❔', text: '정보 없음', extra: '' };
  const [icon, text] = WMO[day.code] || ['🌡️', '날씨'];
  const temps = isNum(day.tmin) && isNum(day.tmax) ? `${Math.round(day.tmin)}° / ${Math.round(day.tmax)}°` : '';
  const rain = isNum(day.rain) && day.rain > 0 ? ` · 강수 ${Number(day.rain.toFixed(1))}mm` : '';
  return { icon, text, extra: temps + rain };
}

/* 등반 신호등 판단 — 어제 날씨, 오늘 날씨, 기온, 풍속 기준
   빨간불(위험)  : 풍속 14m/s 이상, 1시간 강수 10mm 이상, 오늘 강수 30mm 이상, 33℃ 이상, -5℃ 이하, 뇌우
   노란불(주의)  : 풍속 9m/s 이상, 지금 비·눈, 오늘 강수 5mm 이상, 어제 강수 5mm 이상(젖은 바닥), 30℃ 이상, 0℃ 이하, 눈
   초록불(양호)  : 위 조건에 해당하지 않음 */
function evaluateSignal(w) {
  const c = w.current || {};
  const red = [];
  const yellow = [];
  const code = c.code != null ? c.code : (w.today ? w.today.code : null);
  const rainingNow = (c.pty && c.pty > 0) || c.rain1h > 0 || RAIN_CODES.includes(c.code) || SNOW_CODES.includes(c.code);

  if (isNum(c.wind)) {
    if (c.wind >= 14) red.push(`바람이 매우 강해요 (${fmt(c.wind, 'm/s')})`);
    else if (c.wind >= 9) yellow.push(`바람이 강한 편이에요 (${fmt(c.wind, 'm/s')})`);
  }
  if (c.rain1h >= 10) red.push('지금 비가 많이 내리고 있어요');
  else if (rainingNow) yellow.push('지금 비나 눈이 내리고 있어요');

  if (isNum(c.temp)) {
    if (c.temp >= 33) red.push('폭염 수준으로 더워요');
    else if (c.temp >= 30) yellow.push('더운 날씨예요. 물을 넉넉히 챙기세요');
    if (c.temp <= -5) red.push('매우 추워요. 길이 얼어 있을 수 있어요');
    else if (c.temp <= 0) yellow.push('영하의 날씨예요. 길이 미끄러울 수 있어요');
  }
  if (STORM_CODES.includes(code)) red.push('천둥·번개가 칠 수 있어요');
  if (w.today && isNum(w.today.rain)) {
    if (w.today.rain >= 30) red.push(`오늘 비가 많이 와요 (${fmt(w.today.rain, 'mm')})`);
    else if (w.today.rain >= 5 && !rainingNow) yellow.push(`오늘 비 소식이 있어요 (${fmt(w.today.rain, 'mm')})`);
  }
  if (w.yesterday && isNum(w.yesterday.rain) && w.yesterday.rain >= 5) {
    yellow.push(`어제 비가 와서(${fmt(w.yesterday.rain, 'mm')}) 바닥이 젖어 있을 수 있어요`);
  }

  if (red.length) return { level: 'red', title: '빨간불 · 위험', message: '오늘은 등반을 미루는 것이 좋아요.', reasons: red.concat(yellow) };
  if (yellow.length) return { level: 'yellow', title: '노란불 · 주의', message: '등반할 수 있지만 조심해 주세요.', reasons: yellow };
  return { level: 'green', title: '초록불 · 양호', message: '등반하기 좋은 날씨예요.', reasons: [] };
}

/* ---------- 4. 게시물 저장소 ---------- */

// 체험 모드: 이 브라우저(localStorage)에만 저장
const LocalStore = {
  async list() {
    if (!storage.get(KEYS.seeded, false)) {
      storage.set(KEYS.localPosts, samplePosts());
      storage.set(KEYS.seeded, true);
    }
    return storage.get(KEYS.localPosts, []);
  },
  async create(post, imageDataUrl) {
    const posts = storage.get(KEYS.localPosts, []);
    const saved = {
      ...post,
      id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      createdAt: new Date().toISOString(),
      imageUrl: imageDataUrl || '',
      status: STATUS.OPEN,
      statusUpdatedAt: '',
    };
    posts.unshift(saved);
    if (!storage.set(KEYS.localPosts, posts)) throw new Error('QUOTA');
    return saved;
  },
  async updateStatus(id, status) {
    const posts = storage.get(KEYS.localPosts, []);
    const post = posts.find((p) => p.id === id);
    if (!post) throw new Error('NOT_FOUND');
    post.status = status;
    post.statusUpdatedAt = new Date().toISOString();
    if (!storage.set(KEYS.localPosts, posts)) throw new Error('QUOTA');
    return post;
  },
};

// Google Sheets 모드: apps-script/Code.gs 를 웹앱으로 배포한 주소와 통신
// Content-Type을 text/plain으로 보내야 브라우저의 사전 요청(CORS preflight)이 생기지 않아요.
const RemoteStore = {
  async list() {
    const res = await fetchWithTimeout(`${CONFIG.SHEET_API_URL}?action=list&t=${Date.now()}`, {}, 15000);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'LIST_FAIL');
    return data.posts || [];
  },
  async send(payload) {
    const res = await fetchWithTimeout(CONFIG.SHEET_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
    }, 30000);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'SAVE_FAIL');
    return data;
  },
  async create(post, imageDataUrl) {
    let image = null;
    if (imageDataUrl) {
      const [meta, base64] = imageDataUrl.split(',');
      image = { type: (meta.match(/data:(.*?);/) || [])[1] || 'image/jpeg', data: base64 };
    }
    return (await this.send({ action: 'create', post, image })).post;
  },
  async updateStatus(id, status) {
    return (await this.send({ action: 'updateStatus', id, status })).post;
  },
};

const Store = () => (CONFIG.SHEET_API_URL ? RemoteStore : LocalStore);

function samplePosts() {
  const idOf = (name) => { const o = state.oreums.find((x) => x.name === name); return o ? o.id : ''; };
  const ago = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
  return [
    { id: 'sample1', createdAt: ago(3), nickname: '새벽산책(예시)', oreumId: idOf('새별오름'), oreumName: '새별오름', category: '등산로 훼손', content: '정상 가는 길 중간쯤 야자매트가 옆으로 밀려나 흙이 드러나 있어요. 비 온 뒤라 많이 미끄러워요.', imageUrl: '', status: STATUS.OPEN, statusUpdatedAt: '' },
    { id: 'sample2', createdAt: ago(27), nickname: '오름지기(예시)', oreumId: idOf('다랑쉬'), oreumName: '다랑쉬', category: '등산로 훼손', content: '주차장 쪽 입구에서 첫 번째 쉼터 사이 나무 계단 두 칸이 부서져 있어요.', imageUrl: '', status: STATUS.PROGRESS, statusUpdatedAt: ago(20) },
    { id: 'sample4', createdAt: ago(5), nickname: '구좌주민(예시)', oreumId: idOf('용눈이오름'), oreumName: '용눈이오름', category: '등산로 훼손', content: '비 온 뒤라 초입 흙길이 많이 패였어요. 물이 고여 있어 신발이 젖어요.', imageUrl: '', status: STATUS.OPEN, statusUpdatedAt: '' },
    { id: 'sample5', createdAt: ago(9), nickname: '걷는아빠(예시)', oreumId: idOf('다랑쉬'), oreumName: '다랑쉬', category: '불쾌감 유발', content: '탐방로 오른쪽 덤불 근처에 동물 사체로 보이는 것이 있어요. 아이와 함께 오시는 분은 주의해 주세요.', imageUrl: '', status: STATUS.OPEN, statusUpdatedAt: '' },
    { id: 'sample6', createdAt: ago(75), nickname: '금악댁(예시)', oreumId: idOf('금오름'), oreumName: '금오름', category: '제공된 정보와 불일치', content: '입구 안내판에는 화장실이 있다고 되어 있는데 공사 중이었어요. 지금은 다시 열렸어요.', imageUrl: '', status: STATUS.DONE, statusUpdatedAt: ago(30) },
    { id: 'sample3', createdAt: ago(50), nickname: '한라봉(예시)', oreumId: idOf('새별오름'), oreumName: '새별오름', category: '불쾌감 유발', content: '탐방로 옆에 음식물 쓰레기 봉투가 버려져 있었는데, 오늘 보니 치워졌어요.', imageUrl: '', status: STATUS.DONE, statusUpdatedAt: ago(5) },
  ];
}

function normalizePosts(list) {
  return (Array.isArray(list) ? list : [])
    .filter((p) => p && p.id)
    .map((p) => ({
      id: String(p.id),
      createdAt: p.createdAt || '',
      nickname: String(p.nickname || '익명'),
      oreumId: String(p.oreumId || ''),
      oreumName: String(p.oreumName || ''),
      category: String(p.category || '기타'),
      content: String(p.content || ''),
      imageUrl: String(p.imageUrl || ''),
      sensitive: ['Y', 'true'].includes(String(p.sensitive)),
      status: [STATUS.OPEN, STATUS.PROGRESS, STATUS.DONE].includes(p.status) ? p.status : STATUS.OPEN,
      statusUpdatedAt: p.statusUpdatedAt || '',
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)); // 최신순
}

async function loadPosts(notify = true) {
  state.postsStatus = 'loading';
  if (isBoardVisible()) renderBoard();
  try {
    const list = await Store().list();
    state.posts = normalizePosts(list);
    state.postsStatus = 'ok';
    if (CONFIG.SHEET_API_URL) storage.set(KEYS.postsCache, state.posts);
  } catch (err) {
    const cached = storage.get(KEYS.postsCache, null);
    if (cached) {
      state.posts = normalizePosts(cached);
      state.postsStatus = 'stale';
      if (notify) showToast('게시물을 새로 불러오지 못해 마지막으로 저장된 목록을 보여드려요.', 'warn');
    } else {
      state.posts = [];
      state.postsStatus = 'error';
      if (notify) showToast(friendlyError(err, '게시물을'), 'error');
    }
  }
  afterPostsChanged();
}

function unresolvedCount(oreumId) {
  return state.posts.filter((p) => p.status !== STATUS.DONE && (!oreumId || p.oreumId === oreumId)).length;
}

function afterPostsChanged() {
  renderMarkers();
  renderRecentPosts();
  const countEl = $('#panelIssueCount');
  if (countEl && state.selectedOreumId) {
    const n = unresolvedCount(state.selectedOreumId);
    countEl.textContent = `${n}건`;
    countEl.classList.toggle('zero', n === 0);
  }
  if (!state.selectedOreumId) renderEmptyPanel();
  if (isBoardVisible()) renderBoard();
}

/* ---------- 즐겨찾기 ---------- */
// 이 기기(브라우저)에만 저장돼요. 로그인이 없어서 다른 기기와는 공유되지 않아요.
const isFav = (id) => state.favs.has(id);
// 받침이 있으면 '을', 없으면 '를'
const eulReul = (word) => {
  const c = word.charCodeAt(word.length - 1);
  return c >= 0xac00 && c <= 0xd7a3 && (c - 0xac00) % 28 !== 0 ? '을' : '를';
};

function favButtonHTML(o, extraClass = '') {
  const on = isFav(o.id);
  return `<button type="button" class="fav-btn${on ? ' is-on' : ''} ${extraClass}" data-action="fav" data-id="${escapeHTML(o.id)}"
    aria-pressed="${on}" aria-label="${escapeHTML(o.name)} 즐겨찾기 ${on ? '해제' : '추가'}">
    <span class="fav-star" aria-hidden="true">${on ? '★' : '☆'}</span><span class="fav-text">${on ? '즐겨찾기됨' : '즐겨찾기'}</span>
  </button>`;
}

function toggleFavorite(id) {
  const o = findOreum(id);
  if (!o) return;
  if (state.favs.has(id)) state.favs.delete(id); else state.favs.add(id);
  const on = state.favs.has(id);
  if (!storage.set(KEYS.favs, Array.from(state.favs))) {
    showToast('이 브라우저에서는 즐겨찾기를 저장할 수 없어요. (사생활 보호 모드 등)', 'warn');
  } else {
    showToast(on ? `⭐ ${o.name}${eulReul(o.name)} 즐겨찾기에 넣었어요.` : `${o.name}${eulReul(o.name)} 즐겨찾기에서 뺐어요.`, on ? 'ok' : 'info');
  }
  // 화면에 있는 같은 오름의 즐겨찾기 버튼 모두 갱신
  $$(`[data-action="fav"][data-id="${CSS.escape(id)}"]`).forEach((b) => {
    b.outerHTML = favButtonHTML(o, b.classList.contains('fav-btn--icon') ? 'fav-btn--icon' : '');
  });
  renderMarkers();
  if (!state.selectedOreumId) renderEmptyPanel();
  if (!$('#pickModal').hidden) renderBoardSelect();
}

function favListHTML() {
  const favs = state.oreums.filter((o) => isFav(o.id)).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  return `<div class="card fav-card">
    <h3>⭐ 즐겨찾기한 오름</h3>
    ${favs.length
      ? `<ul class="hot-list">${favs.map((o) => {
          const n = unresolvedCount(o.id);
          return `<li><button type="button" data-action="select-oreum" data-id="${escapeHTML(o.id)}"><span>⭐ ${escapeHTML(o.name)}</span>${n ? `<span class="badge badge-open">문제 ${n}건</span>` : '<span class="badge badge-yes">이상 없음</span>'}</button></li>`;
        }).join('')}</ul>`
      : '<p class="muted small">오름 정보 칸의 <b>☆ 즐겨찾기</b> 버튼을 누르면 자주 가는 오름이 여기에 모여요.</p>'}
  </div>`;
}

/* ---------- 게시물 음성으로 듣기 ---------- */
// 브라우저에 들어 있는 음성 읽기(Web Speech API)를 써요. 인터넷이 없어도 되는 기기가 많아요.
const TTS = {
  supported: 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window,
  currentId: null,
  voice: null,
  warned: false,
  init() {
    if (!this.supported) { document.documentElement.classList.add('no-tts'); return; }
    const pick = () => {
      const voices = window.speechSynthesis.getVoices();
      this.voice = voices.find((v) => /^ko(-|_|$)/i.test(v.lang)) || null;
    };
    pick();
    window.speechSynthesis.onvoiceschanged = pick;
    window.addEventListener('pagehide', () => this.stop());
  },
  speak(id, text) {
    if (!this.supported) { showToast('이 브라우저는 음성 읽기를 지원하지 않아요. Chrome, Edge, Safari 최신 버전에서 써 주세요.', 'warn'); return; }
    this.stop(false);
    // 긴 글을 한 번에 읽으면 중간에 끊기는 브라우저가 있어 문장 단위로 나눠 읽어요.
    const parts = (text.match(/[^.!?。\n]+[.!?。]?/g) || [text]).map((t) => t.trim()).filter(Boolean);
    if (!this.voice && !this.warned && window.speechSynthesis.getVoices().length) {
      this.warned = true;
      showToast('이 기기에 한국어 음성이 없어 발음이 어색할 수 있어요.', 'warn');
    }
    this.currentId = id;
    updateSpeakButtons();
    parts.forEach((part, i) => {
      const u = new SpeechSynthesisUtterance(part);
      u.lang = 'ko-KR';
      if (this.voice) u.voice = this.voice;
      u.rate = 0.9; // 어르신도 알아듣기 쉽게 조금 천천히
      u.pitch = 1;
      if (i === parts.length - 1) u.onend = () => { if (this.currentId === id) this.stop(false); };
      u.onerror = (e) => {
        if (e.error === 'interrupted' || e.error === 'canceled') return;
        if (this.currentId === id) { this.stop(false); showToast('음성으로 읽지 못했어요. 잠시 후 다시 눌러 주세요.', 'error'); }
      };
      window.speechSynthesis.speak(u);
    });
  },
  stop(cancel = true) {
    if (!this.supported) return;
    if (cancel || this.currentId) window.speechSynthesis.cancel();
    this.currentId = null;
    updateSpeakButtons();
  },
};

function speakButtonHTML(id) {
  const on = TTS.currentId === id;
  return `<button type="button" class="btn btn-listen btn-xs${on ? ' is-speaking' : ''}" data-action="speak-post" data-id="${escapeHTML(id)}"
    aria-pressed="${on}">${on ? '⏹ 멈추기' : '🔊 듣기'}</button>`;
}
function updateSpeakButtons() {
  $$('[data-action="speak-post"]').forEach((b) => {
    const on = TTS.currentId === b.dataset.id;
    b.classList.toggle('is-speaking', on);
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? '⏹ 멈추기' : '🔊 듣기';
  });
}
function postSpeechText(p) {
  const where = p.oreumName ? `${p.oreumName} 게시물입니다.` : '오름을 정하지 않은 게시물입니다.';
  return `${where} 처리 상태는 ${p.status}, 피해 종류는 ${p.category}입니다. ${p.content} ${p.nickname} 님이 ${timeAgo(p.createdAt)} 올렸습니다.`;
}
function toggleSpeakPost(id) {
  if (TTS.currentId === id) { TTS.stop(); return; }
  const p = state.posts.find((x) => x.id === id);
  if (p) TTS.speak(id, postSpeechText(p));
}

/* ---------- 5. 지도와 오름 정보 패널 ---------- */

const MOUNTAIN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 19 9.5 7l4 6 2.5-3.5L22 19z" fill="#fff"/></svg>';

function initMap() {
  if (!window.L) {
    renderMapFallback('지도를 불러오지 못했어요. 인터넷 연결을 확인해 주세요. 아래 목록에서 오름을 골라도 정보를 볼 수 있어요.');
    return;
  }
  try {
    const map = L.map('map', { zoomControl: true, markerZoomAnimation: false }).setView([33.38, 126.56], 10);
    state.map = map;
    addTileLayer();
    map.on('zoomend', updateLabelVisibility);
    updateLabelVisibility();
    renderMarkers();
  } catch (err) {
    renderMapFallback('지도를 표시하는 중 문제가 생겼어요. 아래 목록에서 오름을 골라 주세요.');
  }
}

/* 지도 그림(타일) 서버 목록 — 앞 서버가 막히면(403 등) 다음 서버로 자동 전환
   - OpenStreetMap: 로컬 서버(http://)로 열면 잘 되지만, 파일을 더블클릭해서(file://) 열면 403으로 막혀요.
   - Esri: 키 없이 쓸 수 있고 file://로 열어도 대체로 잘 나와요.
   그래서 file://로 열었을 때는 Esri를 먼저 써요. */
const OSM_TILES = {
  name: 'OpenStreetMap',
  url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  options: {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  },
};
const ESRI_TILES = {
  name: 'Esri',
  url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
  options: {
    maxZoom: 19,
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors, and the GIS user community',
  },
};
const TILE_PROVIDERS = location.protocol === 'file:' ? [ESRI_TILES, OSM_TILES] : [OSM_TILES, ESRI_TILES];

// 타일 레이어는 하나만 두고, 막히면 주소(URL)만 다음 서버로 바꿔요.
// (레이어를 지웠다 다시 붙이면 확대 중에 Leaflet 오류가 날 수 있어요)
function addTileLayer() {
  if (!state.map) return;
  let index = 0;
  let errors = 0;
  let loaded = 0;
  let gaveUp = false;
  const first = TILE_PROVIDERS[0];
  const layer = L.tileLayer(first.url, first.options).addTo(state.map);
  layer.on('tileload', () => { loaded += 1; });
  layer.on('tileerror', () => {
    errors += 1;
    if (errors < 4 || loaded > 0 || gaveUp) return; // 그림이 하나도 안 나오고 오류가 쌓일 때만 전환
    const ctrl = state.map.attributionControl;
    if (index + 1 < TILE_PROVIDERS.length) {
      if (ctrl) ctrl.removeAttribution(TILE_PROVIDERS[index].options.attribution);
      index += 1;
      errors = 0;
      if (ctrl) ctrl.addAttribution(TILE_PROVIDERS[index].options.attribution);
      layer.setUrl(TILE_PROVIDERS[index].url);
    } else {
      gaveUp = true;
      showToast('지도 그림을 불러오지 못했어요. 오름 위치 표시와 정보 보기는 그대로 쓸 수 있어요.', 'warn');
    }
  });
}

function renderMapFallback(message) {
  $('#map').hidden = true;
  const box = $('#mapFallback');
  box.hidden = false;
  const list = state.oreums.filter((o) => o.trail);
  box.innerHTML = `<p class="fallback-msg">🗺️ ${escapeHTML(message)}</p>
    <p class="muted small">탐방로가 있는 오름 ${list.length}곳이에요. 다른 오름은 위의 이름 검색으로 찾아 주세요.</p>
    <div class="fallback-list">${list.map((o) =>
      `<button type="button" class="btn btn-secondary btn-sm" data-action="select-oreum" data-id="${escapeHTML(o.id)}">${escapeHTML(o.name)}</button>`
    ).join('')}</div>`;
}

/* ----- 지도 필터 ----- */
const hasCoord = (o) => isNum(o.lat) && isNum(o.lng);
// 지도에는 '탐방로가 설치된 오름현황'에 있는 오름만 표시해요. (나머지는 이름 검색으로 정보만 볼 수 있어요)
const onMap = (o) => hasCoord(o) && o.trail;

function passesFilter(o) {
  const f = state.mapFilter;
  if (f.region !== 'all' && o.city !== f.region) return false;
  if (f.parking && o.parking !== true) return false;
  if (f.toilet && o.toilet !== true) return false;
  if (f.issue && unresolvedCount(o.id) === 0) return false;
  if (f.fav && !isFav(o.id)) return false;
  return true;
}

function updateMapCount(shown) {
  const f = state.mapFilter;
  const parts = [`탐방로가 설치된 오름 <b>${shown}곳</b>을 지도에 표시하고 있어요.`];
  if (f.parking || f.toilet) parts.push('주차장·화장실 정보는 서귀포시 오름만 있어요.');
  if (shown === 0) parts.push('조건을 줄여 보세요.');
  $('#mapCount').innerHTML = parts.join(' ');
}

function toggleMapFilter(name) {
  state.mapFilter[name] = !state.mapFilter[name];
  $$('[data-mapfilter]').forEach((b) => {
    const on = !!state.mapFilter[b.dataset.mapfilter];
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  renderMarkers(true);
}

function setRegion(region) {
  state.mapFilter.region = region;
  $$('[data-region]').forEach((b) => {
    const on = b.dataset.region === region;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  renderMarkers(true);
}

/* ----- 마커 ----- */
function markerHTML(o, count, selected) {
  const cls = ['oreum-marker'];
  if (o.restriction) cls.push('is-closed');
  else if (o.trail) cls.push('is-trail');
  else cls.push('is-plain');
  if (o.approx) cls.push('is-approx');
  if (selected) cls.push('is-selected');
  const inner = o.restriction ? '<span class="m-x" aria-hidden="true">✕</span>' : MOUNTAIN_SVG;
  return `<div class="${cls.join(' ')}">${inner}${count ? `<span class="count">${count}</span>` : ''}${isFav(o.id) ? '<span class="m-fav" aria-hidden="true">★</span>' : ''}</div>`
    + `<span class="m-label">${escapeHTML(o.name)}</span>`;
}

// fit=true 이면 필터 결과가 모두 보이도록 지도 범위를 맞춤
function renderMarkers(fit = false) {
  if (!state.map) return;
  Object.values(state.markers).forEach((m) => { m.closeTooltip(); m.off(); m.remove(); });
  state.markers = {};
  const shown = [];
  state.oreums.forEach((o) => {
    if (!onMap(o)) return;
    const selected = o.id === state.selectedOreumId;
    if (!selected && !passesFilter(o)) return;
    const count = unresolvedCount(o.id);
    const big = true;
    const size = 34;
    const icon = L.divIcon({
      className: `oreum-marker-wrap${big ? '' : ' is-small'}`,
      html: markerHTML(o, count, selected),
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
    const marker = L.marker([o.lat, o.lng], {
      icon,
      title: o.name,
      alt: `${o.name}${count ? `, 해결 안 된 문제 ${count}건` : ''}`,
      keyboard: true,
      zIndexOffset: selected ? 2000 : count * 50 + (o.trail ? 10 : 0),
    }).addTo(state.map);
    marker.bindTooltip(
      `<b>${escapeHTML(o.name)}</b><br>${escapeHTML(o.city)} · 해발 ${Math.round(o.elev)}m${count ? `<br>⚠️ 해결 안 된 문제 ${count}건` : ''}`,
      { direction: 'top', offset: [0, -size / 2 - 2], className: 'oreum-tooltip' }
    );
    marker.on('click', () => selectOreum(o.id, { pan: false }));
    state.markers[o.id] = marker;
    if (passesFilter(o)) shown.push(o);
  });
  updateMapCount(shown.length);
  if (fit && shown.length) {
    const bounds = L.latLngBounds(shown.map((o) => [o.lat, o.lng]));
    state.map.fitBounds(bounds.pad(0.15), { maxZoom: 13 });
  }
}

function updateLabelVisibility() {
  if (!state.map) return;
  $('#map').classList.toggle('show-labels', state.map.getZoom() >= 12);
}

/* ----- 오름 이름 검색 ----- */
function setupMapSearch() {
  const input = $('#mapSearch');
  const list = $('#mapSearchResults');
  $('#oreumTotal').textContent = `(전체 ${state.oreums.length}곳)`;
  let active = -1;

  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const render = () => {
    const q = input.value.replace(/\s/g, '');
    if (!q) { close(); return; }
    const found = state.oreums
      .filter((o) => o.name.replace(/\s/g, '').includes(q))
      .sort((a, b) => (b.name.startsWith(q) - a.name.startsWith(q)) || (b.trail - a.trail) || a.name.localeCompare(b.name, 'ko'))
      .slice(0, 8);
    list.innerHTML = found.length
      ? found.map((o, i) => `<li role="option" id="sr-${i}"><button type="button" data-action="select-oreum" data-id="${escapeHTML(o.id)}">
          <span class="sr-name">${isFav(o.id) ? '⭐ ' : ''}${escapeHTML(o.name)}</span>
          <span class="sr-sub">${escapeHTML(o.address)}${o.trail ? ' · 🥾 탐방로' : ''}${onMap(o) ? '' : ' · 지도에 없음'}</span>
        </button></li>`).join('')
      : `<li class="sr-empty">‘${escapeHTML(input.value)}’ 이름의 오름을 찾지 못했어요.</li>`;
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
  };
  input.addEventListener('input', render);
  input.addEventListener('focus', () => { if (input.value) render(); });
  input.addEventListener('keydown', (e) => {
    const items = $$('button', list);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((b, i) => b.classList.toggle('is-active', i === active));
      items[active].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = items[active >= 0 ? active : 0];
      if (target) target.click();
    } else if (e.key === 'Escape') {
      close();
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) close();
    else if (e.target.closest('#mapSearchResults button')) { close(); input.value = ''; input.blur(); }
  });
}

function selectOreum(id, { pan = true } = {}) {
  const oreum = findOreum(id);
  if (!oreum) return;
  if (!isMapVisible()) navigate('#map');
  state.selectedOreumId = id;
  // 필터 때문에 숨겨진 오름도 선택하면 보이도록 renderMarkers가 처리
  renderMarkers();
  if (state.map && pan && onMap(oreum)) {
    state.map.setView([oreum.lat, oreum.lng], Math.max(state.map.getZoom(), 13), { animate: true });
  }
  if (!oreum.trail) showToast('탐방로가 설치되지 않은 오름이라 지도에는 표시하지 않고 정보만 보여드려요.', 'info');
  else if (!hasCoord(oreum)) showToast('이 오름은 지도 위치 정보가 없어서 정보만 보여드려요.', 'info');
  renderOreumPanel(oreum);
  if (window.matchMedia('(max-width: 959px)').matches) {
    $('#oreumPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function clearSelection() {
  state.selectedOreumId = null;
  destroyChart();
  renderMarkers();
  renderEmptyPanel();
}

function renderEmptyPanel() {
  const withCoord = state.oreums.filter(onMap).length;
  const trail = state.oreums.filter((o) => o.trail).length;
  const hot = state.oreums
    .map((o) => ({ o, n: unresolvedCount(o.id) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 5);
  const closed = state.oreums.filter((o) => o.restriction);
  $('#oreumPanel').innerHTML = `
    <div class="card panel-empty">
      <h2>👆 지도에서 오름을 눌러 보세요</h2>
      <p class="muted">오름의 날씨, 등반하기 좋은지 알려 주는 신호등, 높이와 모양, 편의시설, 해결되지 않은 문제를 볼 수 있어요.</p>
      <ul class="signal-guide">
        <li><span class="dot dot-green"></span><span><b>초록불</b> 등반하기 좋아요</span></li>
        <li><span class="dot dot-yellow"></span><span><b>노란불</b> 조심해서 다녀오세요</span></li>
        <li><span class="dot dot-red"></span><span><b>빨간불</b> 오늘은 미루는 게 좋아요</span></li>
      </ul>
      <div class="summary-grid">
        <div><b>${state.oreums.length}</b><span>제주 오름</span></div>
        <div><b>${trail}</b><span>탐방로 설치</span></div>
        <div><b>${withCoord}</b><span>지도 표시</span></div>
      </div>
    </div>
    ${favListHTML()}
    <div class="card">
      <h3>⚠️ 해결 안 된 문제가 있는 오름</h3>
      ${state.postsStatus === 'loading'
        ? '<div class="loading"><span class="spinner"></span>게시물을 불러오는 중이에요…</div>'
        : hot.length
          ? `<ul class="hot-list">${hot.map(({ o, n }) =>
              `<li><button type="button" data-action="select-oreum" data-id="${escapeHTML(o.id)}"><span>⛰️ ${escapeHTML(o.name)}</span><span class="badge badge-open">${n}건</span></button></li>`
            ).join('')}</ul>`
          : '<p class="muted">지금은 해결 안 된 문제가 올라온 오름이 없어요. 🌿</p>'}
    </div>
    ${closed.length ? `<div class="card">
      <h3>⛔ 지금 출입이 통제된 오름</h3>
      <ul class="hot-list">${closed.map((o) =>
        `<li><button type="button" data-action="select-oreum" data-id="${escapeHTML(o.id)}"><span>${escapeHTML(o.name)}</span><span class="badge badge-warn">휴식년제</span></button></li>`
      ).join('')}</ul>
    </div>` : ''}`;
}

/* ----- 오름 정보 해설 ----- */
function shapeHint(shape) {
  const s = String(shape || '');
  if (s.startsWith('원추형')) return '고깔(원뿔)처럼 봉긋하게 솟은 모양이에요.';
  if (s.startsWith('원형')) return '꼭대기에 둥근 분화구(굼부리)가 있는 모양이에요.';
  if (s.startsWith('말굽형')) {
    const dir = (s.match(/\((.+?)\)/) || [])[1];
    return `분화구 한쪽이 터져 말굽처럼 생긴 모양이에요.${dir ? ` 터진 쪽은 ${dir}이에요.` : ''}`;
  }
  if (s.startsWith('복합형')) return '여러 모양의 분화구가 섞여 있는 모양이에요.';
  return '';
}
function difficulty(rel) {
  if (!isNum(rel)) return null;
  if (rel < 50) return { level: 1, text: '가벼움', hint: '오르는 높이가 낮아 가볍게 다녀올 수 있어요.' };
  if (rel < 100) return { level: 2, text: '보통', hint: '꾸준한 오르막이 있어요. 천천히 오르세요.' };
  if (rel < 150) return { level: 3, text: '조금 힘듦', hint: '오르막이 길어요. 쉬어 가며 오르세요.' };
  return { level: 4, text: '힘듦', hint: '높고 가팔라요. 물과 등산화를 꼭 챙기세요.' };
}
function formatArea(m2) {
  if (!isNum(m2) || m2 <= 0) return '정보 없음';
  const fields = Math.round(m2 / 7140); // 축구장 약 7,140㎡
  const main = m2 >= 10000 ? `${(m2 / 10000).toFixed(1)}만㎡` : `${m2.toLocaleString('ko-KR')}㎡`;
  return fields >= 1 ? `${main} (축구장 약 ${fields}개)` : main;
}
function distanceKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function nearbyOreums(o, n = 4) {
  if (!hasCoord(o)) return [];
  return state.oreums
    .filter((x) => x.id !== o.id && onMap(x))
    .map((x) => ({ o: x, km: distanceKm(o, x) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, n);
}
// 위치 정보가 없는 오름은 행정시 중심 날씨로 대신 보여줌
const CITY_CENTER = { 제주시: { lat: 33.4996, lng: 126.5312 }, 서귀포시: { lat: 33.2541, lng: 126.5601 } };
function weatherTarget(o) {
  if (hasCoord(o)) return { id: o.id, lat: o.lat, lng: o.lng, cityFallback: false };
  const c = CITY_CENTER[o.city] || CITY_CENTER['제주시'];
  return { id: `city_${o.city}`, lat: c.lat, lng: c.lng, cityFallback: true };
}

function renderOreumPanel(o) {
  destroyChart();
  const n = unresolvedCount(o.id);
  const diff = difficulty(o.rel);
  const meta = window.OREUM_META || {};
  const near = nearbyOreums(o);

  const facility = (o.parking === undefined && o.toilet === undefined)
    ? '<span class="muted">정보 없음 <small>(주차장·화장실 자료는 서귀포시 오름만 있어요)</small></span>'
    : `<span class="badge ${o.parking ? 'badge-yes' : 'badge-no'}">🅿️ 주차장 ${o.parking ? '있음' : '없음'}</span>
       <span class="badge ${o.toilet ? 'badge-yes' : 'badge-no'}">🚻 화장실 ${o.toilet ? '있음' : '없음'}</span>`;

  const routes = (o.routes || []).map((r) =>
    `<span class="badge ${r.open === '개방' ? 'badge-yes' : 'badge-open'}">${escapeHTML(r.section)} ${escapeHTML(r.open)}${r.note ? ` (${escapeHTML(r.note)})` : ''}</span>`
  ).join(' ');

  const sources = [meta.status];
  if (o.trail) sources.push(meta.trail);
  if (o.desc) sources.push(meta.desc);
  if (o.parking !== undefined) sources.push(meta.facility);
  if (o.routes) sources.push(meta.route);
  if (o.groups) sources.push(meta.group);

  const kakao = hasCoord(o)
    ? `https://map.kakao.com/link/to/${encodeURIComponent(o.name)},${o.lat},${o.lng}`
    : `https://map.kakao.com/?q=${encodeURIComponent(`제주 ${o.name}`)}`;

  $('#oreumPanel').innerHTML = `
    <div class="panel-head">
      <div>
        <p class="eyebrow">📍 ${escapeHTML(o.city)}${o.shape ? ` · ${escapeHTML(o.shape)}` : ''}</p>
        <h2>${escapeHTML(o.name)}</h2>
        <div class="head-badges">
          ${o.trail ? '<span class="badge badge-yes">🥾 탐방로 설치</span>' : '<span class="badge badge-no">탐방로 설치 목록에 없음</span>'}
          ${o.restriction ? '<span class="badge badge-warn">⛔ 출입 통제</span>' : ''}
          ${o.approx ? '<span class="badge badge-no">지도 위치 대략값</span>' : ''}
          ${o.trail && !hasCoord(o) ? '<span class="badge badge-no">지도 위치 정보 없음</span>' : ''}
          ${!o.trail ? '<span class="badge badge-no">지도에 표시 안 함</span>' : ''}
        </div>
      </div>
      <div class="panel-head-actions">
        ${favButtonHTML(o)}
        <button type="button" class="icon-btn" data-action="close-panel" aria-label="오름 정보 닫기">✕</button>
      </div>
    </div>

    ${o.restriction ? `<p class="restrict-note restrict-strong">⛔ <b>${escapeHTML(o.restriction)}</b><br>현장 안내판과 통제선을 꼭 지켜 주세요.</p>` : ''}

    <div id="signalBox" class="signal">
      <div class="signal-lights" aria-hidden="true"><span class="light light-red"></span><span class="light light-yellow"></span><span class="light light-green"></span></div>
      <div class="signal-text"><div class="loading"><span class="spinner"></span>등반 신호를 확인하는 중…</div></div>
    </div>

    <div id="weatherBox" class="card weather-card">
      <h3>🌤️ 날씨</h3>
      <div class="loading"><span class="spinner"></span>날씨를 불러오는 중이에요…</div>
    </div>

    <div class="card">
      <h3>⛰️ 오름 한눈에</h3>
      <div class="height-visual" aria-hidden="true">
        <div class="hv-bar"><span class="hv-base" style="height:${Math.max(8, Math.min(100, (o.elev - o.rel) / 9))}%"></span><span class="hv-climb" style="height:${Math.max(6, Math.min(100, o.rel / 9))}%"></span></div>
        <div class="hv-text">
          <p><span class="hv-key hv-key-climb"></span> 직접 오르는 높이 <b>${fmt(o.rel, 'm', 0)}</b></p>
          <p><span class="hv-key hv-key-base"></span> 산기슭까지의 높이 <b>${fmt(o.elev - o.rel, 'm', 0)}</b></p>
          <p class="muted small">해발 높이(정상) ${fmt(o.elev, 'm', 1)}</p>
        </div>
      </div>
      ${diff ? `<div class="difficulty diff-${diff.level}">
        <span class="diff-dots" aria-hidden="true">${[1, 2, 3, 4].map((i) => `<i class="${i <= diff.level ? 'on' : ''}"></i>`).join('')}</span>
        <div><b>오르기 ${diff.text}</b><span>${diff.hint}</span></div>
      </div>` : ''}
      <dl class="info-list">
        <div><dt>모양</dt><dd>${escapeHTML(o.shape || '정보 없음')}${shapeHint(o.shape) ? `<br><small class="muted">${shapeHint(o.shape)}</small>` : ''}</dd></div>
        <div><dt>넓이</dt><dd>${formatArea(o.area)}</dd></div>
      </dl>
      ${o.desc ? `<p class="desc">${escapeHTML(o.desc)}</p>` : ''}
      <p class="muted small">※ 오르기 정도는 ‘직접 오르는 높이(비고)’로만 나눈 참고용이에요. 길 상태에 따라 달라질 수 있어요.</p>
    </div>

    <div class="card info-card">
      <h3>ℹ️ 이용 정보</h3>
      <dl class="info-list">
        <div><dt>위치</dt><dd>${escapeHTML(o.address || '주소 정보 없음')}</dd></div>
        <div><dt>탐방로</dt><dd>${o.trail ? '<span class="badge badge-yes">✔ 설치됨</span>' : '<span class="badge badge-no">설치 목록에 없음</span>'}</dd></div>
        ${routes ? `<div><dt>등산로</dt><dd>${routes}</dd></div>` : ''}
        <div><dt>편의시설</dt><dd class="badge-wrap">${facility}</dd></div>
        ${o.groups ? `<div><dt>돌보는 단체</dt><dd>${o.groups.map(escapeHTML).join(', ')}<br><small class="muted">1단체 1오름 가꾸기 지정 단체</small></dd></div>` : ''}
        <div><dt>해결 안 된 문제</dt><dd><strong id="panelIssueCount" class="issue-count${n === 0 ? ' zero' : ''}">${n}건</strong></dd></div>
      </dl>
    </div>

    <p class="restrict-note">※ 오름은 개인 사유지이거나 야생동물 서식지 보호 등의 이유로 등반이 제한될 수 있어요. 출입 통제 안내가 있으면 꼭 따라 주세요.</p>

    <div class="panel-actions">
      <button type="button" class="btn btn-secondary" data-action="view-posts" data-id="${escapeHTML(o.id)}">📋 이 오름 게시물 보기</button>
      <button type="button" class="btn btn-primary" data-action="open-write" data-id="${escapeHTML(o.id)}">✏️ 이 오름 제보하기</button>
      <a class="btn btn-ghost span-2" href="${kakao}" target="_blank" rel="noopener">🧭 카카오맵으로 길찾기</a>
    </div>

    ${near.length ? `<div class="card">
      <h3>📌 가까운 오름</h3>
      <ul class="near-list">${near.map(({ o: x, km }) =>
        `<li><button type="button" data-action="select-oreum" data-id="${escapeHTML(x.id)}">
          <span>⛰️ ${escapeHTML(x.name)}${x.trail ? ' <small>🥾</small>' : ''}</span><span class="muted">${km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(1)}km`}</span>
        </button></li>`).join('')}</ul>
    </div>` : ''}

    <details class="card rain-radar" id="radarBox">
      <summary>🌧️ 강수 예측 영상 보기 (기상청)</summary>
      <div class="radar-body"></div>
    </details>

    <details class="card source-box">
      <summary>📚 이 정보의 출처</summary>
      <ul>${sources.filter(Boolean).map((s) => `<li>${escapeHTML(s)}</li>`).join('')}</ul>
      ${o.approx ? '<p class="muted small">이 오름은 공공데이터에 좌표가 없어 지도 위치를 대략적으로 표시했어요.</p>' : ''}
    </details>`;

  $('#radarBox').addEventListener('toggle', onRadarToggle);
  loadWeatherInto(o.id);
}

let weatherRequestId = 0;
async function loadWeatherInto(oreumId, force = false) {
  const oreum = findOreum(oreumId);
  if (!oreum) return;
  const target = weatherTarget(oreum);
  const requestId = ++weatherRequestId;
  const box = $('#weatherBox');
  if (force && box) box.innerHTML = '<h3>🌤️ 날씨</h3><div class="loading"><span class="spinner"></span>날씨를 다시 불러오는 중이에요…</div>';
  try {
    const w = await getWeather(target, force);
    if (requestId !== weatherRequestId || state.selectedOreumId !== oreumId) return; // 다른 오름을 눌렀으면 무시
    renderWeather(w, target);
    renderSignal(evaluateSignal(w));
  } catch (err) {
    if (requestId !== weatherRequestId || state.selectedOreumId !== oreumId) return;
    $('#weatherBox').innerHTML = `
      <h3>🌤️ 날씨</h3>
      <div class="error-box">
        <strong>날씨 정보를 불러오지 못했어요.</strong>
        ${escapeHTML(friendlyError(err, '날씨를'))}
        <br><button type="button" class="btn btn-secondary btn-sm" data-action="refresh-weather">🔄 다시 시도</button>
      </div>`;
    const sig = $('#signalBox');
    sig.className = 'signal';
    $('.signal-text', sig).innerHTML = '<h3>신호 확인 불가</h3><p>날씨 정보가 없어 등반 신호를 판단할 수 없어요. 현장 날씨를 꼭 확인해 주세요.</p>';
  }
}

function renderSignal(sig) {
  const box = $('#signalBox');
  if (!box) return;
  box.className = `signal signal--${sig.level}`;
  $('.signal-text', box).innerHTML = `
    <h3>${escapeHTML(sig.title)}</h3>
    <p>${escapeHTML(sig.message)}</p>
    ${sig.reasons.length ? `<ul>${sig.reasons.map((r) => `<li>${escapeHTML(r)}</li>`).join('')}</ul>` : ''}`;
}

function renderWeather(w, target = {}) {
  const c = w.current || {};
  const [icon, text] = describeNow(c);
  const y = describeDay(w.yesterday);
  const t = describeDay(w.today);
  $('#weatherBox').innerHTML = `
    <h3>🌤️ 날씨</h3>
    ${target.cityFallback ? '<p class="stale-note">📍 이 오름은 위치 정보가 없어 <b>' + escapeHTML(findOreum(state.selectedOreumId).city) + ' 시내</b> 기준 날씨를 보여드려요.</p>' : ''}
    <div class="weather-now">
      <span class="w-icon" aria-hidden="true">${icon}</span>
      <div><strong>지금 ${escapeHTML(text)}</strong></div>
    </div>
    <div class="stat-grid">
      <div class="stat"><span>기온</span><b>${fmt(c.temp, '℃')}</b></div>
      <div class="stat"><span>습도</span><b>${fmt(c.humidity, '%', 0)}</b></div>
      <div class="stat"><span>풍속</span><b>${fmt(c.wind, 'm/s')}</b></div>
      <div class="stat"><span>1시간 강수</span><b>${isNum(c.rain1h) ? fmt(c.rain1h, 'mm') : '0mm'}</b></div>
    </div>
    <div class="day-compare">
      <div class="day-box"><span class="day-label">어제</span><span class="day-main">${y.icon} ${escapeHTML(y.text)}</span><br>${escapeHTML(y.extra)}</div>
      <div class="day-box"><span class="day-label">오늘</span><span class="day-main">${t.icon} ${escapeHTML(t.text)}</span><br>${escapeHTML(t.extra)}</div>
    </div>
    <div class="chart-box"><canvas id="weatherChart" aria-label="오늘 시간별 기온과 풍속 그래프" role="img"></canvas></div>
    ${w.stale ? `<p class="stale-note">⚠️ 새 날씨를 불러오지 못해 <b>${formatDateTime(w.savedAt)}</b>에 저장된 정보를 보여드려요.</p>` : ''}
    <div class="weather-meta">
      <span>출처: ${escapeHTML(w.source)} · ${formatClock(w.savedAt)} 기준</span>
      <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-weather">🔄 새로고침</button>
    </div>`;
  drawChart(w.hourly);
}

function destroyChart() {
  if (state.chart) { state.chart.destroy(); state.chart = null; }
}

// Chart.js — 오늘 시간별 기온·풍속
function drawChart(hourly) {
  destroyChart();
  const canvas = $('#weatherChart');
  if (!canvas) return;
  if (!window.Chart || !hourly || !hourly.length) {
    canvas.closest('.chart-box').hidden = true;
    return;
  }
  const base = parseFloat(getComputedStyle(document.documentElement).fontSize) || 18;
  state.chart = new Chart(canvas, {
    type: 'line',
    data: {
      labels: hourly.map((h) => `${parseInt(h.time.slice(11, 13), 10)}시`),
      datasets: [
        { label: '기온(℃)', data: hourly.map((h) => h.temp), borderColor: '#144209', backgroundColor: 'rgba(20,66,9,.1)', fill: true, tension: 0.35, pointRadius: 0, borderWidth: 3, yAxisID: 'y' },
        { label: '풍속(m/s)', data: hourly.map((h) => h.wind), borderColor: '#d39500', borderDash: [6, 4], tension: 0.35, pointRadius: 0, borderWidth: 2, yAxisID: 'y1' },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        title: { display: true, text: '오늘 시간별 기온·풍속', font: { size: base * 0.8 } },
        legend: { labels: { font: { size: base * 0.72 }, boxWidth: 14 } },
      },
      scales: {
        x: { ticks: { maxTicksLimit: 8, font: { size: base * 0.65 } }, grid: { display: false } },
        y: { position: 'left', ticks: { font: { size: base * 0.65 } } },
        y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, ticks: { font: { size: base * 0.65 } } },
      },
    },
  });
}

// 기상청 초단기강수예측 이미지 (요구사항 5장 API)
function radarUrl() {
  const p = kst(new Date(Date.now() - 20 * 60 * 1000));
  const tm = `${p.y}${pad(p.m)}${pad(p.d)}${pad(p.h)}${pad(Math.floor(p.min / 10) * 10)}`;
  return 'https://apihub.kma.go.kr/api/typ03/cgi/dfs/nph-qpf_ana_img'
    + `?eva=1&tm=${tm}&qpf=B&ef=360&map=HR&grid=2&legend=1&size=600&zoom_level=0&zoom_x=0000000&zoom_y=0000000`
    + `&stn=108&x1=470&y1=575&authKey=${encodeURIComponent(CONFIG.KMA_AUTH_KEY)}`;
}
function onRadarToggle(e) {
  const details = e.currentTarget;
  const body = $('.radar-body', details);
  if (!details.open || body.dataset.loaded) return;
  body.dataset.loaded = '1';
  if (!navigator.onLine) {
    body.innerHTML = '<div class="error-box">인터넷 연결이 끊어져 강수 예측 영상을 볼 수 없어요.</div>';
    delete body.dataset.loaded;
    return;
  }
  body.innerHTML = '<div class="loading"><span class="spinner"></span>영상을 불러오는 중…</div>';
  const img = new Image();
  img.alt = '기상청 초단기 강수 예측 영상';
  const timer = setTimeout(() => { img.src = ''; fail(); }, 15000);
  function fail() {
    clearTimeout(timer);
    body.innerHTML = '<div class="error-box">강수 예측 영상을 불러오지 못했어요. 잠시 후 다시 열어 주세요.</div>';
    delete body.dataset.loaded;
  }
  img.onload = () => {
    clearTimeout(timer);
    body.innerHTML = '';
    body.appendChild(img);
    body.insertAdjacentHTML('beforeend', '<p class="muted small">출처: 기상청 API허브 · 비가 올 지역과 양을 색으로 보여줘요.</p>');
  };
  img.onerror = fail;
  img.src = radarUrl();
}

/* ---------- 6. 게시판 ---------- */

const isBoardVisible = () => !$('#view-board').hidden;
const isMapVisible = () => !$('#view-map').hidden;

const STATUS_META = {
  [STATUS.OPEN]: { key: 'open', icon: '✕', color: '#d23c3c' },
  [STATUS.PROGRESS]: { key: 'progress', icon: '!', color: '#f2b11c' },
  [STATUS.DONE]: { key: 'done', icon: '✓', color: '#16a016' },
};
const statusPill = (status) => {
  const m = STATUS_META[status] || STATUS_META[STATUS.OPEN];
  return `<span class="pill pill-${m.key}"><i class="pill-dot"></i>${m.icon} ${escapeHTML(status)}</span>`;
};

// 게시판 = 통계 카드 + 상태 탭 + 게시물 카드
function renderBoard() {
  renderModeNotice();
  renderBoardStats();
  renderBoardList();
}

function showBoard(oreumId) {
  const valid = oreumId && findOreum(oreumId) ? oreumId : null;
  if (valid !== state.board.oreumId) state.board.filter = 'all';
  state.board.oreumId = valid;
  renderBoard();
}

function renderModeNotice() {
  let html = '';
  if (!CONFIG.SHEET_API_URL) {
    html = '<div class="mode-notice">ℹ️ 지금은 <b>체험 모드</b>예요. 게시물이 이 기기(브라우저)에만 저장되고 다른 사람과 공유되지 않아요.</div>';
  } else if (state.postsStatus === 'stale') {
    html = '<div class="mode-notice">⚠️ 최신 게시물을 불러오지 못해 마지막으로 저장된 목록을 보여드려요. <button type="button" class="btn btn-ghost btn-xs" data-action="retry-posts">🔄 다시 불러오기</button></div>';
  }
  $('#modeNotice').innerHTML = html;
}

const boardPosts = () => state.posts.filter((p) => !state.board.oreumId || p.oreumId === state.board.oreumId);

/* ----- 통계 카드 ----- */
let catChart = null;
function renderBoardStats() {
  const posts = boardPosts();
  const total = posts.length;

  // 피해 종류별
  const catCounts = CATEGORIES.map((c) => ({ label: c.value, n: posts.filter((p) => p.category === c.value).length }));
  if (catChart) { catChart.destroy(); catChart = null; }
  const canvasBox = $('.cat-chart-box');
  if (window.Chart) {
    canvasBox.hidden = false;
    $('#catBars').hidden = true;
    const base = parseFloat(getComputedStyle(document.documentElement).fontSize) || 18;
    const max = Math.max(1, ...catCounts.map((c) => c.n));
    catChart = new Chart($('#catChart'), {
      type: 'bar',
      data: { labels: catCounts.map((c) => c.label), datasets: [{ data: catCounts.map((c) => c.n), backgroundColor: '#2e7d32', borderRadius: 4, barThickness: 18 }] },
      options: {
        indexAxis: 'y', responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (ctx) => ` ${ctx.raw}건` } } },
        scales: {
          x: { beginAtZero: true, suggestedMax: max, ticks: { stepSize: 1, precision: 0, font: { size: base * 0.62 } }, grid: { color: '#eef1ec' } },
          y: { ticks: { font: { size: base * 0.62 } }, grid: { display: false } },
        },
      },
    });
  } else {
    // Chart.js를 못 불러오면 CSS 막대로 대신 표시
    canvasBox.hidden = true;
    const max = Math.max(1, ...catCounts.map((c) => c.n));
    $('#catBars').hidden = false;
    $('#catBars').innerHTML = catCounts.map((c) => `<div class="cb-row"><span>${escapeHTML(c.label)}</span><div class="cb-track"><i style="width:${(c.n / max) * 100}%"></i></div><b>${c.n}</b></div>`).join('');
  }
  $('#catTable').innerHTML = `<table class="stat-table"><thead><tr><th>피해 종류</th><th>게시물 수</th></tr></thead><tbody>
    ${catCounts.map((c) => `<tr><td>${escapeHTML(c.label)}</td><td>${c.n}건</td></tr>`).join('')}
  </tbody></table>`;

  // 처리 상태
  const st = [STATUS.OPEN, STATUS.PROGRESS, STATUS.DONE].map((s) => ({ s, n: posts.filter((p) => p.status === s).length, m: STATUS_META[s] }));
  const bar = $('#statusBar');
  bar.setAttribute('aria-label', st.map((x) => `${x.s} ${x.n}건`).join(', '));
  bar.innerHTML = total
    ? st.filter((x) => x.n).map((x) => `<span style="flex:${x.n};background:${x.m.color}" title="${x.s} ${x.n}건"></span>`).join('')
    : '<span class="status-empty">아직 게시물이 없어요</span>';
  $('#statusLegend').innerHTML = st.map((x) => `<span class="pill pill-${x.m.key}"><i class="pill-dot"></i>${x.m.icon} ${escapeHTML(x.s)} ${x.n}건</span>`).join('');
  $('#statusTable').innerHTML = `<table class="stat-table"><thead><tr><th>처리 상태</th><th>게시물 수</th></tr></thead><tbody>
    ${st.map((x) => `<tr><td>${escapeHTML(x.s)}</td><td>${x.n}건</td></tr>`).join('')}
    <tr class="total"><td>합계</td><td>${total}건</td></tr>
  </tbody></table>`;
}

function toggleTable(btn) {
  const box = $('#' + btn.dataset.target);
  box.hidden = !box.hidden;
  btn.textContent = box.hidden ? '📊 표로 보기' : '🔼 표 닫기';
  btn.setAttribute('aria-expanded', String(!box.hidden));
}

/* ----- 게시물 목록 ----- */
function renderBoardList() {
  const { oreumId, filter } = state.board;
  const oreum = oreumId ? findOreum(oreumId) : null;
  const base = boardPosts();
  const count = (s) => base.filter((p) => p.status === s).length;
  const tabs = [
    { key: 'all', label: '전체', n: base.length },
    { key: 'open', label: STATUS.OPEN, n: count(STATUS.OPEN) },
    { key: 'progress', label: STATUS.PROGRESS, n: count(STATUS.PROGRESS) },
    { key: 'done', label: STATUS.DONE, n: count(STATUS.DONE) },
  ];
  $('#filterTabs').innerHTML = tabs.map((t) =>
    `<button type="button" role="tab" class="filter-tab" aria-selected="${t.key === filter}" data-action="filter" data-filter="${t.key}">${{ all: '📚', open: '🔴', progress: '🛠️', done: '✅' }[t.key]} ${escapeHTML(t.label)}<span class="tab-n">${t.n}</span></button>`
  ).join('');

  $('#boardContext').innerHTML = oreum
    ? `<b>${escapeHTML(oreum.name)}</b>의 게시물을 보고 있습니다. <button type="button" class="link-btn" data-action="pick-oreum" data-id="all">⛰️ 전체 오름 보기</button>`
    : '<b>전체 오름</b>의 게시물을 보고 있습니다. ‘모아보기’를 누르면 오름별로 나눠 볼 수 있습니다.';

  const byKey = { open: STATUS.OPEN, progress: STATUS.PROGRESS, done: STATUS.DONE };
  let shown = filter === 'all' ? base.slice() : base.filter((p) => p.status === byKey[filter]);
  const sort = $('#sortSelect').value;
  const time = (p) => new Date(p.createdAt).getTime() || 0;
  const rank = { [STATUS.OPEN]: 0, [STATUS.PROGRESS]: 1, [STATUS.DONE]: 2 };
  shown.sort((a, b) => (sort === 'old' ? time(a) - time(b)
    : sort === 'open' ? (rank[a.status] - rank[b.status]) || (time(b) - time(a))
    : time(b) - time(a)));

  const listEl = $('#postList');
  if (state.postsStatus === 'loading') {
    listEl.innerHTML = '<div class="empty-state"><div class="loading" style="justify-content:center"><span class="spinner"></span>게시물을 불러오는 중이에요…</div></div>';
    return;
  }
  if (state.postsStatus === 'error') {
    listEl.innerHTML = `<div class="empty-state"><span class="big">⚠️</span>게시물을 불러오지 못했어요.<br>인터넷 연결을 확인한 뒤 다시 시도해 주세요.
      <br><button type="button" class="btn btn-primary" data-action="retry-posts">🔄 다시 불러오기</button></div>`;
    return;
  }
  if (!shown.length) {
    const msg = filter === 'all' ? '아직 올라온 게시물이 없어요.' : `‘${tabs.find((t) => t.key === filter).label}’ 상태인 게시물이 없어요.`;
    listEl.innerHTML = `<div class="empty-state"><span class="big">📭</span>${msg}
      <br><button type="button" class="btn btn-primary" data-action="open-write" data-id="${escapeHTML(oreumId || '')}">✏️ 게시물 작성하기</button></div>`;
    return;
  }
  listEl.innerHTML = shown.map(postCardHTML).join('');
}

// 혐오감 표시가 있는 사진은 '사진 보기'를 누르기 전까지 불러오지 않아요.
const revealed = new Set();
function postMediaHTML(p, src) {
  if (p.sensitive && !revealed.has(p.id)) {
    return `<div class="post-media post-warning">
      <strong>⚠️ 혐오감을 줄 수 있는 사진이에요</strong>
      <span>작성자가 주의 표시를 했어요. 원할 때만 열어 보세요.</span>
      <button type="button" class="btn btn-ghost btn-sm" data-action="reveal-image" data-id="${escapeHTML(p.id)}">👁️ 사진 보기</button>
    </div>`;
  }
  return `<div class="post-media"><img class="post-img" src="${escapeHTML(src)}" alt="${escapeHTML(p.oreumName || '오름')} 훼손 상황 사진" loading="lazy" referrerpolicy="no-referrer"></div>`;
}

// 2. 지도 아래 최근 게시물 4개
function renderRecentPosts() {
  const el = $('#recentList');
  const list = state.posts.slice(0, 4); // 이미 최신순
  if (!list.length) {
    el.innerHTML = `<li class="muted">${state.postsStatus === 'error' ? '⚠️ 게시물을 불러오지 못했어요.' : '📭 아직 올라온 게시물이 없어요.'}</li>`;
    return;
  }
  el.innerHTML = list.map((p) => `<li><button type="button" class="recent-item" data-action="open-recent" data-id="${escapeHTML(p.id)}">
      <span class="recent-top">${statusPill(p.status)}<span class="muted small">${escapeHTML(timeAgo(p.createdAt))}</span></span>
      <strong>📍 ${escapeHTML(p.oreumName || '오름 선택 안 함')}</strong>
      <span class="recent-text">${escapeHTML(p.content)}</span>
      ${p.imageUrl ? `<span class="muted small">${p.sensitive ? '⚠️ 주의 사진 있음' : '📷 사진 있음'}</span>` : ''}
    </button></li>`).join('');
}

function openRecentPost(id) {
  state.board.filter = 'all';
  $('#sortSelect').value = 'new';
  navigate('#board');
  setTimeout(() => {
    const card = $$('.post-card').find((c) => c.dataset.post === id);
    if (card) card.scrollIntoView({ block: 'center' });
  }, 100);
}

function postCardHTML(p) {
  const m = STATUS_META[p.status] || STATUS_META[STATUS.OPEN];
  const safeImg = /^(https:\/\/|data:image\/)/.test(p.imageUrl) ? p.imageUrl : '';
  const doneBtn = `<button type="button" class="btn btn-outline btn-xs" data-action="set-status" data-id="${escapeHTML(p.id)}" data-status="${STATUS.DONE}">✅ 해결 완료로 바꾸기</button>`;
  const reportBtn = `<button type="button" class="btn btn-outline btn-xs" data-action="set-status" data-id="${escapeHTML(p.id)}" data-status="${STATUS.PROGRESS}">📢 신고 완료 및 조치 중</button>`;
  const actions = m.key === 'open' ? doneBtn + reportBtn
    : m.key === 'progress' ? doneBtn
    : `<span class="done-note">🌿 해결되었어요${p.statusUpdatedAt ? ` · ${escapeHTML(timeAgo(p.statusUpdatedAt))}` : ''}</span>`;
  return `<article class="post-card st-${m.key}" data-post="${escapeHTML(p.id)}">
    ${safeImg ? postMediaHTML(p, safeImg) : ''}
    <div class="post-top">
      <div class="post-tags">${statusPill(p.status)}<span class="pill pill-cat">${escapeHTML(p.category)}</span></div>
      <time class="post-time" datetime="${escapeHTML(p.createdAt)}" title="${escapeHTML(formatDateTime(p.createdAt))}">${escapeHTML(timeAgo(p.createdAt))}</time>
    </div>
    <p class="post-oreum">📍 ${p.oreumId && findOreum(p.oreumId)
      ? `<button type="button" class="link-btn" data-action="pick-oreum" data-id="${escapeHTML(p.oreumId)}">${escapeHTML(p.oreumName)}</button>`
      : escapeHTML(p.oreumName || '오름 선택 안 함')}</p>
    <p class="post-content">${escapeHTML(p.content)}</p>
    <div class="post-foot">
      <div class="post-nick-row"><p class="post-nick">${escapeHTML(p.nickname)}</p>${speakButtonHTML(p.id)}</div>
      <div class="post-actions">${actions}</div>
    </div>
  </article>`;
}

/* ----- 모아보기: 오름 선택 창 ----- */
function openPickModal() {
  $('#oreumSearch').value = '';
  renderBoardSelect();
  openModal($('#pickModal'));
}

function renderBoardSelect() {
  const q = $('#oreumSearch').value.replace(/\s/g, '');
  const postsOf = (id) => state.posts.filter((p) => p.oreumId === id);
  // 검색어가 없으면: 게시물이 있는 오름 → 탐방로가 있는 오름 (전체 368곳은 검색으로)
  const list = state.oreums
    .filter((o) => (q ? o.name.replace(/\s/g, '').includes(q) : (postsOf(o.id).length > 0 || o.trail)))
    .concat(q ? [] : state.oreums.filter((o) => isFav(o.id) && !(postsOf(o.id).length > 0 || o.trail)))
    .sort((a, b) => (isFav(b.id) - isFav(a.id)) || (postsOf(b.id).length > 0) - (postsOf(a.id).length > 0) || a.name.localeCompare(b.name, 'ko'));

  $('#oreumGrid').innerHTML = list.length
    ? list.map((o) => {
        const open = postsOf(o.id).filter((p) => p.status !== STATUS.DONE).length;
        return `<button type="button" class="pick-card" data-action="pick-oreum" data-id="${escapeHTML(o.id)}">
          <span class="pick-text"><strong>${isFav(o.id) ? '<span class="pick-star" aria-label="즐겨찾기">★</span> ' : ''}${escapeHTML(o.name)}</strong><small>${escapeHTML(o.city)} · 표고 ${Math.round(o.elev)}m</small></span>
          ${open ? `<span class="pill pill-open"><i class="pill-dot"></i>미해결 ${open}</span>` : '<span class="pill pill-done"><i class="pill-dot"></i>이상 없음</span>'}
        </button>`;
      }).join('')
    : `<p class="pick-empty">‘${escapeHTML($('#oreumSearch').value)}’ 이름의 오름을 찾지 못했어요.</p>`;
}

function askStatusChange(id, status) {
  const post = state.posts.find((p) => p.id === id);
  if (!post) return;
  state.pendingStatus = { id, status };
  $('#confirmText').innerHTML = status === STATUS.DONE
    ? `이 문제가 <b>해결되었나요?</b><br>‘해결 완료’로 바꾸면 해결 완료 목록으로 옮겨져요.`
    : `관리 기관에 <b>신고하셨나요?</b><br>‘신고 완료 및 조치 중’으로 바꾸면 다른 분들도 신고된 것을 알 수 있어요.`;
  openModal($('#confirmModal'));
}

async function confirmStatusChange() {
  const pending = state.pendingStatus;
  if (!pending) return;
  const btn = $('#confirmOkBtn');
  btn.disabled = true;
  btn.textContent = '바꾸는 중…';
  try {
    if (CONFIG.SHEET_API_URL && !navigator.onLine) throw new Error('OFFLINE');
    await Store().updateStatus(pending.id, pending.status);
    closeModal($('#confirmModal'));
    showToast(pending.status === STATUS.DONE ? '해결 완료로 바꿨어요. 고맙습니다! 🌿' : '신고 완료 및 조치 중으로 바꿨어요.', 'ok');
    state.pendingStatus = null;
    await loadPosts(false);
  } catch (err) {
    showToast(friendlyError(err, '상태를', '바꾸지'), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '✅ 네, 바꿀게요';
  }
}

/* ---------- 7. 게시물 작성 ---------- */

function setupForm() {
  $('#postCategory').insertAdjacentHTML('beforeend', CATEGORIES.map((c) =>
    `<option value="${escapeHTML(c.value)}">${escapeHTML(c.value)} (${escapeHTML(c.example)})</option>`
  ).join(''));

  const content = $('#postContent');
  content.addEventListener('input', updateCounter);
  $('#postImage').addEventListener('change', onImageChange);
  $('#postForm').addEventListener('submit', onSubmit);
  $('#postForm').addEventListener('input', (e) => {
    const field = e.target.closest('.field');
    if (field) field.classList.remove('has-error');
    const name = e.target.name;
    if (name && $(`#err-${name}`)) $(`#err-${name}`).textContent = '';
    $('#formMessage').textContent = '';
  });
}

function updateCounter() {
  $('#contentCounter').textContent = `${$('#postContent').value.length} / 1000`;
}

function openWriteModal(oreumId) {
  $('#postOreum').value = oreumId && findOreum(oreumId) ? oreumId : '';
  $('#formMessage').textContent = '';
  openModal($('#writeModal'));
}

// 사진을 줄여서 저장 (용량 절약 + 사진 속 위치정보(EXIF) 제거 효과)
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('IMAGE_DECODE')); };
    img.src = url;
  });
}
async function compressImage(file, maxSize, quality) {
  const img = await loadImage(file);
  const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

async function onImageChange(e) {
  const input = e.target;
  const file = input.files && input.files[0];
  setFieldError('image', '');
  if (!file) { clearImage(); return; }
  if (!/^image\//.test(file.type)) {
    input.value = '';
    clearImage();
    setFieldError('image', '사진 파일만 올릴 수 있어요. JPG나 PNG 같은 사진을 골라 주세요.');
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    input.value = '';
    clearImage();
    setFieldError('image', '사진 용량이 너무 커요. 20MB보다 작은 사진을 골라 주세요.');
    return;
  }
  try {
    // 체험 모드는 브라우저 저장 공간이 작아서 더 작게 줄여요.
    const remote = !!CONFIG.SHEET_API_URL;
    state.imageDataUrl = await compressImage(file, remote ? 1280 : 720, remote ? 0.8 : 0.6);
    $('#imagePreviewImg').src = state.imageDataUrl;
    $('#fileName').textContent = file.name;
    $('#imagePreview').hidden = false;
    $('#sensitiveWrap').hidden = false;
    $('#sensitiveCheck').checked = false;
    $('#faceCheckWrap').hidden = false;
    $('#faceCheck').checked = false;
  } catch (err) {
    input.value = '';
    clearImage();
    setFieldError('image', '이 사진은 열 수 없어요. JPG나 PNG 형식의 사진으로 다시 골라 주세요.');
  }
}

function clearImage() {
  state.imageDataUrl = null;
  $('#postImage').value = '';
  $('#imagePreview').hidden = true;
  $('#imagePreviewImg').removeAttribute('src');
  $('#fileName').textContent = '선택된 파일 없음';
  $('#sensitiveWrap').hidden = true;
  $('#sensitiveCheck').checked = false;
  $('#faceCheckWrap').hidden = true;
  $('#faceCheck').checked = false;
}

function setFieldError(name, message) {
  const el = $(`#err-${name}`);
  if (el) el.textContent = message;
  const field = el && el.closest('.field');
  if (field) field.classList.toggle('has-error', !!message);
}

const PHONE_RE = /01[016789][-\s.]?\d{3,4}[-\s.]?\d{4}/;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.]+/;

function validateForm() {
  const nickname = $('#postNickname').value.trim();
  const content = $('#postContent').value.trim();
  const category = $('#postCategory').value;
  let firstError = null;
  const fail = (name, msg, focusEl) => { setFieldError(name, msg); if (!firstError) firstError = focusEl; };

  ['nickname', 'category', 'content', 'image'].forEach((n) => setFieldError(n, ''));

  if (nickname.length < 2 || nickname.length > 12) fail('nickname', '닉네임은 2~12글자로 적어 주세요.', $('#postNickname'));
  else if (PHONE_RE.test(nickname) || EMAIL_RE.test(nickname)) fail('nickname', '닉네임에 전화번호나 이메일은 넣지 말아 주세요.', $('#postNickname'));
  else if (/[<>]/.test(nickname)) fail('nickname', '닉네임에 < > 기호는 쓸 수 없어요.', $('#postNickname'));

  if (!category) fail('category', '피해 종류를 골라 주세요.', $('#postCategory'));

  if (content.length < 10) fail('content', '어떤 문제인지 10글자 이상 적어 주세요.', $('#postContent'));
  else if (PHONE_RE.test(content) || EMAIL_RE.test(content)) fail('content', '글에 전화번호나 이메일 같은 개인정보는 적지 말아 주세요.', $('#postContent'));

  if (state.imageDataUrl && !$('#faceCheck').checked) {
    fail('image', '사진에 사람 얼굴이나 차량 번호판이 없는지 확인하고 체크해 주세요.', $('#faceCheck'));
  }

  if (firstError) {
    firstError.focus();
    $('#formMessage').textContent = '빨간 글씨로 표시된 부분을 확인해 주세요.';
    return null;
  }
  return { nickname, content, category, oreumId: $('#postOreum').value };
}

async function onSubmit(e) {
  e.preventDefault();
  if (state.submitting) return;
  const values = validateForm();
  if (!values) return;

  if (CONFIG.SHEET_API_URL && !navigator.onLine) {
    $('#formMessage').textContent = '인터넷 연결이 끊어져 지금은 올릴 수 없어요. 쓰신 내용은 그대로 남아 있으니 연결된 뒤 다시 눌러 주세요.';
    return;
  }

  const btn = $('#submitBtn');
  state.submitting = true;
  btn.disabled = true;
  btn.textContent = '올리는 중…';
  try {
    const oreum = findOreum(values.oreumId);
    await Store().create({
      nickname: values.nickname,
      oreumId: oreum ? oreum.id : '',
      oreumName: oreum ? oreum.name : '',
      category: values.category,
      content: values.content,
      sensitive: state.imageDataUrl && $('#sensitiveCheck').checked ? 'Y' : '',
    }, state.imageDataUrl);

    $('#postForm').reset();
    clearImage();
    updateCounter();
    closeModal($('#writeModal'), false);
    await loadPosts(false);
    openModal($('#contactModal')); // 신고·관리 기관 연락처 안내
  } catch (err) {
    $('#formMessage').textContent = friendlyError(err, '게시물을', '올리지') + ' 쓰신 내용은 그대로 남아 있어요.';
  } finally {
    state.submitting = false;
    btn.disabled = false;
    btn.textContent = '📤 게시물 올리기';
  }
}

/* ---------- 모달 ---------- */
let lastFocused = null;
function openModal(modal) {
  if (!$('.modal:not([hidden])')) lastFocused = document.activeElement;
  $$('.modal:not([hidden])').forEach((m) => { m.hidden = true; });
  modal.hidden = false;
  document.body.classList.add('modal-open');
  const title = $('.modal-title', modal);
  if (title) title.focus();
}
function closeModal(modal, restoreFocus = true) {
  if (!modal) return;
  modal.hidden = true;
  if (!$('.modal:not([hidden])')) {
    document.body.classList.remove('modal-open');
    if (restoreFocus && lastFocused && document.contains(lastFocused)) lastFocused.focus();
  }
}

/* ---------- 8. 화면 이동, 글자 크기, 시작 ---------- */

function navigate(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function route() {
  const hash = decodeURIComponent(location.hash.replace(/^#/, ''));
  const [view, param] = hash.split('/');
  if (view === 'board') {
    showView('board');
    showBoard(param && param !== 'all' ? param : null);
  } else {
    showView('map');
  }
}

function showView(name) {
  TTS.stop(); // 화면을 옮기면 읽던 것을 멈춤
  $$('.view').forEach((v) => {
    const on = v.id === `view-${name}`;
    v.hidden = !on;
    v.classList.toggle('is-active', on);
  });
  $$('.nav-btn[data-nav]').forEach((b) => {
    const on = b.dataset.nav === name;
    b.classList.toggle('is-active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (name === 'map' && state.map) setTimeout(() => state.map.invalidateSize(), 60);
  window.scrollTo(0, 0);
}

const FONT_SIZES = [16, 18, 20, 23]; // 작게 · 기본 · 크게 · 아주 크게
function applyFont(level) {
  const lv = Math.max(0, Math.min(FONT_SIZES.length - 1, Number.isInteger(level) ? level : 1));
  state.font = lv;
  document.documentElement.style.fontSize = FONT_SIZES[lv] + 'px';
  storage.set(KEYS.font, lv);
  $$('[data-font-level]').forEach((b) => {
    const on = Number(b.dataset.fontLevel) === lv;
    b.classList.toggle('is-current', on);
    b.setAttribute('aria-pressed', String(on));
  });
  if (isBoardVisible && !$('#view-board').hidden) renderBoardStats(); // 그래프 글자 크기 맞추기
  if (state.map) setTimeout(() => state.map.invalidateSize(), 80);
  if (state.chart && state.selectedOreumId) loadWeatherInto(state.selectedOreumId); // 그래프 글자도 다시 그리기
}

function setupOnlineStatus() {
  const banner = $('#offlineBanner');
  const update = () => { banner.hidden = navigator.onLine; };
  window.addEventListener('online', () => {
    update();
    showToast('인터넷에 다시 연결됐어요.', 'ok');
    loadPosts(false);
    if (state.selectedOreumId) loadWeatherInto(state.selectedOreumId);
  });
  window.addEventListener('offline', () => {
    update();
    showToast('인터넷 연결이 끊어졌어요. 저장된 정보만 볼 수 있어요.', 'warn');
  });
  update();
}

function bindEvents() {
  document.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]');
    if (nav) { e.preventDefault(); navigate('#' + nav.dataset.nav); return; }

    const mf = e.target.closest('[data-mapfilter]');
    if (mf) { toggleMapFilter(mf.dataset.mapfilter); return; }
    const rg = e.target.closest('[data-region]');
    if (rg) { setRegion(rg.dataset.region); return; }

    const fontBtn = e.target.closest('[data-font-level]');
    if (fontBtn) {
      applyFont(Number(fontBtn.dataset.fontLevel));
      showToast(`글자 크기: ${['작게', '기본', '크게', '아주 크게'][state.font]}`);
      return;
    }

    // 모달 바깥(어두운 부분)을 누르면 닫기
    if (e.target.classList && e.target.classList.contains('modal')) { closeModal(e.target); return; }

    const el = e.target.closest('[data-action]');
    if (!el) return;
    const id = el.dataset.id;
    switch (el.dataset.action) {
      case 'open-write': openWriteModal(id || (isBoardVisible() ? state.board.oreumId : state.selectedOreumId) || ''); break;
      case 'close-modal': closeModal(el.closest('.modal')); break;
      case 'select-oreum': selectOreum(id); break;
      case 'close-panel': clearSelection(); break;
      case 'view-posts': navigate('#board/' + id); break;
      case 'pick-oreum': closeModal($('#pickModal'), false); navigate(id && id !== 'all' ? '#board/' + id : '#board'); break;
      case 'open-pick': openPickModal(); break;
      case 'toggle-table': toggleTable(el); break;
      case 'fav': toggleFavorite(id); break;
      case 'speak-post': toggleSpeakPost(id); break;
      case 'filter': state.board.filter = el.dataset.filter; renderBoardList(); break;
      case 'set-status': askStatusChange(id, el.dataset.status); break;
      case 'refresh-weather': if (state.selectedOreumId) loadWeatherInto(state.selectedOreumId, true); break;
      case 'reveal-image': revealed.add(id); renderBoardList(); break;
      case 'open-recent': openRecentPost(id); break;
      case 'remove-image': clearImage(); break;
      case 'retry-posts': loadPosts(true); break;
      default: break;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const open = $$('.modal:not([hidden])').pop();
      if (open) closeModal(open);
    }
  });

  // 게시물 사진을 불러오지 못하면 안내 문구로 바꾸기
  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.classList && t.classList.contains('post-img')) t.closest('.post-media').classList.add('is-broken');
  }, true);

  $('#confirmOkBtn').addEventListener('click', confirmStatusChange);
  $('#oreumSearch').addEventListener('input', renderBoardSelect);
  $('#sortSelect').addEventListener('change', renderBoardList);
  window.addEventListener('hashchange', route);
}

// 오름 데이터 불러오기 — assets/data/oreums.js 가 window.OREUM_DATA 로 넣어 줌
// (fetch 대신 script 파일을 쓰면 index.html을 더블클릭해서 열어도 동작해요)
function loadOreums() {
  const data = Array.isArray(window.OREUM_DATA) ? window.OREUM_DATA : [];
  const valid = data.filter((o) => o && o.id && o.name).map((o) => ({
    ...o,
    lat: isNum(o.lat) ? o.lat : null,
    lng: isNum(o.lng) ? o.lng : null,
  }));
  if (!valid.length) showToast('오름 정보 파일(assets/data/oreums.js)을 불러오지 못했어요. 파일이 있는지 확인해 주세요.', 'error');
  return valid;
}

function fillOreumSelects() {
  const groups = ['제주시', '서귀포시'].map((city) => {
    const opts = state.oreums
      .filter((o) => o.city === city)
      .sort((a, b) => a.name.localeCompare(b.name, 'ko'))
      .map((o) => `<option value="${escapeHTML(o.id)}">${escapeHTML(o.name)} — ${escapeHTML(o.address.replace(/^(제주시|서귀포시)\s*/, ''))}</option>`)
      .join('');
    return `<optgroup label="${city}">${opts}</optgroup>`;
  }).join('');
  $('#postOreum').insertAdjacentHTML('beforeend', groups);
}

async function init() {
  // 어떤 단계가 실패해도 나머지 기능은 동작하도록 단계별로 감쌉니다.
  try { applyFont(storage.get(KEYS.font, 1)); } catch (e) { /* 기본 크기 유지 */ }
  state.favs = new Set(storage.get(KEYS.favs, []));
  TTS.init();
  setupOnlineStatus();
  bindEvents();
  setupForm();
  state.oreums = loadOreums();
  fillOreumSelects();
  setupMapSearch();
  renderEmptyPanel();
  initMap();
  route();
  await loadPosts();
}

document.addEventListener('DOMContentLoaded', init);
