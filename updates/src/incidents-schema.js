// 주행 중 이상 순간 앞뒤 기록(앱 IncidentRecorder). 주인님 승인(2026-12-29)으로 위치 좌표를 담는다.
// 진단 보고서와 달리 위치·BLE 기록 줄을 받으므로 보관은 짧게(7일), 크기·개수는 엄격히 묶는다.
export const INCIDENT_BYTES = 512 * 1024;
export const INCIDENT_RETENTION_MS = 7 * 86400000;
export const INCIDENT_KEEP = 30;
export const INCIDENT_CODES = Object.freeze(["USER_MARK", "CAMERA_NO_PASS", "LIMIT_MISMATCH", "SECTION_AVG_LOST",
  "SECTION_TOO_LONG", "SECTION_DROPPED", "GPS_GAP"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const int = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const WINDOW_BEFORE_MS = 2 * 3600000;
// 표본 한 줄: [시각, 위도×1e6, 경도×1e6, 속도, 방위(-1 없음), 카메라id(-1), 제한, 거리(-1), 구간 제한(0), 구간 평균(-1), 표시 방식]
const SAMPLE_RANGES = [null, [-90000000, 90000000], [-180000000, 180000000], [0, 400], [-1, 359], [-1, 2147483647],
  [0, 300], [-1, 10000], [0, 300], [-1, 400], [0, 255]];

function exactKeys(o, names) {
  return !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length === names.length
    && names.every(k => Object.hasOwn(o, k));
}

export function parseIncident(text, now) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > INCIDENT_BYTES) throw Error("too_large");
  const r = JSON.parse(text);
  const inTime = t => int(t, now - INCIDENT_RETENTION_MS - WINDOW_BEFORE_MS, now + 600000);
  if (!exactKeys(r, ["schema", "id", "createdAtMs", "versionCode", "triggers", "samples", "ble"])) throw Error("keys");
  if (r.schema !== 1 || !uuid.test(r.id) || !inTime(r.createdAtMs) || !int(r.versionCode, 1, 2100000000)) throw Error("head");
  if (!Array.isArray(r.triggers) || r.triggers.length < 1 || r.triggers.length > 20) throw Error("triggers");
  for (const t of r.triggers) {
    if (!exactKeys(t, ["code", "atMs", "value"]) || !INCIDENT_CODES.includes(t.code) || !inTime(t.atMs)
      || !int(t.value, -1, 1000000)) throw Error("trigger");
  }
  if (!Array.isArray(r.samples) || r.samples.length > 3000) throw Error("samples");
  for (const s of r.samples) {
    if (!Array.isArray(s) || s.length !== SAMPLE_RANGES.length || !inTime(s[0])
      || !SAMPLE_RANGES.every((range, i) => i === 0 || int(s[i], ...range))) throw Error("sample");
  }
  if (!Array.isArray(r.ble) || r.ble.length > 3000) throw Error("ble");
  for (const b of r.ble) {
    if (!Array.isArray(b) || b.length !== 2 || !inTime(b[0]) || typeof b[1] !== "string" || b[1].length > 200
      || /[\u0000-\u001f\u007f]/.test(b[1])) throw Error("line");
  }
  return r;
}

// 주행 중 1분 요약(실시간 감시, 2026-12-29 주인님 요청). 위치가 담기므로 24시간만 보관한다.
export const LIVE_BYTES = 32 * 1024;
export const LIVE_RETENTION_MS = 86400000;
export const LIVE_KEEP = 2000;
export const LIVE_READ_WINDOW_MS = 30 * 60000;

export function parseLive(text, now) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > LIVE_BYTES) throw Error("too_large");
  const r = JSON.parse(text);
  const inTime = t => int(t, now - 3600000, now + 600000);
  if (!exactKeys(r, ["schema", "createdAtMs", "versionCode", "samples"])) throw Error("keys");
  if (r.schema !== 1 || !inTime(r.createdAtMs) || !int(r.versionCode, 1, 2100000000)) throw Error("head");
  if (!Array.isArray(r.samples) || r.samples.length < 1 || r.samples.length > 150) throw Error("samples");
  for (const s of r.samples) {
    if (!Array.isArray(s) || s.length !== SAMPLE_RANGES.length || !inTime(s[0])
      || !SAMPLE_RANGES.every((range, i) => i === 0 || int(s[i], ...range))) throw Error("sample");
  }
  return r;
}
