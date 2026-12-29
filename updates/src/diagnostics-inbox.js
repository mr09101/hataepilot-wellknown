import { DIAGNOSTIC_BYTES, RETENTION_MS, parseDiagnostic } from "./diagnostics-schema.js";
import { INCIDENT_BYTES, INCIDENT_KEEP, INCIDENT_RETENTION_MS, LIVE_KEEP, LIVE_READ_WINDOW_MS, LIVE_RETENTION_MS, parseIncident, parseLive } from "./incidents-schema.js";

export const DIAGNOSTIC_LIMITS = Object.freeze({ uploadDay: 20, uploadMonth: 200, readDay: 100, readMonth: 1000,
  incidentUploadDay: 40, incidentUploadMonth: 400, incidentReadDay: 1500, incidentReadMonth: 20000,
  liveUploadDay: 1500, liveUploadMonth: 30000, liveReadDay: 2000, liveReadMonth: 45000 });
const json = (status, body, headers = {}) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
export class DiagnosticsInbox {
  constructor(ctx) {
    this.ctx = ctx; this.sql = ctx.storage.sql; this.now = () => Date.now();
    this.sql.exec("CREATE TABLE IF NOT EXISTS diagnostic_reports (id TEXT PRIMARY KEY, received INTEGER NOT NULL, expires INTEGER NOT NULL, payload TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS incident_reports (id TEXT PRIMARY KEY, received INTEGER NOT NULL, expires INTEGER NOT NULL, payload TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS live_ticks (received INTEGER NOT NULL, expires INTEGER NOT NULL, payload TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS diagnostic_budget (kind TEXT PRIMARY KEY, day TEXT NOT NULL, month TEXT NOT NULL, daily INTEGER NOT NULL, monthly INTEGER NOT NULL)");
  }
  prune(now) {
    this.sql.exec("DELETE FROM diagnostic_reports WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM incident_reports WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM live_ticks WHERE expires <= ?", now);
  }
  earliest() {
    return [...this.sql.exec("SELECT MIN(expires) AS expires FROM (SELECT expires FROM diagnostic_reports UNION ALL SELECT expires FROM incident_reports UNION ALL SELECT expires FROM live_ticks)")][0]?.expires ?? null;
  }
  reserve(kind, now) {
    const day = new Date(now).toISOString().slice(0, 10), month = day.slice(0, 7);
    const old = [...this.sql.exec("SELECT * FROM diagnostic_budget WHERE kind = ?", kind)][0];
    if (old && old.day > day) return false;
    const daily = (old?.day === day ? old.daily : 0) + 1;
    const monthly = (old?.month === month ? old.monthly : 0) + 1;
    if (daily > DIAGNOSTIC_LIMITS[`${kind}Day`] || monthly > DIAGNOSTIC_LIMITS[`${kind}Month`]) return false;
    this.sql.exec("INSERT OR REPLACE INTO diagnostic_budget (kind, day, month, daily, monthly) VALUES (?, ?, ?, ?, ?)", kind, day, month, daily, monthly);
    return true;
  }
  async schedule() {
    const next = this.earliest();
    if (next != null) {
      if (await this.ctx.storage.getAlarm() !== next) await this.ctx.storage.setAlarm(next);
    }
    else if (await this.ctx.storage.getAlarm() != null) await this.ctx.storage.deleteAlarm();
  }
  async alarm() { this.prune(this.now()); await this.schedule(); }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/incidents" || path.startsWith("/incidents/")) return this.incidents(request, path);
    if (path === "/live") return this.live(request);
    if (path !== "/reports") return json(404, { ok: false, code: "not_found" });
    let report;
    if (request.method === "POST") {
      try {
        if (Number(request.headers.get("content-length") || 0) > DIAGNOSTIC_BYTES) throw Error("too_large");
        report = parseDiagnostic(await request.text(), this.now());
      } catch { return json(400, { ok: false, code: "invalid_report" }); }
    } else if (!["GET", "DELETE"].includes(request.method)) return json(405, { ok: false, code: "method_not_allowed" });
    try {
      // Establish deletion scheduling BEFORE any new payload is committed. If scheduling
      // fails, no report is retained. Existing earlier alarms must never be postponed.
      if (report) {
        // Count every valid attempt, even when later storage/alarm work fails. Reject
        // over-budget requests before they can create/delete alarms on an empty inbox.
        if (!this.ctx.storage.transactionSync(() => this.reserve("upload", this.now())))
          return json(429, { ok: false, code: "quota_exceeded" });
        const earliest = this.earliest();
        const next = Math.min(earliest ?? Infinity, this.now() + RETENTION_MS);
        const current = await this.ctx.storage.getAlarm();
        if (current == null || current > next) await this.ctx.storage.setAlarm(next);
      }
      const response = this.ctx.storage.transactionSync(() => {
        const now = this.now(); this.prune(now);
        if (report) {
          const payload = JSON.stringify(report);
          const existing = [...this.sql.exec("SELECT * FROM diagnostic_reports WHERE id = ?", report.id)][0];
          if (existing) {
            if (existing.payload !== payload) return json(409, { ok: false, code: "report_id_conflict" });
            return json(200, { ok: true, id: existing.id, receivedAtMs: existing.received, expiresAtMs: existing.expires });
          }
          this.sql.exec("INSERT INTO diagnostic_reports (id, received, expires, payload) VALUES (?, ?, ?, ?)", report.id, now, now + RETENTION_MS, payload);
          this.sql.exec("DELETE FROM diagnostic_reports WHERE id NOT IN (SELECT id FROM diagnostic_reports ORDER BY received DESC, rowid DESC LIMIT 5)");
          return json(201, { ok: true, id: report.id, receivedAtMs: now, expiresAtMs: now + RETENTION_MS });
        }
        if (!this.reserve("read", now)) return json(429, { ok: false, code: "quota_exceeded" });
        if (request.method === "DELETE") {
          this.sql.exec("DELETE FROM diagnostic_reports");
          return json(200, { ok: true });
        }
        const reports = [...this.sql.exec("SELECT * FROM diagnostic_reports ORDER BY received DESC, rowid DESC LIMIT 5")]
          .map(row => ({ id: row.id, receivedAtMs: row.received, expiresAtMs: row.expires, report: JSON.parse(row.payload) }));
        return json(200, { ok: true, reports });
      });
      await this.schedule();
      return response;
    } catch { return json(503, { ok: false, code: "diagnostics_unavailable" }); }
  }
  /** 이상 순간 기록. POST /incidents(기기), GET /incidents(목록), GET /incidents/<id>(한 건), DELETE /incidents/<id>. */
  async incidents(request, path) {
    const id = path === "/incidents" ? null : path.slice("/incidents/".length);
    if (id !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
      return json(404, { ok: false, code: "not_found" });
    let incident;
    if (request.method === "POST") {
      if (id !== null) return json(405, { ok: false, code: "method_not_allowed" });
      try {
        if (Number(request.headers.get("content-length") || 0) > INCIDENT_BYTES) throw Error("too_large");
        incident = parseIncident(await request.text(), this.now());
      } catch { return json(400, { ok: false, code: "invalid_incident" }); }
    } else if (!(request.method === "GET" || (request.method === "DELETE" && id !== null)))
      return json(405, { ok: false, code: "method_not_allowed" });
    try {
      if (incident) {
        if (!this.ctx.storage.transactionSync(() => this.reserve("incidentUpload", this.now())))
          return json(429, { ok: false, code: "quota_exceeded" });
        const next = Math.min(this.earliest() ?? Infinity, this.now() + INCIDENT_RETENTION_MS);
        const current = await this.ctx.storage.getAlarm();
        if (current == null || current > next) await this.ctx.storage.setAlarm(next);
      }
      const response = this.ctx.storage.transactionSync(() => {
        const now = this.now(); this.prune(now);
        if (incident) {
          const payload = JSON.stringify(incident);
          const existing = [...this.sql.exec("SELECT * FROM incident_reports WHERE id = ?", incident.id)][0];
          if (existing) {
            if (existing.payload !== payload) return json(409, { ok: false, code: "incident_id_conflict" });
            return json(200, { ok: true, id: existing.id, receivedAtMs: existing.received, expiresAtMs: existing.expires });
          }
          this.sql.exec("INSERT INTO incident_reports (id, received, expires, payload) VALUES (?, ?, ?, ?)",
            incident.id, now, now + INCIDENT_RETENTION_MS, payload);
          this.sql.exec("DELETE FROM incident_reports WHERE id NOT IN (SELECT id FROM incident_reports ORDER BY received DESC, rowid DESC LIMIT ?)", INCIDENT_KEEP);
          return json(201, { ok: true, id: incident.id, receivedAtMs: now, expiresAtMs: now + INCIDENT_RETENTION_MS });
        }
        if (!this.reserve("incidentRead", now)) return json(429, { ok: false, code: "quota_exceeded" });
        if (request.method === "DELETE") {
          this.sql.exec("DELETE FROM incident_reports WHERE id = ?", id);
          return json(200, { ok: true });
        }
        if (id === null) {
          const incidents = [...this.sql.exec("SELECT id, received, expires, payload FROM incident_reports ORDER BY received DESC, rowid DESC")]
            .map(row => { const p = JSON.parse(row.payload);
              return { id: row.id, receivedAtMs: row.received, expiresAtMs: row.expires, createdAtMs: p.createdAtMs,
                versionCode: p.versionCode, triggers: p.triggers }; });
          return json(200, { ok: true, incidents });
        }
        const row = [...this.sql.exec("SELECT * FROM incident_reports WHERE id = ?", id)][0];
        if (!row) return json(404, { ok: false, code: "not_found" });
        return json(200, { ok: true, id: row.id, receivedAtMs: row.received, expiresAtMs: row.expires, incident: JSON.parse(row.payload) });
      });
      await this.schedule();
      return response;
    } catch { return json(503, { ok: false, code: "incidents_unavailable" }); }
  }
  /** 주행 중 1분 요약. POST /live(기기), GET /live(관리자: 최근 30분, 오래된 순). 24시간 뒤 지운다. */
  async live(request) {
    let tick;
    if (request.method === "POST") {
      try { tick = parseLive(await request.text(), this.now()); }
      catch { return json(400, { ok: false, code: "invalid_live" }); }
    } else if (request.method !== "GET") return json(405, { ok: false, code: "method_not_allowed" });
    try {
      const response = this.ctx.storage.transactionSync(() => {
        const now = this.now(); this.prune(now);
        if (!this.reserve(tick ? "liveUpload" : "liveRead", now)) return json(429, { ok: false, code: "quota_exceeded" });
        if (tick) {
          this.sql.exec("INSERT INTO live_ticks (received, expires, payload) VALUES (?, ?, ?)", now, now + LIVE_RETENTION_MS, JSON.stringify(tick));
          this.sql.exec("DELETE FROM live_ticks WHERE rowid NOT IN (SELECT rowid FROM live_ticks ORDER BY rowid DESC LIMIT ?)", LIVE_KEEP);
          return json(201, { ok: true, receivedAtMs: now });
        }
        const ticks = [...this.sql.exec("SELECT rowid AS seq, received, payload FROM live_ticks WHERE received > ? ORDER BY rowid", now - LIVE_READ_WINDOW_MS)]
          .map(row => ({ seq: row.seq, receivedAtMs: row.received, ...JSON.parse(row.payload) }));
        return json(200, { ok: true, ticks });
      });
      await this.schedule();
      return response;
    } catch { return json(503, { ok: false, code: "live_unavailable" }); }
  }
}
