import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { handleRequest } from "../src/core.mjs";
import { localServer, memoryDB } from "../src/local-server.mjs";

const path = "/v1/vault/" + "a".repeat(64);
const auth = "Bearer " + "b".repeat(64);
const other = "Bearer " + "c".repeat(64);
const envelope = { v: 1, rev: 7, nonce: "nonce", ct: "opaque" };
const put = (base_rev, data = envelope) => ({ base_rev, envelope: data });

function client(t, origin) {
  const db = origin ? null : memoryDB();
  if (db) t.after(db.close);
  return async (method, status, data, authorization = auth, route = path, headers = {}) => {
    if (authorization) headers.Authorization = authorization;
    const request = new Request((origin ?? "https://relay.test") + route, {
      method, headers, body: typeof data === "string" ? data : JSON.stringify(data),
    });
    const response = db ? await handleRequest(request, db) : await fetch(request);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    return response.json();
  };
}

test("health and routing", async t => {
  const send = client(t);
  assert.deepEqual(await send("GET", 200, undefined, null, "/v1/health"),
    { ok: true, service: "norizon-sync", version: "0.0.1" });
  for (const route of [path + "/", "/v1/vault/" + "A".repeat(64), "/v1/vault/x"]) {
    assert.deepEqual(await send("GET", 400, undefined, null, route), { error: "invalid_vault_id" });
  }
  assert.deepEqual(await send("POST", 405), { error: "method_not_allowed" });
  assert.deepEqual(await send("GET", 404, undefined, null, "/"), { error: "not_found" });
});

test("missing and malformed credentials", async t => {
  const send = client(t);
  for (const header of [null, "Basic abc", "Bearer abc", "Bearer " + "A".repeat(64)]) {
    assert.deepEqual(await send("GET", 401, undefined, header), { error: "missing_or_invalid_auth" });
  }
});

test("absent vault requires base_rev zero", async t => {
  const send = client(t);
  for (const method of ["GET", "DELETE"]) {
    assert.deepEqual(await send(method, 404), { error: "not_found" });
  }
  assert.deepEqual(await send("PUT", 409, put(1)), { error: "conflict", rev: 0, envelope: null });
});

async function cycle(send) {
  const created = await send("PUT", 200, put(0, { ...envelope, extra: true }));
  assert.equal(created.rev, 1);
  assert.ok(Number.isSafeInteger(created.updated_at));
  assert.deepEqual(await send("GET", 200), { ...created, envelope });
  assert.deepEqual(await send("PUT", 409, put(0)), { error: "conflict", rev: 1, envelope });
  const next = { ...envelope, rev: 8, ct: "updated" };
  const updated = await send("PUT", 200, put(1, next));
  assert.equal(updated.rev, 2);
  assert.deepEqual(await send("GET", 200), { ...updated, envelope: next });
  assert.deepEqual(await send("DELETE", 200), { deleted: true });
  assert.deepEqual(await send("GET", 404), { error: "not_found" });
}

test("create, read, stale write, retry and delete", t => cycle(client(t)));

test("wrong token cannot read, update or delete", async t => {
  const send = client(t);
  await send("PUT", 200, put(0));
  for (const method of ["GET", "PUT", "DELETE"]) {
    assert.deepEqual(await send(method, 403, method === "PUT" ? put(1) : undefined, other),
      { error: "forbidden" });
  }
  assert.equal((await send("GET", 200)).rev, 1);
});

test("reject oversized declared and actual UTF-8 byte counts", async t => {
  const send = client(t);
  const error = { error: "payload_too_large" };
  assert.deepEqual(await send("PUT", 413, put(0), auth, path, { "Content-Length": "4194305" }), error);
  assert.deepEqual(await send("PUT", 413, put(0, { ...envelope, ct: "\u00e9".repeat(2097152) })), error);
});

test("reject malformed JSON, unsafe revisions and invalid envelopes", async t => {
  const send = client(t);
  for (const body of ["{", null, [], put(-1), put(0.5), put(2 ** 53), put(0, null), put(0, []),
    ...[{ v: 2 }, { rev: -1 }, { rev: 2 ** 53 }, { nonce: "" }, { nonce: "x".repeat(65) },
      { ct: "" }, { ct: 1 }].map(fields => put(0, { ...envelope, ...fields }))]) {
    assert.deepEqual(await send("PUT", 400, body), { error: "invalid_body" });
  }
});

test("real HTTP vault lifecycle", async t => {
  const server = localServer().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  await cycle(client(t, "http://127.0.0.1:" + server.address().port));
});

test("lost insert race rechecks ownership before returning a conflict", async t => {
  for (const winner of [auth, other]) {
    const db = memoryDB();
    t.after(db.close);
    const request = authorization => new Request("https://relay.test" + path, {
      method: "PUT", headers: { authorization }, body: JSON.stringify(put(0)),
    });
    const racingDB = {
      prepare(sql) {
        if (!sql.startsWith("INSERT")) return db.prepare(sql);
        return {
          bind: (...args) => ({
            async run() {
              const created = await handleRequest(request(winner), db);
              assert.equal(created.status, 200);
              return db.prepare(sql).bind(...args).run();
            },
          }),
        };
      },
    };
    const response = await handleRequest(request(auth), racingDB);
    assert.equal(response.status, winner === auth ? 409 : 403);
    assert.deepEqual(await response.json(), winner === auth
      ? { error: "conflict", rev: 1, envelope } : { error: "forbidden" });
  }
});
