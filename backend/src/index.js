export default {
  async fetch(request, env) {
    const result = await env.DB
      .prepare("SELECT 1 AS connection_test")
      .first();

    return Response.json({
      status: "ok",
      database: result.connection_test === 1
        ? "connected"
        : "error"
    });
  }
};
