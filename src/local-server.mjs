import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { handleRequest } from "./core.mjs";

export function memoryDB() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"));
  return {
    close: () => db.close(),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...values) {
          const params = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
          return {
            first: async () => stmt.get(params) ?? null,
            run: async () => ({ meta: stmt.run(params) }),
          };
        },
      };
    },
  };
}

export function localServer() {
  const db = memoryDB();
  return createServer(async (req, res) => {
    try {
      const request = new Request("http://localhost" + req.url, {
        method: req.method,
        headers: req.headers,
        body: req.method === "PUT" ? req : undefined,
        duplex: "half",
      });
      const response = await handleRequest(request, db);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch {
      res.writeHead(400, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end('{"error":"invalid_request"}');
    }
  }).on("close", db.close);
}

if (import.meta.main) {
  const host = process.env.HOST ?? "127.0.0.1";
  const server = localServer();
  server.listen(Number(process.env.PORT ?? 8787), host, () => {
    const address = host.includes(":") ? "[" + host + "]" : host;
    console.log("NORIZON_SYNC_READY http://" + address + ":" + server.address().port);
  });
}
