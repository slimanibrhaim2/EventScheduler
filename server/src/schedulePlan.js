const { query } = require("./db");
const {
  applyTemplate,
  withEndpoint,
  addTimeSpentNoise,
  bumpTimeSpentAfterSession,
} = require("./applyTemplate");

function addDelay(base, step) {
  const date = new Date(base);
  date.setDate(date.getDate() + (Number(step.delay_days) || 0));
  date.setHours(date.getHours() + (Number(step.delay_hours) || 0));
  date.setMinutes(date.getMinutes() + (Number(step.delay_minutes) || 0));
  return date;
}

function minutesOfDay(step) {
  return (Number(step.delay_hours) || 0) * 60 + (Number(step.delay_minutes) || 0);
}

function randomSessionEventGapMs() {
  return 30000 + Math.floor(Math.random() * 30001);
}

async function insertJob(fields, db = query) {
  const createdAt = fields.createdAt ? new Date(fields.createdAt) : null;
  const keepCreated = createdAt && !Number.isNaN(createdAt.getTime());
  const result = await db(
    `INSERT INTO jobs
      (name, method, url, headers, body, run_at, proxy_id, user_id, game_id, plan_id, plan_step_id, batch_id, request_kind, notes${
        keepCreated ? ", created_at" : ""
      })
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14${keepCreated ? ", $15" : ""})
     RETURNING *`,
    [
      fields.name,
      fields.filled.method,
      fields.filled.url,
      JSON.stringify(fields.filled.headers || {}),
      fields.filled.body || null,
      fields.runAt.toISOString(),
      fields.proxy_id || null,
      fields.user_id || null,
      fields.game_id,
      fields.plan_id,
      fields.plan_step_id || null,
      fields.batch_id,
      fields.request_kind,
      String(fields.notes || "").trim(),
      ...(keepCreated ? [createdAt.toISOString()] : []),
    ]
  );
  return result.rows[0];
}

/**
 * Build session, event, and reminder jobs for one account.
 * Days in the span with no level get a single session.
 */
async function createScheduledJobs({
  parsed,
  steps,
  accountName,
  userId,
  gameId,
  planId,
  proxyId,
  batchId,
  notes,
  startedAt,
  noise,
  initialTimeSpent = 0,
  initialEventToken = "",
  createdAt = null,
  db = query,
}) {
  const created = [];
  const SESSION_COVER_MS = 20 * 60 * 1000;
  const MIN_GAP_MS = 30000;

  const plannedSteps = steps.map((step) => {
    const copy = { ...step };
    if (copy.run_at) {
      const end = new Date(copy.run_at);
      if (!Number.isNaN(end.getTime())) {
        const startDay = new Date(startedAt.getFullYear(), startedAt.getMonth(), startedAt.getDate());
        const endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate());
        copy.delay_days = Math.max(0, Math.round((endDay.getTime() - startDay.getTime()) / 86400000));
        copy.delay_hours = end.getHours();
        copy.delay_minutes = end.getMinutes();
        copy.eventAt = end;
      }
    }
    return copy;
  });

  const byDay = new Map();
  for (const step of plannedSteps) {
    const day = Number(step.delay_days) || 0;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(step);
  }

  const maxDay = Math.max(...[...byDay.keys()]);
  let lastTimeSpent = Number(initialTimeSpent) || 0;
  let lastEventToken = String(initialEventToken || "");
  let lastEventDay = -1;

  function sortedDayEvents(d) {
    return (byDay.get(d) || []).slice().sort((a, b) => minutesOfDay(a) - minutesOfDay(b));
  }

  function dayFirstTimeValue(d) {
    const events = sortedDayEvents(d);
    if (!events.length) return null;
    const n = Number(events[0].time_value);
    return Number.isFinite(n) ? n : null;
  }

  function nextEventTokenFrom(fromDay) {
    for (let d = fromDay; d <= maxDay; d += 1) {
      const events = sortedDayEvents(d);
      if (events.length > 0) {
        return String(events[0].variable_value || "");
      }
    }
    return lastEventToken || "";
  }

  function nextEventDayFrom(fromDay) {
    for (let d = fromDay; d <= maxDay; d += 1) {
      if (sortedDayEvents(d).length > 0) return d;
    }
    return null;
  }

  function emptyDaySessionTimeSpent(day) {
    const TIME_SPENT_MAX = 999999;
    const nextDay = nextEventDayFrom(day);
    const prevDay = lastEventDay;
    const prevT = Number(lastTimeSpent) || 0;

    let value;
    if (nextDay == null) {
      value = prevT + Math.max(30, Math.floor((Number(noise) || 300) / 3));
    } else {
      const nextTRaw = dayFirstTimeValue(nextDay);
      const nextT = nextTRaw == null ? prevT + 300 : nextTRaw;
      const startDay = prevDay >= 0 ? prevDay : -1;
      const startT = prevDay >= 0 ? prevT : 0;
      const span = nextDay - startDay;
      if (span <= 0) {
        value = Math.min(prevT + 30, Math.max(0, nextT - 90));
      } else {
        const fraction = (day - startDay) / span;
        value = startT + (nextT - startT) * fraction;
        const ceiling = Math.max(startT, nextT - 90);
        value = Math.min(value, ceiling);
      }
    }

    value = Math.max(value, prevT + 1);
    const nextTCap = nextDay != null ? dayFirstTimeValue(nextDay) : null;
    if (nextTCap != null) {
      value = Math.min(value, Math.max(prevT + 1, nextTCap - 61));
    }
    value = Math.min(TIME_SPENT_MAX, Math.max(0, Math.round(value)));
    return String(value);
  }

  async function createSessionJob({ day, runAt, timeSpent, label, eventToken }) {
    const token = String(eventToken || lastEventToken || "");
    const sessionTemplate = withEndpoint(parsed, "session");
    const sessionFilled = applyTemplate(sessionTemplate, {
      event_token: token,
      value: token,
      time_spent: timeSpent,
      time_value: timeSpent,
      variable_name: label,
    });
    return insertJob(
      {
        name: `${accountName} · ${label}`,
        filled: sessionFilled,
        runAt,
        proxy_id: proxyId,
        user_id: userId,
        game_id: gameId,
        plan_id: planId,
        plan_step_id: null,
        batch_id: batchId,
        request_kind: "session",
        notes,
        createdAt,
      },
      db
    );
  }

  for (let day = 0; day <= maxDay; day += 1) {
    const dayEvents = sortedDayEvents(day);

    if (dayEvents.length === 0) {
      const sessionTimeSpent = emptyDaySessionTimeSpent(day);
      lastTimeSpent = Number(sessionTimeSpent) || lastTimeSpent;
      const MIN_EMPTY_SESSION_MS = 30 * 60 * 1000;
      let sessionAt = addDelay(startedAt, { delay_days: day, delay_hours: 0, delay_minutes: 0 });
      const earliest = new Date(startedAt.getTime() + MIN_EMPTY_SESSION_MS);
      if (sessionAt < earliest) sessionAt = earliest;
      created.push(
        await createSessionJob({
          day,
          runAt: sessionAt,
          timeSpent: sessionTimeSpent,
          label: `Day ${day} session`,
          eventToken: nextEventTokenFrom(day),
        })
      );
      continue;
    }

    let coveringSessionAt = null;
    let previousAt = null;
    let sessionIndex = 0;
    let lastSessionTimeSpent = Number(lastTimeSpent) || 0;

    for (const step of dayEvents) {
      const gapMs = randomSessionEventGapMs();
      const nextEventToken = String(step.variable_value || "");
      const exactTime = step.keep_time_spent ? String(step.time_value || "").trim() : "";
      const useExactTime = /^\d{1,6}$/.test(exactTime);
      const baseTime = Number(step.time_value) || lastTimeSpent || 0;

      let eventAt = step.eventAt ? new Date(step.eventAt) : addDelay(startedAt, step);
      if (previousAt && eventAt.getTime() - previousAt.getTime() < MIN_GAP_MS) {
        eventAt = new Date(previousAt.getTime() + gapMs);
      }
      if (eventAt < startedAt) eventAt = new Date(startedAt.getTime() + gapMs);

      const needsNewSession =
        !coveringSessionAt || eventAt.getTime() - coveringSessionAt.getTime() > SESSION_COVER_MS;

      if (needsNewSession) {
        let sessionAt = new Date(eventAt.getTime() - gapMs);
        if (previousAt && sessionAt <= previousAt) {
          sessionAt = new Date(previousAt.getTime() + randomSessionEventGapMs());
        }
        if (sessionAt < startedAt) sessionAt = new Date(startedAt.getTime());
        if (sessionAt.getTime() + MIN_GAP_MS > eventAt.getTime()) {
          eventAt = new Date(sessionAt.getTime() + gapMs);
        }

        let sessionNum = useExactTime
          ? Math.max(0, Number(exactTime) - 45)
          : Number(addTimeSpentNoise(baseTime, noise)) || 0;
        sessionNum = Math.max(sessionNum, (Number(lastTimeSpent) || 0) + 1);
        if (useExactTime) sessionNum = Math.min(sessionNum, Math.max(0, Number(exactTime) - 1));
        const sessionTimeSpent = String(Math.min(999999, sessionNum));
        lastSessionTimeSpent = sessionNum;
        lastTimeSpent = lastSessionTimeSpent;

        sessionIndex += 1;
        const label =
          sessionIndex === 1 && dayEvents.length === 1
            ? `Day ${day} session`
            : `Day ${day} session ${sessionIndex}`;

        created.push(
          await createSessionJob({
            day,
            runAt: sessionAt,
            timeSpent: sessionTimeSpent,
            label,
            eventToken: nextEventToken,
          })
        );
        coveringSessionAt = sessionAt;
        previousAt = sessionAt;
      }

      if (previousAt && eventAt.getTime() - previousAt.getTime() < MIN_GAP_MS) {
        eventAt = new Date(previousAt.getTime() + randomSessionEventGapMs());
      }

      const eventTimeSpent = useExactTime
        ? exactTime
        : bumpTimeSpentAfterSession(lastSessionTimeSpent, 30, 60);
      lastTimeSpent = Number(eventTimeSpent) || lastTimeSpent;

      const eventTemplate = withEndpoint(parsed, "event");
      const eventFilled = applyTemplate(eventTemplate, {
        event_token: nextEventToken,
        value: nextEventToken,
        time_spent: eventTimeSpent,
        time_value: eventTimeSpent,
        variable_name: step.variable_name,
      });

      created.push(
        await insertJob(
          {
            name: `${accountName} · ${step.variable_name}`,
            filled: eventFilled,
            runAt: eventAt,
            proxy_id: proxyId,
            user_id: userId,
            game_id: gameId,
            plan_id: planId,
            plan_step_id: step.id,
            batch_id: batchId,
            request_kind: "event",
            notes,
            createdAt,
          },
          db
        )
      );

      const notifyAfterDays = Math.max(0, Math.floor(Number(step.notify_after_days) || 0));
      const notifyNote = String(step.notify_note || "").trim();
      if (notifyAfterDays > 0) {
        const remindAt = new Date(eventAt.getTime() + notifyAfterDays * 24 * 60 * 60 * 1000);
        created.push(
          await insertJob(
            {
              name: `${accountName} · Reminder · ${step.variable_name}`,
              filled: {
                method: "NOTIFY",
                url: "internal://telegram-reminder",
                headers: {},
                body: JSON.stringify({
                  after_days: notifyAfterDays,
                  level: step.variable_name,
                  note:
                    notifyNote ||
                    `Reminder ${notifyAfterDays} day${notifyAfterDays === 1 ? "" : "s"} after ${step.variable_name}`,
                }),
              },
              runAt: remindAt,
              proxy_id: null,
              user_id: userId,
              game_id: gameId,
              plan_id: planId,
              plan_step_id: step.id,
              batch_id: batchId,
              request_kind: "notify",
              notes,
              createdAt,
            },
            db
          )
        );
      }

      if (nextEventToken) lastEventToken = nextEventToken;
      lastEventDay = day;
      previousAt = eventAt;
    }
  }

  return created;
}

module.exports = { createScheduledJobs };
