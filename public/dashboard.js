let incidentPods = [];
let autoRefreshTimer = null;
let countdownTimer = null;

// Each refresh reads LibCal directly. Only one reservation read per tab at a time.
const RESERVATION_REFRESH_MS = 60_000;
const RESERVATION_REQUEST_TIMEOUT_MS = 75_000;
let reservationRequest = null;
let queuedRefresh = null;
let reservationActionPending = false;
let lastReservationSignature = null;
let hasLoadedReservations = false;
let cachedChimeHistory = null;
let chimeHistoryInFlight = null;

function ymdToday() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function fmtTime(dt) {
  try {
    const d = new Date(dt);
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return dt;
  }
}

function isSameDay(a, b) {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function fmtDateTime(dt) {
  const d = new Date(dt);
  return d.toLocaleString([], {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function fmtRange(fromDate, toDate) {
  if (!fromDate || !toDate) return "";

  if (isSameDay(fromDate, new Date())) {
    return `${fmtTime(fromDate)}–${fmtTime(toDate)}`;
  }

  return `${fmtDateTime(fromDate)}–${fmtTime(toDate)}`;
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function minutesUntil(isoEnd) {
  const end = new Date(isoEnd).getTime();
  const now = Date.now();
  return Math.ceil((end - now) / 60000);
}

// Checkout overdue is a display-only warning based on the latest
// confirmed reservation state. It does not establish actual occupancy.
const checkoutLibraryDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

function getCheckoutOverdueState(endIso, nowMs = Date.now()) {
  const endMs = Date.parse(endIso || "");
  if (!Number.isFinite(endMs) || !Number.isFinite(nowMs) || nowMs < endMs) return null;

  // Today's live operations only. Do not count old reservations as overdue
  // indefinitely when the dashboard is left open overnight.
  if (checkoutLibraryDate.format(endMs) !== checkoutLibraryDate.format(nowMs)) return null;

  const minutes = Math.floor((nowMs - endMs) / 60000);
  const severity = minutes >= 10 ? "urgent" : minutes >= 5 ? "late" : "warning";
  const elapsed = minutes === 0 ? "Less than 1 minute overdue"
    : minutes === 1 ? "1 minute overdue" : `${minutes} minutes overdue`;
  return { severity, elapsed };
}

function renderCheckoutOverdueIndicator(reservation) {
  if (!reservation || normalizeStatus(reservation.checkInStatus) !== "checked_in" ||
      String(reservation.status || "").trim().toLowerCase() !== "confirmed" ||
      !Number.isFinite(Date.parse(reservation.toDate || ""))) return "";

  // Render hidden initially; the existing renderCountdown() runs immediately
  // after the table is built and every 30 seconds thereafter.
  return `
    <div class="checkout-overdue" data-checkout-overdue-end="${escapeHtml(reservation.toDate)}"
         title="Based on the last retrieved LibCal check-in status; does not confirm physical occupancy." hidden>
      <span class="checkout-overdue-title">Checkout overdue</span>
      <span class="checkout-overdue-elapsed"></span>
    </div>
  `;
}

function updateCheckoutOverdueIndicators(nowMs = Date.now()) {
  document.querySelectorAll("[data-checkout-overdue-end]").forEach((el) => {
    const state = getCheckoutOverdueState(el.getAttribute("data-checkout-overdue-end"), nowMs);
    if (!state) {
      el.hidden = true;
      return;
    }
    const elapsed = el.querySelector(".checkout-overdue-elapsed");
    if (elapsed && elapsed.textContent !== state.elapsed) elapsed.textContent = state.elapsed;
    const className = `checkout-overdue checkout-overdue--${state.severity}`;
    if (el.className !== className) el.className = className;
    el.hidden = false;
  });
}

function renderCountdown() {
  document.querySelectorAll("[data-endtime]").forEach((el) => {
    const endIso = el.getAttribute("data-endtime");
    const mins = minutesUntil(endIso);

    if (mins <= 0) {
      el.textContent = "Ended";
      el.className = "muted";
    } else if (mins === 1) {
      el.textContent = "Ends in 1 min";
      el.className = "reserved";
    } else {
      el.textContent = `Ends in ${mins} min`;
      el.className = "reserved";
    }
  });

  updateCheckoutOverdueIndicators();
}

function normalizeStatus(status) {
  const s = String(status || "").trim().toLowerCase();

  if (s === "-" || s === "not checked in") return "not_checked_in";
  if (s === "in" || s === "checked in") return "checked_in";
  if (s === "out" || s === "checked out") return "checked_out";

  return "unknown";
}

function renderCheckStatusText(reservation) {
  if (!reservation) return "—";

  const normalized = normalizeStatus(reservation.checkInStatus);

  if (normalized === "checked_in") return "Checked In";
  if (normalized === "checked_out") return "Checked Out";
  return normalized === "not_checked_in" ? "Not Checked In" : "Status Unknown";
}

function renderCheckStatusClass(reservation) {
  if (!reservation) return "";

  const normalized = normalizeStatus(reservation.checkInStatus);

  if (normalized === "checked_in") return "check-in";
  if (normalized === "checked_out") return "check-out";
  return normalized === "not_checked_in" ? "check-none" : "muted";
}

function renderStatusCell(p) {
  const baseStatus = p.status === "Reserved" ? "Reserved" : "Available";
  const checkText = p.active ? renderCheckStatusText(p.active) : "—";
  const checkClass = p.active ? renderCheckStatusClass(p.active) : "";

  return `
    <div class="${baseStatus === "Reserved" ? "reserved" : "available"}">
      ${escapeHtml(baseStatus)}
    </div>
    <div class="check-status ${checkClass}">
      ${escapeHtml(checkText)}
    </div>
  `;
}

function getButtonState(reservation) {
  if (!reservation || !reservation.bookId || !reservation.checkInCode) {
    return {
      canCheckIn: false,
      canCheckOut: false,
    };
  }

  const normalized = normalizeStatus(reservation.checkInStatus);

  if (normalized === "checked_in") {
    return {
      canCheckIn: false,
      canCheckOut: true,
    };
  }

  if (normalized === "checked_out" || normalized === "unknown") {
    return {
      canCheckIn: false,
      canCheckOut: false,
    };
  }

  return {
    canCheckIn: true,
    canCheckOut: false,
  };
}

function actionButtons(reservation, podName, columnName) {
  if (!reservation) return "";

  const state = getButtonState(reservation);
  const checkInDisabled = state.canCheckIn ? "" : "disabled";
  const checkOutDisabled = state.canCheckOut ? "" : "disabled";

  return `
    <div class="action-buttons"
      data-book-id="${escapeHtml(reservation.bookId || "")}"
      data-check-in-code="${escapeHtml(reservation.checkInCode || "")}"
      data-patron="${escapeHtml(reservation.patron || "")}"
      data-pod-name="${escapeHtml(podName || "")}"
      data-time-range="${escapeHtml(fmtRange(reservation.fromDate, reservation.toDate))}"
      data-column-name="${escapeHtml(columnName || "")}">
      <button type="button" class="action-btn btn-checkin" data-action="checkin" ${checkInDisabled}>Check In</button>
      <button type="button" class="action-btn btn-checkout" data-action="checkout" ${checkOutDisabled}>Check Out</button>
    </div>
  `;
}

function renderCurrentReservation(active, podName) {
  if (!active) return `<span class="muted">—</span>`;

  return `
    <strong>${escapeHtml(active.patron || "—")}</strong><br/>
    <div>
      <span class="card-number">${escapeHtml(active.account || "—")}</span>
    </div>
    <div>${escapeHtml(fmtRange(active.fromDate, active.toDate))}</div>
    <div><span data-endtime="${escapeHtml(active.toDate)}" class="reserved"></span></div>
    <div class="check-status ${renderCheckStatusClass(active)}">
      ${escapeHtml(renderCheckStatusText(active))}
    </div>
    ${renderCheckoutOverdueIndicator(active)}
    ${actionButtons(active, podName, "Current Reservation")}
    ${incidentLinkedButton(active, podName, "active")}
  `;
}

function renderNextReservation(next, podName) {
  if (!next) return `<span class="muted">—</span>`;

  return `
    <strong>${escapeHtml(next.patron || "—")}</strong><br/>
    <div>
      <span class="card-number">${escapeHtml(next.account || "—")}</span>
    </div>
    <div>${escapeHtml(fmtRange(next.fromDate, next.toDate))}</div>
    <div class="check-status ${renderCheckStatusClass(next)}">
      ${escapeHtml(renderCheckStatusText(next))}
    </div>
    ${actionButtons(next, podName, "Next Reservation")}
    ${incidentLinkedButton(next, podName, "next")}
  `;
}

function renderLastReservation(last, podName) {
  if (!last) return `<span class="muted">—</span>`;

  const checkClass = renderCheckStatusClass(last);
  const checkText = renderCheckStatusText(last);

  return `
    <div class="recently-ended-label">Recently Ended</div>
    <strong>${escapeHtml(last.patron || "—")}</strong><br/>
    <div>
      <span class="card-number">${escapeHtml(last.account || "—")}</span>
    </div>
    <div>${escapeHtml(fmtRange(last.fromDate, last.toDate))}</div>
    <div class="check-status ${checkClass}">
      ${escapeHtml(checkText)}
    </div>
    ${renderCheckoutOverdueIndicator(last)}
    ${actionButtons(last, podName, "Last Reservation")}
    ${incidentLinkedButton(last, podName, "last")}
  `;
}



/* ==========================================================
   Staff incident reporting — independent from reservation
   actions, automatic warnings, and overtime chime controls.
========================================================= */
let incidentMode = "general";
let incidentReference = "";

function incidentLinkedButton(reservation, podName, slot) {
  if (!reservation?.bookId || !reservation?.fromDate) return "";
  return `<div class="incident-reservation-link">
    <button type="button" class="btn-incident-linked"
      data-incident-slot="${escapeHtml(slot)}"
      data-incident-eid="${escapeHtml(reservation.eid || "")}">
      Document Incident
    </button>
  </div>`;
}

function newIncidentReference() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `INC-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function incidentLocalDateTime() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function populateIncidentPodChoices() {
  const select = document.getElementById("incident-pod-id");
  if (!select) return;
  select.replaceChildren();
  incidentPods.forEach((p) => {
    const option = document.createElement("option");
    option.value = String(p.eid);
    option.textContent = p.name;
    select.appendChild(option);
  });
  const option = document.createElement("option");
  option.value = "multiple";
  option.textContent = "Multiple pods / Other";
  select.appendChild(option);
}

function setIncidentFeedback(message, error = false) {
  const field = document.getElementById("incident-feedback");
  field.textContent = message || "";
  field.className = error ? "incident-feedback incident-error" : "incident-feedback";
}

function openIncidentDialog(kind, pod = null, booking = null) {
  const dialog = document.getElementById("incident-dialog");
  const form = document.getElementById("incident-form");
  if (!dialog || !form) return;
  form.reset();
  incidentMode = kind;
  incidentReference = newIncidentReference();
  form.dataset.podId = String(pod?.eid || "");
  form.dataset.bookId = String(booking?.bookId || "");
  form.dataset.fromDate = String(booking?.fromDate || "");
  document.getElementById("incident-at").value = incidentLocalDateTime();
  document.getElementById("incident-general-fields").hidden = kind !== "general";
  document.getElementById("incident-linked-fields").hidden = kind !== "linked";
  document.getElementById("incident-dialog-title").textContent = kind === "linked" ? "Document Reservation Incident" : "Document General Incident";
  setIncidentFeedback("");
  populateIncidentPodChoices();
  if (pod?.eid) document.getElementById("incident-pod-id").value = String(pod.eid);

  if (kind === "linked" && pod && booking) {
    const fields = [
      ["incident-linked-pod", pod.name],
      ["incident-linked-name", booking.patron || "Not provided"],
      ["incident-linked-card", booking.account || "Not provided"],
      ["incident-linked-book", booking.bookId],
      ["incident-linked-time", fmtRange(booking.fromDate, booking.toDate)],
    ];
    fields.forEach(([id, value]) => { document.getElementById(id).textContent = value; });
  }
  if (typeof dialog.showModal === "function") dialog.showModal();
  else { dialog.setAttribute("open", ""); }
  document.getElementById("incident-at").focus();
}

function wireIncidentLinkedButtons() {
  document.querySelectorAll(".btn-incident-linked").forEach((button) => {
    button.addEventListener("click", () => {
      const pod = incidentPods.find((p) => String(p.eid) === button.dataset.incidentEid);
      const slot = button.dataset.incidentSlot;
      const booking = pod && ["active", "next", "last"].includes(slot) ? pod[slot] : null;
      if (!booking) return showMessage("Reservation is no longer shown. Refresh the dashboard.", "error");
      openIncidentDialog("linked", pod, booking);
    });
  });
}

async function submitIncidentReport(event) {
  event.preventDefault();
  const form = document.getElementById("incident-form");
  const submit = document.getElementById("incident-submit");
  const localValue = document.getElementById("incident-at").value;
  const date = new Date(localValue);
  if (!Number.isFinite(date.getTime())) {
    return setIncidentFeedback("Choose a valid incident date and time.", true);
  }
  if (!form.reportValidity()) return;

  const payload = {
    reference: incidentReference,
    kind: incidentMode,
    podId: incidentMode === "linked" ? form.dataset.podId : document.getElementById("incident-pod-id").value,
    bookId: incidentMode === "linked" ? form.dataset.bookId : "",
    fromDate: incidentMode === "linked" ? form.dataset.fromDate : "",
    patronName: incidentMode === "general" ? document.getElementById("incident-patron-name").value : "",
    libraryCard: incidentMode === "general" ? document.getElementById("incident-library-card").value : "",
    incidentAt: date.toISOString(),
    incidentType: document.getElementById("incident-type").value,
    description: document.getElementById("incident-description").value,
    actionType: document.getElementById("incident-action").value,
    actionDetails: document.getElementById("incident-action-details").value,
  };
  if (payload.description.trim().length < 10) {
    return setIncidentFeedback("Enter a description of at least 10 characters.", true);
  }

  submit.disabled = true;
  setIncidentFeedback("Sending incident report…");
  try {
    const response = await fetch("/api/incident-report", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error(result.error || "Could not submit incident report.");
    document.getElementById("incident-dialog").close();
    showMessage(`Incident report emailed to designated recipients. Reference: ${result.reference}`, "success");
  } catch (error) {
    setIncidentFeedback(error.message || "Incident report failed.", true);
  } finally {
    submit.disabled = false;
  }
}

function initIncidentReporting() {
  document.getElementById("incident-general-button").addEventListener("click", () => openIncidentDialog("general"));
  document.getElementById("incident-cancel").addEventListener("click", () => document.getElementById("incident-dialog").close());
  document.getElementById("incident-form").addEventListener("submit", submitIncidentReport);
}

function showMessage(message, type = "info") {
  const el = document.getElementById("message");
  if (!el) return;
  el.textContent = message;
  el.className = `message ${type}`;
}

function clearMessage() {
  const el = document.getElementById("message");
  if (!el) return;
  el.textContent = "";
  el.className = "message hidden";
}

function setBusyState(isBusy) {
  if (reservationActionPending === isBusy) return;
  reservationActionPending = isBusy;
  document.querySelectorAll(".action-btn").forEach((btn) => {
    if (isBusy) {
      btn.dataset.wasDisabled = btn.disabled ? "true" : "false";
      btn.disabled = true;
    } else if (btn.dataset.wasDisabled !== undefined) {
      btn.disabled = btn.dataset.wasDisabled === "true";
      delete btn.dataset.wasDisabled;
    }
  });

  const refreshBtn = document.getElementById("refresh");
  if (refreshBtn) {
    refreshBtn.disabled = isBusy;
  }
}

async function postReservationAction(payload) {
  const r = await fetch("/api/reservation-action", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
    },
    body: JSON.stringify(payload),
  });

  const data = await r.json().catch(() => ({}));

  if (!r.ok || !data.ok) {
    throw new Error(data.detail || data.error || "Action failed.");
  }

  return data;
}

async function handleReservationAction(container, action) {
  if (reservationActionPending) return;
  try {
    const payload = {
      action,
      bookId: container.dataset.bookId || "",
      checkInCode: container.dataset.checkInCode || "",
      patron: container.dataset.patron || "",
      podName: container.dataset.podName || "",
      timeRange: container.dataset.timeRange || "",
      columnName: container.dataset.columnName || "",
    };

    if (!payload.bookId) {
      throw new Error("Missing bookId for this reservation.");
    }

    if (!payload.checkInCode) {
      throw new Error("Missing check-in code for this reservation.");
    }

    setBusyState(true);
    // A read begun before the action must not repaint the table afterward.
    // Let it finish instead of spawning competing server-side API requests.
    if (reservationRequest) reservationRequest.discard = true;
    if (autoRefreshTimer) clearTimeout(autoRefreshTimer);
    showMessage(`${action === "checkin" ? "Checking in" : "Checking out"} ${payload.patron || "reservation"}...`, "info");

    const result = await postReservationAction(payload);

    setBusyState(false);
    void loadData(true, "action");
    showMessage(result.message || "Action completed.", "success");
    // A confirmed prior action is informational, not a new action or an error.
    if (!result.alreadyCompleted) alert(result.message || "Action completed.");
  } catch (e) {
    setBusyState(false);
    // Reconcile the displayed state even when the action fails.
    void loadData(true, "action");
    showMessage(e.message || "Action failed.", "error");
    alert(e.message || "Action failed.");
  }
}

function wireActionButtons() {
  document.querySelectorAll(".action-buttons").forEach((container) => {
    const checkInBtn = container.querySelector('[data-action="checkin"]');
    const checkOutBtn = container.querySelector('[data-action="checkout"]');

    if (checkInBtn && !checkInBtn.disabled) {
      checkInBtn.addEventListener("click", () => {
        handleReservationAction(container, "checkin");
      });
    }

    if (checkOutBtn && !checkOutBtn.disabled) {
      checkOutBtn.addEventListener("click", () => {
        handleReservationAction(container, "checkout");
      });
    }
  });
}


// Update the compact chime/message history under each pod.
// The server is the source of truth, so multiple staff computers see the
// same counts after refreshing. This does not affect the tablet polling API.
function formatChimeSentTime(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "Unknown time";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(date);
}

// Repaint the sent-history summaries immediately from the last successful read.
// This keeps their counts visible when reservations update more frequently.
function renderPodAlertHistory(data) {
  document.querySelectorAll(".pod-alert-history").forEach((details) => {
    const eid = details.dataset.eid;
    const podHistory = data.pods?.[eid];
    // Accept the legacy chime-only response during a staged deployment.
    const entries = podHistory?.entries || (podHistory?.sentAt || [])
      .map((sentAt) => ({ sentAt, type: "chime" }));
    const chimes = podHistory?.chimeCount ?? entries.filter((item) => item.type === "chime").length;
    const messages = podHistory?.messageCount ?? entries.filter((item) => item.type === "message").length;
    const count = chimes + messages;
    const summary = details.querySelector("summary");
    const list = details.querySelector(".pod-alert-history-list");
    summary.textContent = `Sent today: ${count} (${chimes} chime${chimes === 1 ? "" : "s"}, ${messages} message${messages === 1 ? "" : "s"})`;
    list.replaceChildren();

    if (entries.length === 0) {
      const item = document.createElement("li");
      item.textContent = "No chimes or messages sent today.";
      list.appendChild(item);
    } else {
      entries.forEach(({ type, sentAt }) => {
        const item = document.createElement("li");
        const label = type === "message" ? "Tablet message" : "Overtime chime";
        item.textContent = `${label} — ${formatChimeSentTime(sentAt)}`;
        list.appendChild(item);
      });
    }
  });
}

async function refreshPodAlertHistory(force = false) {
  // A history snapshot from yesterday must not appear in today's dashboard.
  // Use library time, even on a staff computer in another timezone.
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const libraryToday = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
  if (cachedChimeHistory && cachedChimeHistory.date !== libraryToday) {
    cachedChimeHistory = null;
  }

  if (cachedChimeHistory) renderPodAlertHistory(cachedChimeHistory);

  // The history endpoint now reads Render memory only. Refresh with each
  // reservation update and immediately after a chime or message is sent.
  // If a read started before a send completed, force a fresh read afterward.
  while (chimeHistoryInFlight) {
    if (!force) return chimeHistoryInFlight;
    await chimeHistoryInFlight;
  }

  const request = (async () => {
    try {
      const response = await fetch(`/api/pod-alert-history?_ts=${Date.now()}`, {
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data.ok) throw new Error("Alert history unavailable");

      cachedChimeHistory = data;
      renderPodAlertHistory(data);
    } catch (error) {
      // A history request error must not affect LibCal reservations.
      console.warn("Pod send history unavailable:", error.message);
      if (!cachedChimeHistory) {
        document.querySelectorAll(".pod-alert-history summary").forEach((summary) => {
          summary.textContent = "History unavailable";
        });
      }
    }
  })();
  chimeHistoryInFlight = request;
  try {
    await request;
  } finally {
    if (chimeHistoryInFlight === request) chimeHistoryInFlight = null;
  }
}

async function sendPodOvertimeAlert(button) {
  const eid = button.dataset.eid || "";
  const podName = button.dataset.podName || "";

  if (!eid) {
    alert("Missing pod ID.");
    return;
  }

  const originalText = button.textContent;

  button.disabled = true;
  button.textContent = "Sending…";

  try {
    const r = await fetch("/api/pod-alert", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({
        eid,
        podName,
      }),
    });

    const data = await r.json().catch(() => ({}));

    if (!r.ok || !data.ok) {
      throw new Error(data.detail || data.error || "Could not send overtime alert.");
    }

    button.textContent = "Sent ✓";
    showMessage(`Overtime alert sent to ${podName || "pod"}.`, "success");
    // Display the updated count immediately, without refreshing the table.
    void refreshPodAlertHistory(true);

    setTimeout(() => {
      button.textContent = originalText;
      button.disabled = false;
    }, 1500);
  } catch (e) {
    button.textContent = "Error";
    showMessage(e.message || "Could not send overtime alert.", "error");
    alert(e.message || "Could not send overtime alert.");

    setTimeout(() => {
      button.textContent = originalText;
      button.disabled = false;
    }, 2000);
  }
}

function wireOvertimeAlertButtons() {
  document.querySelectorAll(".btn-overtime-alert").forEach((button) => {
    button.addEventListener("click", () => {
      sendPodOvertimeAlert(button);
    });
  });
}

async function loadData(force = false, source = force ? "manual" : "automatic") {
  if (reservationActionPending) {
    if (force) queuedRefresh = source;
    return;
  }
  if (reservationRequest) {
    if (force) {
      queuedRefresh = source;
      reservationRequest.discard = true;
      const button = document.getElementById("refresh");
      if (button) { button.textContent = "Refresh queued…"; button.setAttribute("aria-busy", "true"); }
    }
    return;
  }
  queuedRefresh = null;
  const controller = new AbortController();
  const request = { controller, timedOut: false, discard: false };
  reservationRequest = request;
  const timeout = setTimeout(() => {
    request.timedOut = true;
    controller.abort();
  }, RESERVATION_REQUEST_TIMEOUT_MS);
  const refreshBtn = document.getElementById("refresh");
  if (force && refreshBtn) {
    refreshBtn.textContent = "Refreshing…";
    refreshBtn.setAttribute("aria-busy", "true");
  }

  const tbody = document.getElementById("rows");
  const meta = document.getElementById("meta");

  const dateEl = document.getElementById("date");
  const selectedDate = dateEl?.value || ymdToday();
  if (dateEl && !dateEl.value) dateEl.value = selectedDate;

  // Keep the previous reservation data visible during background polling.
  // Otherwise the entire table would flash "Loading" every minute.
  if (!hasLoadedReservations) {
    tbody.innerHTML = `<tr><td colspan="6" class="muted">Loading…</td></tr>`;
  }

  if (((force && source !== "action") || !hasLoadedReservations) &&
      !document.getElementById("message")?.textContent.startsWith("Reservation refresh failed.")) clearMessage();

  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }

  try {
    const url = `/api/pods-status?start=${encodeURIComponent(selectedDate)}&end=${encodeURIComponent(selectedDate)}&source=${encodeURIComponent(source)}&_ts=${Date.now()}`;
    const r = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      headers: {
        "Cache-Control": "no-cache",
      },
    });

    if (!r.ok) {
      const t = await r.text();
      throw new Error(`HTTP ${r.status}: ${t}`);
    }

    const data = await r.json();
    if (reservationRequest !== request || request.discard || reservationActionPending) return;
    if (controller.signal.aborted) throw new Error("Request aborted");
    if (!data || !Array.isArray(data.results) || !data.range || !Number.isFinite(Date.parse(data.now))) {
      throw new Error("Unexpected reservation response.");
    }
    if (document.getElementById("message")?.textContent.startsWith("Reservation refresh failed.")) clearMessage();
    incidentPods = data.results;
    const updated = new Date(data.now).toLocaleString();

    meta.textContent = `Date: ${data.range.start} | Updated: ${updated}`;
    hasLoadedReservations = true;
    // Avoid replacing focused controls, chime history and countdown elements
    // every minute if the actual reservations have not changed.
    const signature = JSON.stringify([data.range, data.results]);
    if (signature === lastReservationSignature) {
      renderCountdown();
      void refreshPodAlertHistory();
      return;
    }
    lastReservationSignature = signature;
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;

    if (!data.results || !data.results.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted">No pods returned.</td></tr>`;
      return;
    }

    // Preserve each expanded history while the dashboard auto-refreshes.
    const expandedHistories = new Set(
      Array.from(tbody.querySelectorAll(".pod-alert-history[open]"),
        (details) => details.dataset.eid)
    );

    tbody.innerHTML = data.results
      .map((p) => `
        <tr>
          <td>${escapeHtml(p.name || "")}</td>
          <td>${renderStatusCell(p)}</td>
          <td>${renderCurrentReservation(p.active, p.name)}</td>
          <td>${renderNextReservation(p.next, p.name)}</td>
          <td class="last-reservation">${renderLastReservation(p.last, p.name)}</td>
          <td class="alert-column">
            <button
              type="button"
              class="btn-overtime-alert"
              data-eid="${escapeHtml(p.eid || "")}"
              data-pod-name="${escapeHtml(p.name || "")}">
              🔔 Overtime Chime
            </button>
            <details
              class="pod-alert-history"
              data-eid="${escapeHtml(p.eid || "")}" 
              ${expandedHistories.has(String(p.eid)) ? "open" : ""}>
              <summary title="Counts include queued sends, not acknowledgments. Reset at midnight New York time or when the server restarts.">Sent today: …</summary>
              <ol class="pod-alert-history-list">
                <li>Loading history…</li>
              </ol>
            </details>
          </td>
        </tr>
      `)
      .join("");

    wireActionButtons();
    wireIncidentLinkedButtons();
    wireOvertimeAlertButtons();
    renderCountdown();

    // Refresh the lightweight in-memory history independently of bookings.
    // Send-history errors are handled inside this function.
    void refreshPodAlertHistory();

    countdownTimer = setInterval(renderCountdown, 30000);
  } catch (e) {
    if (reservationRequest !== request || request.discard || reservationActionPending) return;
    const message = request.timedOut ? "LibCal request timed out. Please retry." : e.message;
    if (hasLoadedReservations) {
      showMessage(`Reservation refresh failed. Showing last retrieved data: ${message}`, "error");
    } else {
      meta.textContent = "—";
      tbody.innerHTML = `<tr><td colspan="6" class="error">${escapeHtml(message)}</td></tr>`;
    }
  } finally {
    clearTimeout(timeout);
    // Finish the current request, then run at most one queued manual/action refresh.
    if (reservationRequest === request) {
      reservationRequest = null;
      if (refreshBtn) {
        refreshBtn.textContent = "Refresh";
        refreshBtn.removeAttribute("aria-busy");
      }
      if (!reservationActionPending) {
        if (queuedRefresh) {
          const nextSource = queuedRefresh;
          queuedRefresh = null;
          void loadData(true, nextSource);
        } else {
          autoRefreshTimer = setTimeout(() => loadData(false, "automatic"), RESERVATION_REFRESH_MS);
        }
      }
    }
  }
}

document.getElementById("refresh").addEventListener("click", () => loadData(true));
window.addEventListener("DOMContentLoaded", () => loadData(true, "initial"));

(() => {
  const today = ymdToday();
  const dateEl = document.getElementById("date");
  if (dateEl && !dateEl.value) dateEl.value = today;
  dateEl?.addEventListener("change", () => {
    if (dateEl.value) void loadData(true, "manual");
  });
})();

window.addEventListener("DOMContentLoaded", initIncidentReporting);
