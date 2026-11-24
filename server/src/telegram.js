const axios = require("axios");
const { query } = require("./db");

function getBotToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
}

async function loadTelegramConfig(userId) {
  if (!userId) return null;
  const token = getBotToken();
  if (!token) return null;

  const result = await query(
    `SELECT key, value FROM user_settings
     WHERE user_id = $1
       AND key IN ('telegram_chat_id', 'telegram_enabled')`,
    [userId]
  );
  const map = {};
  for (const row of result.rows) map[row.key] = row.value;

  const chatId = String(map.telegram_chat_id || "").trim();
  const enabled = String(map.telegram_enabled || "false") === "true";

  if (!enabled || !chatId) return null;
  return { token, chatId };
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function brandHeader(titleEmoji, title) {
  return [
    `🗓️ <b>Event Scheduler</b>`,
    `${titleEmoji} <b>${title}</b>`,
    "──────────────",
  ];
}

function withBrand(titleEmoji, title, lines) {
  return [...brandHeader(titleEmoji, title), ...lines.filter(Boolean)].join("\n");
}

async function sendTelegramMessage(token, chatId, text, parseMode = null) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  };
  if (parseMode) payload.parse_mode = parseMode;

  const response = await axios.post(url, payload, {
    timeout: 15000,
    validateStatus: () => true,
  });
  if (response.status < 200 || response.status >= 300 || !response.data?.ok) {
    const detail =
      response.data?.description ||
      response.data?.error ||
      `HTTP ${response.status}`;
    throw new Error(`Telegram send failed: ${detail}`);
  }
  return true;
}

async function notifyUserTelegram(userId, text, parseMode = null) {
  const config = await loadTelegramConfig(userId);
  if (!config) return false;
  await sendTelegramMessage(config.token, config.chatId, text, parseMode);
  return true;
}

function formatBodyForTelegram(raw) {
  if (raw == null || raw === "") return "(empty)";
  let text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
  try {
    text = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // keep as-is
  }
  // Telegram messages max ~4096 chars; keep room for the rest of the alert.
  const max = 3200;
  if (text.length > max) text = `${text.slice(0, max)}\n…(truncated)`;
  return text;
}

function parseReminderPayload(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      return {
        after_days: Math.max(0, Number(parsed.after_days) || 0),
        level: String(parsed.level || "").trim(),
        note: String(parsed.note || "").trim(),
      };
    }
  } catch {
    // plain-text note from older jobs
  }
  return { after_days: 0, level: "", note: text };
}

async function notifyJobFailure(job, detail, extras = {}) {
  if (!job?.user_id) return;
  const fullName = String(job.name || "").trim();
  const parts = fullName.split(" · ");
  const account = parts[0].trim() || fullName || `job #${job.id}`;
  const task = parts.length > 1 ? parts.slice(1).join(" · ").trim() : "";
  const kind = String(job.request_kind || "").toLowerCase();
  const requestLabel =
    kind === "event" || kind === "session"
      ? kind
      : kind || (String(job.url || "").includes("/session") ? "session" : "event");

  const statusCode =
    extras.statusCode != null
      ? extras.statusCode
      : job.last_status_code != null
        ? job.last_status_code
        : null;
  const statusLabel =
    statusCode != null
      ? `HTTP ${statusCode}`
      : detail || "unknown error";

  const responseBody = formatBodyForTelegram(
    extras.responseBody != null ? extras.responseBody : ""
  );

  const message = withBrand("❌", "Request failed", [
    `👤 <b>Account</b>`,
    `<code>${escapeHtml(account)}</code>`,
    "",
    task ? `📌 <b>Task:</b> ${escapeHtml(task)}` : null,
    `📨 <b>Request:</b> ${escapeHtml(requestLabel)}`,
    `⚠️ <b>Status:</b> ${escapeHtml(statusLabel)}`,
    "",
    `📄 <b>Response</b>`,
    `<pre>${escapeHtml(responseBody)}</pre>`,
  ]);

  try {
    await notifyUserTelegram(job.user_id, message, "HTML");
  } catch (err) {
    console.error("telegram notify error:", err.message);
  }
}

async function notifyPlanReminder(job) {
  if (!job?.user_id) return false;
  const fullName = String(job.name || "").trim();
  const parts = fullName.split(" · ");
  const account = parts[0].trim() || fullName || `job #${job.id}`;
  const levelFromName =
    parts.length > 2
      ? parts.slice(2).join(" · ").trim()
      : parts.length > 1
        ? parts.slice(1).join(" · ").replace(/^Reminder\s*·?\s*/i, "").trim()
        : "";

  const payload = parseReminderPayload(job.body);
  let afterDays = payload?.after_days || 0;
  let level = payload?.level || levelFromName;
  let note = payload?.note || "";

  if ((!afterDays || !level) && job.plan_step_id) {
    try {
      const stepResult = await query(
        `SELECT s.notify_after_days, s.notify_note, v.name AS variable_name
         FROM plan_steps s
         LEFT JOIN game_variables v ON v.id = s.variable_id
         WHERE s.id = $1`,
        [job.plan_step_id]
      );
      const step = stepResult.rows[0];
      if (step) {
        if (!afterDays) afterDays = Math.max(0, Number(step.notify_after_days) || 0);
        if (!level) level = String(step.variable_name || "").trim();
        if (!note) note = String(step.notify_note || "").trim();
      }
    } catch (err) {
      console.error("telegram reminder lookup error:", err.message);
    }
  }

  if (!note) note = "(no note)";
  const daysLabel =
    afterDays > 0
      ? `${afterDays} day${afterDays === 1 ? "" : "s"}`
      : "the scheduled delay";

  const triggerLine = level
    ? `This reminder was sent <b>${escapeHtml(daysLabel)}</b> after <b>${escapeHtml(level)}</b>.`
    : `This reminder was sent <b>${escapeHtml(daysLabel)}</b> after the event.`;

  const message = withBrand("🔔", "Plan reminder", [
    `👤 <b>Account</b>`,
    `<code>${escapeHtml(account)}</code>`,
    "",
    `⏱️ ${triggerLine}`,
    "",
    `📝 <b>Note</b>`,
    escapeHtml(note),
  ]);

  return notifyUserTelegram(job.user_id, message, "HTML");
}

async function maybeNotifyBatchFinished(job) {
  if (!job?.user_id || !job?.batch_id) return;
  if (String(job.request_kind || "").toLowerCase() === "notify") return;

  const pending = await query(
    `SELECT COUNT(*)::int AS others
     FROM jobs
     WHERE batch_id = $1
       AND id <> $2
       AND COALESCE(request_kind, '') <> 'notify'
       AND status NOT IN ('done', 'failed')`,
    [job.batch_id, job.id]
  );
  if ((pending.rows[0]?.others || 0) > 0) return;

  const summary = await query(
    `SELECT
       SPLIT_PART(MIN(j.name), ' · ', 1) AS account_name,
       MIN(g.name) AS game_name,
       MIN(pl.name) AS plan_name,
       COUNT(*) FILTER (WHERE COALESCE(j.request_kind, '') <> 'notify')::int AS job_count,
       COUNT(*) FILTER (
         WHERE COALESCE(j.request_kind, '') <> 'notify' AND j.status = 'done'
       )::int AS done_count,
       COUNT(*) FILTER (
         WHERE COALESCE(j.request_kind, '') <> 'notify' AND j.status = 'failed'
       )::int AS failed_count
     FROM jobs j
     LEFT JOIN games g ON g.id = j.game_id
     LEFT JOIN plans pl ON pl.id = j.plan_id
     WHERE j.batch_id = $1
       AND j.user_id = $2`,
    [job.batch_id, job.user_id]
  );
  const row = summary.rows[0];
  if (!row) return;

  const account =
    row.account_name ||
    String(job.name || "").split(" · ")[0].trim() ||
    "account";
  const failed = Number(row.failed_count) || 0;
  const done = Number(row.done_count) || 0;
  const total = Number(row.job_count) || done + failed;
  const titleEmoji = failed > done ? "❌" : "🎉";
  const title = failed > done ? "Account finished" : "Account finished";

  const message = withBrand(titleEmoji, title, [
    `👤 <b>Account</b>`,
    `<code>${escapeHtml(account)}</code>`,
    "",
    row.game_name ? `🎮 <b>Game:</b> ${escapeHtml(row.game_name)}` : null,
    row.plan_name ? `📋 <b>Plan:</b> ${escapeHtml(row.plan_name)}` : null,
    "",
    `📊 <b>Jobs:</b> ${total} total`,
    `✅ Ok: ${done}`,
    `❌ Failed: ${failed}`,
  ]);

  try {
    await notifyUserTelegram(job.user_id, message, "HTML");
  } catch (err) {
    console.error("telegram finish notify error:", err.message);
  }
}

module.exports = {
  getBotToken,
  loadTelegramConfig,
  sendTelegramMessage,
  notifyUserTelegram,
  notifyJobFailure,
  notifyPlanReminder,
  maybeNotifyBatchFinished,
  withBrand,
};
