import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DiagnosticsInbox } from "../updates/src/diagnostics-inbox.js";
import { LIVE_READ_WINDOW_MS, LIVE_RETENTION_MS, parseLive } from "../updates/src/incidents-schema.js";

const start = 1800000000000;
const sample = t => [t, 37400000, 127100000, 98, 180, -1, 0, -1, 0, -1, 8];
const tick = (now = start) => ({ schema: 1, createdAtMs: now, versionCode: 134, samples: [sample(now - 2000), sample(now - 1000)] });

function harness() {
  const db = new DatabaseSync(":memory:"); let alarm = null;
  const storage = { sql: { exec(query, ...params) { return db.prepare(query).all(...params); } },
    transactionSync(fn) { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
    async getAlarm() { return alarm; }, async setAlarm(at) { alarm = at; }, async deleteAlarm() { alarm = null; } };
  const inbox = new DiagnosticsInbox({ storage }); let now = start; inbox.now = () => now;
  return { setTime(at) { now = at; }, alarm: () => alarm, close: () => db.close(),
    call(method = "GET", body = null) {
      return inbox.fetch(new Request("https://diagnostics.invalid/live", { method, ...(body ? { body: JSON.stringify(body) } : {}) }));
    } };
}

test("live tick schema takes only numeric samples from the last hour", () => {
  assert.equal(parseLive(JSON.stringify(tick()), start).samples.length, 2);
  for (const bad of [{ ...tick(), ble: [] }, { ...tick(), samples: [] }, { ...tick(), createdAtMs: start - 2 * 3600000 },
    { ...tick(), samples: [[start, 37400000, 127100000, 98, 180, -1, 0, -1, 0, -1]] }, { ...tick(), id: "x" }])
    assert.throws(() => parseLive(JSON.stringify(bad), start));
});

test("PC reads only the last 30 minutes in order, and position ticks expire after a day", async () => {
  const h = harness();
  try {
    assert.equal((await h.call("POST", tick(start))).status, 201);
    h.setTime(start + LIVE_READ_WINDOW_MS - 60000);
    assert.equal((await h.call("POST", tick(start + LIVE_READ_WINDOW_MS - 60000))).status, 201);
    let read = await (await h.call()).json();
    assert.deepEqual(read.ticks.map(t => t.createdAtMs), [start, start + LIVE_READ_WINDOW_MS - 60000]);
    assert.ok(read.ticks[0].seq < read.ticks[1].seq, "PC가 이어 읽을 순번");
    h.setTime(start + LIVE_READ_WINDOW_MS + 1000);
    read = await (await h.call()).json();
    assert.equal(read.ticks.length, 1, "30분 지난 요약은 조회에서 빠진다");
    assert.equal(h.alarm(), start + LIVE_RETENTION_MS, "하루 뒤 지우는 알람");
    assert.equal((await h.call("POST", { ...tick(), samples: "x" })).status, 400);
    assert.equal((await h.call("DELETE")).status, 405);
  } finally { h.close(); }
});
