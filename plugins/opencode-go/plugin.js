(function () {
  const PROVIDER_ID = "opencode-go";
  const AUTH_PATH = "~/.local/share/opencode/auth.json";
  const DB_PATH = "~/.local/share/opencode/opencode.db";
  // Account-truth usage, as read by upstream OpenUsage and OpenCode's own Go page.
  // Accepts either an OpenCode Go API key or an OpenCode Console sign-in token.
  // A sign-in issued by another Console server uses that server's origin.
  const DEFAULT_API_ORIGIN = "https://opencode.ai";
  const USAGE_PATH = "/zen/go/v1/usage";
  const GO_STATUS_PATH = "/console/api/go/status";
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
  // OpenCode answers an untouched rolling window with resetsAt = now + 5h; treat
  // anything within this tolerance of a full period as "not started".
  const PLACEHOLDER_RESET_TOLERANCE_MS = 2000;
  const PLAN_NAMES = { go: "Go", "go-plus": "Go Plus", "go-teams": "Go Teams" };

  // OpenCode >= 2.x keeps `opencode auth login` credentials in its SQLite
  // database instead of auth.json. Prefer a dedicated Go entry, then the
  // OpenCode Console sign-in, newest first.
  const CREDENTIAL_SQL = `
    SELECT integration_id AS integrationId, value
    FROM credential
    WHERE integration_id IN ('opencode-go', 'opencode')
      AND (active IS NULL OR active = 1)
    ORDER BY CASE integration_id WHEN 'opencode-go' THEN 0 ELSE 1 END,
      time_updated DESC
  `;
  const LIMITS = {
    session: 12,
    weekly: 30,
    monthly: 60,
  };

  const HISTORY_EXISTS_SQL = `
    SELECT 1 AS present
    FROM message
    WHERE json_valid(data)
      AND json_extract(data, '$.providerID') = 'opencode-go'
      AND json_extract(data, '$.role') = 'assistant'
      AND json_type(data, '$.cost') IN ('integer', 'real')
    LIMIT 1
  `;

  const HISTORY_ROWS_SQL = `
    SELECT
      CAST(COALESCE(json_extract(data, '$.time.created'), time_created) AS INTEGER) AS createdMs,
      CAST(json_extract(data, '$.cost') AS REAL) AS cost
    FROM message
    WHERE json_valid(data)
      AND json_extract(data, '$.providerID') = 'opencode-go'
      AND json_extract(data, '$.role') = 'assistant'
      AND json_type(data, '$.cost') IN ('integer', 'real')
  `;

  function readNumber(value) {
    // Number(null) and Number("") are 0; a missing value is not a real zero.
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function serverOrigin(server) {
    if (typeof server !== "string") return null;
    const match = /^(https?:\/\/[^/]+)/i.exec(server.trim());
    return match ? match[1] : null;
  }

  function readNowMs() {
    return Date.now();
  }

  function clampPercent(used, limit) {
    if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0)
      return 0;
    const percent = (used / limit) * 100;
    if (!Number.isFinite(percent)) return 0;
    return Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
  }

  function toIso(ms) {
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }

  function startOfUtcWeek(nowMs) {
    const date = new Date(nowMs);
    const offset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - offset);
    date.setUTCHours(0, 0, 0, 0);
    return date.getTime();
  }

  function startOfUtcMonth(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0);
  }

  function startOfNextUtcMonth(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      1,
      0,
      0,
      0,
      0,
    );
  }

  function shiftMonth(year, month, delta) {
    const total = year * 12 + month + delta;
    return [Math.floor(total / 12), ((total % 12) + 12) % 12];
  }

  function anchorMonth(year, month, anchorDate) {
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(
      year,
      month,
      Math.min(anchorDate.getUTCDate(), maxDay),
      anchorDate.getUTCHours(),
      anchorDate.getUTCMinutes(),
      anchorDate.getUTCSeconds(),
      anchorDate.getUTCMilliseconds(),
    );
  }

  function anchoredMonthBounds(nowMs, anchorMs) {
    if (!Number.isFinite(anchorMs)) {
      const startMs = startOfUtcMonth(nowMs);
      return { startMs, endMs: startOfNextUtcMonth(nowMs) };
    }

    const nowDate = new Date(nowMs);
    const anchorDate = new Date(anchorMs);
    let year = nowDate.getUTCFullYear();
    let month = nowDate.getUTCMonth();
    let startMs = anchorMonth(year, month, anchorDate);

    if (startMs > nowMs) {
      const previous = shiftMonth(year, month, -1);
      year = previous[0];
      month = previous[1];
      startMs = anchorMonth(year, month, anchorDate);
    }

    const next = shiftMonth(year, month, 1);
    return {
      startMs,
      endMs: anchorMonth(next[0], next[1], anchorDate),
    };
  }

  function sumRange(rows, startMs, endMs) {
    let total = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.createdMs < startMs || row.createdMs >= endMs) continue;
      total += row.cost;
    }
    return Math.round(total * 10000) / 10000;
  }

  function nextRollingReset(rows, nowMs) {
    const startMs = nowMs - FIVE_HOURS_MS;
    let oldest = null;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.createdMs < startMs || row.createdMs >= nowMs) continue;
      if (oldest === null || row.createdMs < oldest) oldest = row.createdMs;
    }
    return toIso((oldest === null ? nowMs : oldest) + FIVE_HOURS_MS);
  }

  function queryRows(ctx, sql) {
    try {
      const raw = ctx.host.sqlite.query(DB_PATH, sql);
      const rows = Array.isArray(raw) ? raw : ctx.util.tryParseJson(raw);
      if (!Array.isArray(rows)) {
        ctx.host.log.warn("sqlite query returned non-array result");
        return { ok: false, rows: [] };
      }
      return { ok: true, rows };
    } catch (e) {
      ctx.host.log.warn("sqlite query failed: " + String(e));
      return { ok: false, rows: [] };
    }
  }

  function loadAuthKey(ctx) {
    if (!ctx.host.fs.exists(AUTH_PATH)) return null;

    try {
      const text = ctx.host.fs.readText(AUTH_PATH);
      const parsed = ctx.util.tryParseJson(text);
      if (!parsed || typeof parsed !== "object") {
        ctx.host.log.warn("opencode auth file is not valid json");
        return null;
      }
      const entry = parsed[PROVIDER_ID];
      if (!entry || typeof entry !== "object") return null;
      const key = typeof entry.key === "string" ? entry.key.trim() : "";
      return key || null;
    } catch (e) {
      ctx.host.log.warn("opencode auth read failed: " + String(e));
      return null;
    }
  }

  function credentialFromValue(raw) {
    const value =
      typeof raw === "string" ? safeParse(raw) : raw && typeof raw === "object" ? raw : null;
    if (!value) return null;
    if (value.type === "oauth" && typeof value.access === "string" && value.access.trim()) {
      const metadata = value.metadata && typeof value.metadata === "object" ? value.metadata : {};
      const orgId = typeof metadata.orgID === "string" && metadata.orgID.trim() ? metadata.orgID.trim() : null;
      return { kind: "oauth", token: value.access.trim(), orgId, server: serverOrigin(metadata.server) };
    }
    if (typeof value.key === "string" && value.key.trim()) {
      return { kind: "apiKey", token: value.key.trim(), orgId: null, server: null };
    }
    return null;
  }

  function safeParse(text) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  // Every credential worth trying, legacy key first. A rejected old key must
  // not stop the newer 2.x sign-in from being tried.
  function loadCredentials(ctx) {
    const credentials = [];
    const legacyKey = loadAuthKey(ctx);
    if (legacyKey) {
      credentials.push({ kind: "apiKey", token: legacyKey, orgId: null, server: null });
    }
    const result = queryRows(ctx, CREDENTIAL_SQL);
    if (result.ok) {
      for (let i = 0; i < result.rows.length; i += 1) {
        const row = result.rows[i];
        if (!row || typeof row !== "object") continue;
        const credential = credentialFromValue(row.value);
        if (!credential) continue;
        const duplicate = credentials.some(
          (existing) =>
            existing.kind === credential.kind &&
            existing.token === credential.token &&
            existing.server === credential.server,
        );
        if (!duplicate) credentials.push(credential);
      }
    }
    return credentials;
  }

  function apiUrl(credential, path) {
    return (credential.server || DEFAULT_API_ORIGIN) + path;
  }

  function apiHeaders(credential, orgHeader) {
    const headers = {
      Authorization: "Bearer " + credential.token,
      Accept: "application/json",
    };
    if (credential.orgId) headers[orgHeader] = credential.orgId;
    return headers;
  }

  function apiWindow(ctx, raw, label, periodMs, nowMs, dropsPlaceholderReset) {
    if (!raw || typeof raw !== "object") return null;
    const percent = readNumber(raw.percent);
    const resetMs = typeof raw.resetsAt === "string" ? Date.parse(raw.resetsAt) : NaN;
    if (percent === null || !Number.isFinite(resetMs)) return null;
    const used = Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
    let resetsAt = toIso(resetMs);
    if (
      dropsPlaceholderReset &&
      used === 0 &&
      Math.abs(resetMs - nowMs - periodMs) <= PLACEHOLDER_RESET_TOLERANCE_MS
    ) {
      resetsAt = null;
    }
    return ctx.line.progress({
      label,
      used,
      limit: 100,
      format: { kind: "percent" },
      resetsAt,
      periodDurationMs: periodMs,
    });
  }

  function apiLines(ctx, json, nowMs) {
    const usage = json && typeof json === "object" ? json.usage : null;
    if (!usage || typeof usage !== "object") return null;
    const lines = [
      apiWindow(ctx, usage.rolling, "Session", FIVE_HOURS_MS, nowMs, true),
      apiWindow(ctx, usage.weekly, "Weekly", WEEK_MS, nowMs, false),
      apiWindow(ctx, usage.monthly, "Monthly", MONTH_MS, nowMs, false),
    ];
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]) return null;
    }
    return lines;
  }

  function errorType(json) {
    const error = json && typeof json === "object" ? json.error : null;
    return error && typeof error === "object" && typeof error.type === "string" ? error.type : null;
  }

  // Plan name from the Console Go status; only a Console sign-in can read it.
  function loadPlan(ctx, credential) {
    if (credential.kind !== "oauth") return "Go";
    try {
      const result = ctx.util.requestJson({
        method: "GET",
        url: apiUrl(credential, GO_STATUS_PATH),
        headers: apiHeaders(credential, "x-org-id"),
        timeoutMs: 10000,
      });
      if (result.resp.status >= 200 && result.resp.status < 300 && result.json) {
        return PLAN_NAMES[result.json.product] || "Go";
      }
      ctx.host.log.warn("go status lookup failed: HTTP " + result.resp.status);
    } catch (e) {
      ctx.host.log.warn("go status lookup failed: " + String(e));
    }
    return "Go";
  }

  // Returns { ok: true, result } on account-truth usage, or { ok: false } with
  // auth/entitlement flags for definite user errors and a plain reason when the
  // caller may fall back to local history.
  function probeApi(ctx, credential) {
    let result;
    try {
      result = ctx.util.requestJson({
        method: "GET",
        url: apiUrl(credential, USAGE_PATH),
        headers: apiHeaders(credential, "x-opencode-org-id"),
        timeoutMs: 15000,
      });
    } catch (e) {
      ctx.host.log.warn("usage request failed: " + String(e));
      return { ok: false, reason: "Request failed. Check your connection." };
    }

    const status = result.resp.status;
    if (status === 403 && errorType(result.json) === "EntitlementError") {
      return {
        ok: false,
        entitlement: true,
        reason: "No OpenCode Go subscription on this account.",
      };
    }
    // Only 401 is a rejected credential. A plain 403 can be a firewall or
    // proxy block, so report it as an HTTP failure instead of a bad sign-in.
    if (status === 401) {
      return {
        ok: false,
        auth: true,
        reason:
          credential.kind === "oauth"
            ? "OpenCode sign-in expired. Run `opencode auth login` again."
            : "OpenCode Go API key invalid or expired.",
      };
    }
    if (status < 200 || status >= 300) {
      ctx.host.log.warn("usage request returned HTTP " + status);
      return { ok: false, reason: "OpenCode Go usage request failed (HTTP " + status + ")." };
    }

    const lines = apiLines(ctx, result.json, readNowMs());
    if (!lines) {
      ctx.host.log.warn("usage response had an unexpected shape");
      return { ok: false, reason: "Could not parse OpenCode Go usage data." };
    }
    return { ok: true, result: { plan: loadPlan(ctx, credential), lines } };
  }

  function hasHistory(ctx) {
    const result = queryRows(ctx, HISTORY_EXISTS_SQL);
    if (!result.ok) return { ok: false, present: false };
    return { ok: true, present: result.rows.length > 0 };
  }

  function loadHistory(ctx) {
    const result = queryRows(ctx, HISTORY_ROWS_SQL);
    if (!result.ok) return result;

    const rows = [];
    for (let i = 0; i < result.rows.length; i += 1) {
      const row = result.rows[i];
      if (!row || typeof row !== "object") continue;
      const createdMs = readNumber(row.createdMs);
      const cost = readNumber(row.cost);
      if (createdMs === null || createdMs <= 0) continue;
      if (cost === null || cost < 0) continue;
      rows.push({ createdMs, cost });
    }

    return { ok: true, rows };
  }

  function buildProgressLines(ctx, rows, nowMs) {
    const sessionStartMs = nowMs - FIVE_HOURS_MS;
    const weeklyStartMs = startOfUtcWeek(nowMs);
    const weeklyEndMs = weeklyStartMs + WEEK_MS;
    let earliestMs = null;
    for (let i = 0; i < rows.length; i += 1) {
      const createdMs = rows[i].createdMs;
      if (!Number.isFinite(createdMs)) continue;
      if (earliestMs === null || createdMs < earliestMs) earliestMs = createdMs;
    }
    const monthBounds = anchoredMonthBounds(nowMs, earliestMs);
    const monthlyStartMs = monthBounds.startMs;
    const monthlyEndMs = monthBounds.endMs;

    const sessionCost = sumRange(rows, sessionStartMs, nowMs);
    const weeklyCost = sumRange(rows, weeklyStartMs, weeklyEndMs);
    const monthlyCost = sumRange(rows, monthlyStartMs, monthlyEndMs);

    return [
      ctx.line.progress({
        label: "Session",
        used: clampPercent(sessionCost, LIMITS.session),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: nextRollingReset(rows, nowMs),
        periodDurationMs: FIVE_HOURS_MS,
      }),
      ctx.line.progress({
        label: "Weekly",
        used: clampPercent(weeklyCost, LIMITS.weekly),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: toIso(weeklyEndMs),
        periodDurationMs: WEEK_MS,
      }),
      ctx.line.progress({
        label: "Monthly",
        used: clampPercent(monthlyCost, LIMITS.monthly),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: toIso(monthlyEndMs),
        periodDurationMs: monthlyEndMs - monthlyStartMs,
      }),
    ];
  }

  function buildSoftEmptyLines(ctx) {
    return [
      ctx.line.badge({
        label: "Status",
        text: "No usage data",
        color: "#a3a3a3",
      }),
    ];
  }

  function probe(ctx) {
    const credentials = loadCredentials(ctx);
    let apiFailure = null;
    for (let i = 0; i < credentials.length; i += 1) {
      const api = probeApi(ctx, credentials[i]);
      if (api.ok) return api.result;
      apiFailure = api;
    }

    // Fallback: estimate from local history (OpenCode 1.x `message` table).
    const history = hasHistory(ctx);
    const detected = credentials.length > 0 || (history.ok && history.present);

    if (!detected) {
      throw "OpenCode Go not detected. Log in with `opencode auth login` or use OpenCode Go locally first.";
    }

    if (apiFailure && (apiFailure.auth || apiFailure.entitlement)) {
      throw apiFailure.reason;
    }

    if (apiFailure && !(history.ok && history.present)) {
      throw apiFailure.reason;
    }

    if (!history.ok) {
      return { plan: "Go", lines: buildSoftEmptyLines(ctx) };
    }

    const rowsResult = loadHistory(ctx);
    if (!rowsResult.ok) {
      return { plan: "Go", lines: buildSoftEmptyLines(ctx) };
    }

    return {
      plan: "Go",
      lines: buildProgressLines(ctx, rowsResult.rows, readNowMs()),
    };
  }

  globalThis.__openusage_plugin = { id: PROVIDER_ID, probe };
})();
