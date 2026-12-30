// Used only by the browser tests, through a temporary configuration. It adds a
// way to prepare the isolated database around the real, unchanged application,
// and replaces the network, so that no push message can leave this computer.
import app from "../../../backend/src/index.ts";

let pushes: string[] = [];
globalThis.fetch = async (request) => {
  pushes.push(String(request));
  return new Response(null, { status: 201 });
};

export default {
  async fetch(request: Request, env: Env, context: ExecutionContext) {
    if (new URL(request.url).pathname === "/__pushes") {
      const sent = pushes;
      pushes = [];
      return Response.json(sent);
    }
    if (new URL(request.url).pathname !== "/__test") return app.fetch(request, env, context);
    const statements: [sql: string, ...values: unknown[]][] = await request.json();
    const results = await env.DB.batch(statements.map(([sql, ...values]) => env.DB.prepare(sql).bind(...values)));
    return Response.json(results.map((result) => result.results));
  },
};
