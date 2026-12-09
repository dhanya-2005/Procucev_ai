const COOKIE = "__Host-voxnote_workspace";
const COLUMNS = "id, title, text, created_at, updated_at";

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function workspace(request) {
  const cookie = request.headers.get("cookie") || "";
  const value = cookie.split(/;\s*/u).find((part) => part.startsWith(COOKIE + "="))?.split("=")[1];
  if (/^[a-f0-9]{32}$/u.test(value || "")) return { id: value };
  const id = crypto.randomUUID().replaceAll("-", "");
  return {
    id,
    header: COOKIE + "=" + id + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000",
  };
}

function sameOrigin(request, url) {
  const origin = request.headers.get("origin");
  return !origin || origin === url.origin;
}

async function readInput(request) {
  try {
    const payload = await request.json();
    if (typeof payload.title !== "string" || typeof payload.text !== "string") return;
    const title = payload.title.trim();
    const text = payload.text.trim();
    if (title.length && title.length <= 120 && text.length && text.length <= 20_000) {
      return { title, text };
    }
  } catch {
    return;
  }
}

async function transcripts(request, url, database, workspaceId) {
  const { method } = request;
  const prefix = "/api/transcripts";
  const id = url.pathname.slice(prefix.length + 1);
  if (url.pathname !== prefix && !/^[a-f0-9]{32}$/u.test(id)) {
    return json({ detail: "Transcript not found." }, 404);
  }
  if (method !== "GET" && !sameOrigin(request, url)) return json({ detail: "Request denied." }, 403);

  if (!id && method === "GET") {
    const query = (url.searchParams.get("q") || "").trim().slice(0, 120);
    const offset = Number(url.searchParams.get("offset") || "0");
    if (!Number.isSafeInteger(offset) || offset < 0) return json({ detail: "Invalid offset." }, 422);
    const values = [workspaceId];
    let filter = "WHERE workspace_id = ?";
    if (query) {
      const escaped = "%" + query.replace(/[\\%_]/gu, "\\$&") + "%";
      filter += " AND (title LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\')";
      values.push(escaped, escaped);
    }
    const { results } = await database.prepare(
      "SELECT " + COLUMNS + " FROM transcripts " + filter
        + " ORDER BY updated_at DESC, id DESC LIMIT 21 OFFSET ?",
    ).bind(...values, offset).all();
    return json({ items: results.slice(0, 20), has_more: results.length > 20 });
  }

  if (!id && method === "POST") {
    const input = await readInput(request);
    if (!input) return json({ detail: "Check the title and transcript length." }, 422);
    const now = new Date().toISOString();
    const entry = {
      id: crypto.randomUUID().replaceAll("-", ""),
      ...input,
      created_at: now,
      updated_at: now,
    };
    await database.prepare(
      "INSERT INTO transcripts (id, workspace_id, title, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(entry.id, workspaceId, entry.title, entry.text, now, now).run();
    return json(entry, 201);
  }

  if (id && method === "PUT") {
    const input = await readInput(request);
    if (!input) return json({ detail: "Check the title and transcript length." }, 422);
    const entry = await database.prepare(
      "UPDATE transcripts SET title = ?, text = ?, updated_at = ? "
        + "WHERE id = ? AND workspace_id = ? RETURNING " + COLUMNS,
    ).bind(input.title, input.text, new Date().toISOString(), id, workspaceId).first();
    return entry ? json(entry) : json({ detail: "Transcript not found." }, 404);
  }

  if (id && method === "DELETE") {
    const result = await database.prepare(
      "DELETE FROM transcripts WHERE id = ? AND workspace_id = ?",
    ).bind(id, workspaceId).run();
    return result.meta.changes ? new Response(null, { status: 204 }) : json({ detail: "Transcript not found." }, 404);
  }

  if (id && method === "GET") {
    const entry = await database.prepare(
      "SELECT " + COLUMNS + " FROM transcripts WHERE id = ? AND workspace_id = ?",
    ).bind(id, workspaceId).first();
    return entry ? json(entry) : json({ detail: "Transcript not found." }, 404);
  }

  return json({ detail: "Method not allowed." }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      try {
        await env.DB.prepare("SELECT id FROM transcripts LIMIT 1").first();
        return json({ status: "ok", model: "Whisper base in browser" });
      } catch (error) {
        console.error("Database readiness", error);
        return json({ status: "unavailable" }, 503);
      }
    }
    if (url.pathname === "/api/transcripts" || url.pathname.startsWith("/api/transcripts/")) {
      const browser = workspace(request);
      try {
        const response = await transcripts(request, url, env.DB, browser.id);
        if (browser.header) response.headers.set("Set-Cookie", browser.header);
        return response;
      } catch (error) {
        console.error("Transcript operation failed", error);
        return json({ detail: "Could not access the transcript database." }, 500);
      }
    }
    const asset = CLIENT_ASSETS[url.pathname];
    if (asset && (request.method === "GET" || request.method === "HEAD")) {
      const headers = {
        "Content-Type": asset.contentType,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-cache",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "credentialless",
      };
      if (url.pathname === "/") {
        const browser = workspace(request);
        if (browser.header) headers["Set-Cookie"] = browser.header;
        headers["Cache-Control"] = "no-store";
      }
      return new Response(request.method === "HEAD" ? null : asset.source, { headers });
    }
    return new Response("Not found", { status: 404 });
  },
};
