import { handleRequest } from "./core.mjs";

export { handleRequest };

export default {
  async fetch(request, env) {
    return handleRequest(request, env.DB);
  },
} satisfies ExportedHandler<{ DB: D1Database }>;
