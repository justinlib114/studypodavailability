"use strict";

// Isolated, in-memory tablet messaging. No LibCal calls, database or Sheets.
const { randomUUID, randomBytes, timingSafeEqual } = require("node:crypto");

const PODS = Object.freeze({
  "219899": "Pod 1 (Up to 4)",
  "219904": "Pod 2 (Up to 6)",
  "219900": "Pod 3 (Up to 4)",
});
const LIBCAL_ORIGIN = "https://greenburghlibrary.libcal.com";
const DURATIONS = new Set([15, 30, 60, 120]);
const MAX_TEXT = 350;

module.exports = function createPodMessages({
  now = Date.now,
  log = (event, details) => console.log(event, details),
  onMessageSent = () => {},
} = {}) {
  const records = new Map();
  const iso = (ms) => new Date(ms).toISOString();
  const appOrigin = new URL(process.env.GOOGLE_REDIRECT_URI ||
    "https://studypodavailability-v6hy.onrender.com/auth/google/callback").origin;
  const hasPod = (eid) => Object.hasOwn(PODS, eid);
  const isJSON = (req) => /^application\/json(?:\s*;|$)/i.test(req.get("Content-Type") || "");
  const fail = (res, status, error) => res.status(status).json({ ok: false, error });

  function audit(event, record, at) {
    // Do not log the message body, receipt token, or any patron details.
    log("POD TABLET MESSAGE", {
      event, messageId: record.id, podId: record.eid, podName: PODS[record.eid],
      sentBy: record.sentBy, at: iso(at), expiresAt: iso(record.expiresAtMs),
    });
  }

  function finish(record, status, at) {
    clearTimeout(record.expiryTimer);
    record.status = status;
    record.finishedAt = iso(at);
    record.text = ""; // Do not retain completed message text in memory.
    audit(status, record, at);
  }

  function latest(eid) {
    const record = records.get(eid);
    if (record && (record.status === "queued" || record.status === "displayed") &&
        now() >= record.expiresAtMs) {
      finish(record, record.displayedAt ? "expired-unacknowledged" : "expired-undelivered", record.expiresAtMs);
    }
    return record;
  }

  function publicMessage(eid, origin) {
    const r = latest(String(eid));
    if (origin !== LIBCAL_ORIGIN) return null;
    if (!r || !["queued", "displayed"].includes(r.status)) return null;
    return {
      id: r.id, text: r.text, sound: r.sound, receiptToken: r.receiptToken,
      remainingMs: Math.max(0, r.expiresAtMs - now()),
      expiresAt: iso(r.expiresAtMs),
    };
  }

  function staffStatus(eid) {
    const r = latest(eid);
    if (!r) return { eid, podName: PODS[eid], status: "none" };
    return {
      eid, podName: PODS[eid], id: r.id, status: r.status,
      sentBy: r.sentBy, sentAt: r.sentAt, expiresAt: iso(r.expiresAtMs),
      displayedAt: r.displayedAt || null, acknowledgedAt: r.acknowledgedAt || null,
      finishedAt: r.finishedAt || null,
    };
  }

  function allStatus() {
    return Object.keys(PODS).map(staffStatus);
  }

  function staffIdentity(req) {
    // These routes MUST be registered after the existing verified staff auth.
    return typeof req.session?.user?.email === "string" && req.session.user.email.trim();
  }

  function registerStaffRoutes(app) {
    app.get("/api/tablet-messages/status", (req, res) => {
      if (!staffIdentity(req)) return fail(res, 401, "Staff sign-in required.");
      return res.json({ ok: true, pods: allStatus() });
    });

    app.post("/api/tablet-messages/send", (req, res) => {
      const sentBy = staffIdentity(req);
      if (!sentBy) return fail(res, 401, "Staff sign-in required.");
      if (req.get("Origin") !== appOrigin) return fail(res, 403, "Invalid request origin.");
      if (!isJSON(req)) return fail(res, 415, "JSON required.");
      const { recipient, text, duration, sound } = req.body || {};
      const destinations = recipient === "all" ? Object.keys(PODS) :
        typeof recipient === "string" && hasPod(recipient) ? [recipient] : [];
      if (!destinations.length) return fail(res, 400, "Choose a valid study pod.");
      if (typeof text !== "string" || !text.trim() || text.trim().length > MAX_TEXT)
        return fail(res, 400, "Enter a message of 1–350 characters.");
      if (!DURATIONS.has(duration) || typeof sound !== "boolean")
        return fail(res, 400, "Invalid display duration or sound setting.");

      const at = now();
      for (const eid of destinations) {
        const previous = latest(eid);
        if (previous && ["queued", "displayed"].includes(previous.status))
          finish(previous, "replaced", at);
        const record = {
          id: randomUUID(), eid, text: text.trim(), sound, sentBy,
          sentAt: iso(at), expiresAtMs: at + duration * 1000,
          receiptToken: randomBytes(32).toString("hex"), status: "queued",
        };
        records.set(eid, record);
        // One history event per successfully queued destination (including All Pods).
        // Pass timestamps and IDs only, never message content or receipt tokens.
        onMessageSent({ eid, id: record.id, sentAt: record.sentAt });
        audit("queued", record, at);
        // One timer per active pod, not recurring polling. Also check
        // expiry on reads/receipts in case the event loop is delayed.
        record.expiryTimer = setTimeout(() => {
          if (records.get(eid) === record) latest(eid);
        }, duration * 1000 + 10);
        record.expiryTimer.unref?.();
      }
      return res.json({ ok: true, pods: allStatus() });
    });
  }

  // ONLY this narrowly scoped receipt route is installed before staff auth.
  // Origin + unpredictable event token limit accidental or blind receipts;
  // they are NOT proof of patron identity or device authentication.
  function registerTabletReceipt(app) {
    app.post("/api/tablet-messages/receipt/:eid", (req, res) => {
      if (req.get("Origin") !== LIBCAL_ORIGIN) return fail(res, 403, "Invalid tablet origin.");
      if (!isJSON(req)) return fail(res, 415, "JSON required.");
      const eid = String(req.params.eid || "");
      if (!hasPod(eid)) return fail(res, 404, "Unknown tablet.");
      const { id, token, event } = req.body || {};
      if (typeof id !== "string" || typeof token !== "string" ||
          !/^[0-9a-f]{64}$/.test(token) || !["displayed", "acknowledged"].includes(event))
        return fail(res, 400, "Invalid receipt.");
      const record = latest(eid);
      if (!record || id !== record.id ||
          !timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(record.receiptToken, "hex")))
        return fail(res, 404, "Message not found.");
      if (record.status === "acknowledged")
        return res.json({ ok: true, status: record.status }); // idempotent retry
      if (!["queued", "displayed"].includes(record.status))
        return fail(res, 410, "Message expired.");
      const at = now();
      if (!record.displayedAt) {
        record.displayedAt = iso(at);
        record.status = "displayed";
        audit("displayed", record, at);
      }
      if (event === "acknowledged") {
        record.acknowledgedAt = iso(at);
        finish(record, "acknowledged", at);
      }
      return res.json({ ok: true, status: record.status });
    });
  }

  return { publicMessage, registerTabletReceipt, registerStaffRoutes };
};
