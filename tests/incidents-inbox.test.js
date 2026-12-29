import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DiagnosticsInbox } from "../updates/src/diagnostics-inbox.js";
import { INCIDENT_KEEP, INCIDENT_RETENTION_MS, parseIncident } from "../updates/src/incidents-schema.js";
import { RETENTION_MS } from "../updates/src/diagnostics-schema.js";

const start = 1800000000000;
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sample = t => [t, 37400000, 127100000, 98, 180, 42, 50, 300, 0, -1, 1];
const incident = (n = 1, now = start) => ({ schema: 1, id: id(n), createdAtMs: now, versionCode: 130,
  triggers: [{ code: "LIMIT_MISMATCH", atMs: now - 1000, value: 50 }],
  samples: [sample(now - 2000), sample(now - 1000)], ble: [[now - 1500, "구간 평균 · 차량 속도 없음"]] });

function harness() {
  const db = new DatabaseSync(":memory:"); let alarm = null;
  const storage = { sql: { exec(query, ...params) { return db.prepare(query).all(...params); } },
    transactionSync(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
    async getAlarm() { return alarm; }, async setAlarm(at) { alarm = at; }, async deleteAlarm() { alarm = null; } };
  const inbox = new DiagnosticsInbox({ storage }); let now = start; inbox.now = () => now;
  return { inbox, setTime(at) { now = at; }, alarm: () => alarm, close: () => db.close(),
    call(method = "GET", body = null, path = "/incidents") {
      return inbox.fetch(new Request(`https://diagnostics.invalid${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }));
    } };
}

test("schema keeps only numeric samples, known codes and bounded single-line text", () => {
  assert.deepEqual(parseIncident(JSON.stringify(incident()), start).id, id(1));
  const bad = [
    { ...incident(), extra: 1 },
    { ...incident(), triggers: [{ code: "FREE_TEXT", atMs: start, value: 1 }] },
    { ...incident(), triggers: [] },
    { ...incident(), samples: [[start, "37.4", 127100000, 98, 180, 42, 50, 300, 0, -1, 1]] },
    { ...incident(), samples: [[start, 37400000, 127100000, 98, 180, 42, 50, 300, 0, -1]] },
    { ...incident(), samples: [[start, 37400000, 127100000, 98, 400, 42, 50, 300, 0, -1, 1]] },
    { ...incident(), ble: [[start, "줄\n바꿈"]] },
    { ...incident(), ble: [[start, "x".repeat(201)]] },
    { ...incident(), createdAtMs: start + 3600000 },
  ];
  for (const b of bad) assert.throws(() => parseIncident(JSON.stringify(b), start));
});

test("upload, list without payload, read one, delete one", async () => {
  const h = harness();
  try {
    assert.equal((await h.call("POST", incident(1))).status, 201);
    assert.equal((await h.call("POST", incident(1))).status, 200);
    assert.equal((await h.call("POST", { ...incident(1), versionCode: 131 })).status, 409);
    const list = await (await h.call()).json();
    assert.equal(list.incidents.length, 1);
    assert.equal(list.incidents[0].triggers[0].code, "LIMIT_MISMATCH");
    assert.equal(list.incidents[0].samples, undefined, "목록에는 위치 표본을 싣지 않는다");
    const one = await (await h.call("GET", null, `/incidents/${id(1)}`)).json();
    assert.equal(one.incident.samples.length, 2);
    assert.equal((await h.call("GET", null, `/incidents/${id(2)}`)).status, 404);
    assert.equal((await h.call("GET", null, "/incidents/abc")).status, 404);
    assert.equal((await h.call("DELETE")).status, 405, "전체 삭제는 막는다");
    assert.equal((await h.call("DELETE", null, `/incidents/${id(1)}`)).status, 200);
    assert.equal((await (await h.call()).json()).incidents.length, 0);
  } finally { h.close(); }
});

test("keeps latest 30, expires after 7 days and shares the alarm with diagnostic reports", async () => {
  const h = harness();
  try {
    for (let n = 1; n <= INCIDENT_KEEP + 2; n++) {
      h.setTime(start + n * 1000); assert.equal((await h.call("POST", incident(n, start + n * 1000))).status, 201);
    }
    const list = (await (await h.call()).json()).incidents;
    assert.equal(list.length, INCIDENT_KEEP); assert.equal(list[0].id, id(INCIDENT_KEEP + 2));
    assert.equal(h.alarm(), start + 3000 + INCIDENT_RETENTION_MS);
    h.setTime(start + 200000 + INCIDENT_RETENTION_MS); await h.inbox.alarm();
    assert.equal((await (await h.call()).json()).incidents.length, 0);
    assert.equal(h.alarm(), null);
    assert.ok(RETENTION_MS < INCIDENT_RETENTION_MS);
  } finally { h.close(); }
});

test("upload budget is separate from diagnostic reports", async () => {
  const h = harness();
  try {
    for (let n = 1; n <= 40; n++) assert.equal((await h.call("POST", incident(n))).status, 201);
    assert.equal((await h.call("POST", incident(41))).status, 429);
  } finally { h.close(); }
});
