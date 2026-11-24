const express = require("express");
const { query } = require("../db");

const router = express.Router();

function clampDelayHM(hoursRaw, minutesRaw) {
  let hours = Math.max(0, Math.floor(Number(hoursRaw) || 0));
  let minutes = Math.max(0, Math.floor(Number(minutesRaw) || 0));
  // "09" → 9 via Number(); allow 0–60 minutes, 0–23 hours, or 24:00 exactly.
  if (minutes > 60) minutes = 60;
  if (hours > 24) hours = 24;
  if (hours === 24 && minutes > 0) {
    hours = 23;
  }
  if (hours < 24 && minutes === 60) {
    hours = Math.min(24, hours + 1);
    minutes = 0;
  }
  return { delay_hours: hours, delay_minutes: minutes };
}

function normalizeDelay(step, index) {
  const rawTime = String(step.time_value ?? "").replace(/\D/g, "").slice(0, 6);
  const notifyAfter = Math.max(0, Math.min(3650, Math.floor(Number(step.notify_after_days) || 0)));
  const { delay_hours, delay_minutes } = clampDelayHM(step.delay_hours, step.delay_minutes);
  return {
    variable_id: Number(step.variable_id),
    delay_days: Math.max(0, Number(step.delay_days) || 0),
    delay_hours,
    delay_minutes,
    time_value: rawTime,
    notify_after_days: notifyAfter,
    notify_note: notifyAfter > 0 ? String(step.notify_note || "").trim().slice(0, 1000) : "",
    sort_order: Number.isFinite(step.sort_order) ? step.sort_order : index,
  };
}

async function getPlan(id, userId) {
  const plan = await query(
    `SELECT p.*, g.name AS game_name
     FROM plans p
     JOIN games g ON g.id = p.game_id
     WHERE p.id = $1 AND p.user_id = $2`,
    [id, userId]
  );
  if (!plan.rows[0]) return null;

  const steps = await query(
    `SELECT s.*, v.name AS variable_name, v.value AS variable_value
     FROM plan_steps s
     JOIN game_variables v ON v.id = s.variable_id
     WHERE s.plan_id = $1
     ORDER BY s.sort_order,
       (s.delay_days * 1440 + s.delay_hours * 60 + s.delay_minutes),
       s.id`,
    [id]
  );
  return { ...plan.rows[0], steps: steps.rows };
}

router.get("/", async (req, res) => {
  const params = [req.appUser.id];
  let sql = `
    SELECT p.*, g.name AS game_name,
      (SELECT COUNT(*)::int FROM plan_steps s WHERE s.plan_id = p.id) AS step_count
    FROM plans p
    JOIN games g ON g.id = p.game_id
    WHERE p.user_id = $1
  `;
  if (req.query.game_id) {
    params.push(req.query.game_id);
    sql += ` AND p.game_id = $2`;
  }
  sql += ` ORDER BY p.created_at DESC`;
  const result = await query(sql, params);
  res.json(result.rows);
});

router.get("/:id", async (req, res) => {
  const plan = await getPlan(req.params.id, req.appUser.id);
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  res.json(plan);
});

router.post("/", async (req, res) => {
  const { game_id, name, steps } = req.body;
  if (!game_id || !name || !String(name).trim()) {
    return res.status(400).json({ error: "game_id and plan name are required" });
  }

  const cleaned = (Array.isArray(steps) ? steps : []).map(normalizeDelay).filter((step) => step.variable_id);
  if (cleaned.length === 0) {
    return res.status(400).json({ error: "Select at least one level/variable" });
  }

  const game = await query(`SELECT id FROM games WHERE id = $1`, [game_id]);
  if (!game.rows[0]) return res.status(404).json({ error: "Game not found" });

  const planName = String(name).trim();
  const userId = req.appUser.id;
  const duplicate = await query(
    `SELECT id FROM plans
     WHERE user_id = $1 AND game_id = $2 AND LOWER(name) = LOWER($3)
     LIMIT 1`,
    [userId, game_id, planName]
  );
  if (duplicate.rows[0]) {
    return res.status(400).json({ error: `A plan named "${planName}" already exists for this game` });
  }

  const created = await query(
    `INSERT INTO plans (game_id, name, user_id) VALUES ($1, $2, $3) RETURNING *`,
    [game_id, planName, userId]
  );
  const planId = created.rows[0].id;

  for (const step of cleaned) {
    await query(
      `INSERT INTO plan_steps
        (plan_id, variable_id, delay_days, delay_hours, delay_minutes, time_value,
         notify_after_days, notify_note, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        planId,
        step.variable_id,
        step.delay_days,
        step.delay_hours,
        step.delay_minutes,
        step.time_value,
        step.notify_after_days,
        step.notify_note,
        step.sort_order,
      ]
    );
  }

  res.status(201).json(await getPlan(planId, userId));
});

router.put("/:id", async (req, res) => {
  const planId = Number(req.params.id);
  const userId = req.appUser.id;
  const { name, steps } = req.body;
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: "plan name is required" });
  }

  const existing = await query(
    `SELECT * FROM plans WHERE id = $1 AND user_id = $2`,
    [planId, userId]
  );
  if (!existing.rows[0]) return res.status(404).json({ error: "Plan not found" });

  const cleaned = (Array.isArray(steps) ? steps : []).map(normalizeDelay).filter((step) => step.variable_id);
  if (cleaned.length === 0) {
    return res.status(400).json({ error: "Select at least one level/variable" });
  }

  const planName = String(name).trim();
  const duplicate = await query(
    `SELECT id FROM plans
     WHERE user_id = $1 AND game_id = $2 AND LOWER(name) = LOWER($3) AND id <> $4
     LIMIT 1`,
    [userId, existing.rows[0].game_id, planName, planId]
  );
  if (duplicate.rows[0]) {
    return res.status(400).json({ error: `A plan named "${planName}" already exists for this game` });
  }

  await query(`UPDATE plans SET name = $3 WHERE id = $1 AND user_id = $2`, [
    planId,
    userId,
    planName,
  ]);
  await query(`DELETE FROM plan_steps WHERE plan_id = $1`, [planId]);

  for (const step of cleaned) {
    await query(
      `INSERT INTO plan_steps
        (plan_id, variable_id, delay_days, delay_hours, delay_minutes, time_value,
         notify_after_days, notify_note, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        planId,
        step.variable_id,
        step.delay_days,
        step.delay_hours,
        step.delay_minutes,
        step.time_value,
        step.notify_after_days,
        step.notify_note,
        step.sort_order,
      ]
    );
  }

  res.json(await getPlan(planId, userId));
});

router.delete("/:id", async (req, res) => {
  const result = await query(
    `DELETE FROM plans WHERE id = $1 AND user_id = $2`,
    [req.params.id, req.appUser.id]
  );
  if (result.rowCount === 0) {
    return res.status(404).json({ error: "Plan not found" });
  }
  res.status(204).end();
});

router.post("/:id/default", async (req, res) => {
  const planId = Number(req.params.id);
  const userId = req.appUser.id;
  const existing = await query(
    `SELECT * FROM plans WHERE id = $1 AND user_id = $2`,
    [planId, userId]
  );
  if (!existing.rows[0]) return res.status(404).json({ error: "Plan not found" });

  const gameId = existing.rows[0].game_id;
  await query(
    `UPDATE plans SET is_default = FALSE
     WHERE user_id = $1 AND game_id = $2 AND is_default = TRUE`,
    [userId, gameId]
  );
  await query(
    `UPDATE plans SET is_default = TRUE WHERE id = $1 AND user_id = $2`,
    [planId, userId]
  );

  res.json(await getPlan(planId, userId));
});

module.exports = router;
