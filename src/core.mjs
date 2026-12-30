const limit = 4 * 1024 * 1024;
const utf8 = new TextEncoder();

/** @param {number} status @param {object} body */
function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

const forbidden = () => json(403, { error: "forbidden" });
const missing = () => json(404, { error: "not_found" });
const tooLarge = () => json(413, { error: "payload_too_large" });

/** @param {string} a @param {string} b */
function timingSafeEqualHex(a, b) {
  if (a.length !== 64 || b.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** @param {Request} request */
async function readPut(request) {
  if (Number(request.headers.get("Content-Length")) > limit) return tooLarge();
  const invalid = () => json(400, { error: "invalid_body" });
  if (!request.body) return invalid();

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = "";
  let body;
  try {
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > limit) return tooLarge();
      text += decoder.decode(chunk, { stream: true });
    }
    body = JSON.parse(text + decoder.decode());
  } catch {
    return invalid();
  }

  const { base_rev, envelope } = body ?? {};
  if (!Number.isSafeInteger(base_rev) || base_rev < 0 ||
      envelope?.v !== 1 || !Number.isSafeInteger(envelope.rev) || envelope.rev < 0 ||
      typeof envelope.nonce !== "string" || !envelope.nonce || envelope.nonce.length > 64 ||
      typeof envelope.ct !== "string" || !envelope.ct) return invalid();

  const { rev, nonce, ct } = envelope;
  const envelopeJson = JSON.stringify({ v: 1, rev, nonce, ct });
  const bytes = utf8.encode(envelopeJson).byteLength;
  if (bytes > limit) return tooLarge();
  return { base_rev, envelopeJson, bytes };
}

/** @param {Request} request @param {D1Database} db */
export async function handleRequest(request, db) {
  const { pathname } = new URL(request.url);
  const { method } = request;
  if (pathname === "/v1/health" && method === "GET") {
    return json(200, { ok: true, service: "norizon-sync", version: "0.0.1" });
  }
  if (!pathname.startsWith("/v1/vault/")) return missing();
  const id = /^\/v1\/vault\/([0-9a-f]{64})$/.exec(pathname)?.[1];
  if (!id) return json(400, { error: "invalid_vault_id" });
  if (!["GET", "PUT", "DELETE"].includes(method)) {
    return json(405, { error: "method_not_allowed" });
  }
  const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return json(401, { error: "missing_or_invalid_auth" });
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(token));
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");

  try {
    if (method === "DELETE") {
      const row = await db.prepare("SELECT auth_hash FROM vaults WHERE vault_id = ?1").bind(id).first();
      if (!row) return missing();
      if (!timingSafeEqualHex(String(row.auth_hash), hash)) return forbidden();
      await db.prepare("DELETE FROM vaults WHERE vault_id = ?1 AND auth_hash = ?2").bind(id, hash).run();
      return json(200, { deleted: true });
    }

    const put = method === "PUT" ? await readPut(request) : null;
    if (put instanceof Response) return put;

    /** @returns {Promise<{auth_hash:string, rev:number, envelope:string, updated_at:number} | null>} */
    const read = () => db.prepare("SELECT auth_hash, rev, envelope, updated_at FROM vaults WHERE vault_id = ?1")
      .bind(id).first();
    const row = await read();
    if (row && !timingSafeEqualHex(row.auth_hash, hash)) return forbidden();
    if (!put) {
      if (!row) return missing();
      return json(200, { rev: row.rev, envelope: JSON.parse(row.envelope), updated_at: row.updated_at });
    }

    const { base_rev, envelopeJson, bytes } = put;
    if (!row && base_rev !== 0) return json(409, { error: "conflict", rev: 0, envelope: null });

    const now = Date.now();
    const result = row
      ? await db.prepare("UPDATE vaults SET rev = rev + 1, envelope = ?1, size_bytes = ?2, updated_at = ?3 WHERE vault_id = ?4 AND rev = ?5 AND auth_hash = ?6")
          .bind(envelopeJson, bytes, now, id, base_rev, hash).run()
      : await db.prepare("INSERT OR IGNORE INTO vaults (vault_id, auth_hash, rev, envelope, size_bytes, updated_at) VALUES (?1, ?2, 1, ?3, ?4, ?5)")
          .bind(id, hash, envelopeJson, bytes, now).run();
    if (result.meta.changes === 1) return json(200, { rev: base_rev + 1, updated_at: now });

    // A concurrent delete and recreate can change the owner.
    const latest = await read();
    if (latest && !timingSafeEqualHex(latest.auth_hash, hash)) return forbidden();
    return json(409, {
      error: "conflict",
      rev: latest?.rev ?? 0,
      envelope: latest ? JSON.parse(latest.envelope) : null,
    });
  } catch {
    return json(500, { error: "internal_error" });
  }
}
