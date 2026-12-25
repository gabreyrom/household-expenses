// Used only by the browser tests, through a temporary configuration. It adds a
// way to prepare the isolated database around the real, unchanged application.
import app from "../../../backend/src/index.ts";

export default {
  async fetch(request: Request, env: Env, context: ExecutionContext) {
    if (new URL(request.url).pathname !== "/__test") return app.fetch(request, env, context);
    const statements: [sql: string, ...values: unknown[]][] = await request.json();
    const results = await env.DB.batch(statements.map(([sql, ...values]) => env.DB.prepare(sql).bind(...values)));
    return Response.json(results.map((result) => result.results));
  },
};
