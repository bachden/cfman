import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { CloudflareClient } from "../src/lib/cloudflare.js";

const realFetch = globalThis.fetch;
const json = (result: unknown) =>
  new Response(JSON.stringify({ success: true, errors: [], messages: [], result }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });

afterEach(() => {
  globalThis.fetch = realFetch;
});

// A route whose id cfman never stored - an RDP disable that cleared the
// column after a partial failure, or a route added outside cfman - used to
// survive every cleanup and make Cloudflare refuse the tunnel delete with
// "This tunnel has private network routes".
test("every private network route of a tunnel is removed, not just the recorded one", async () => {
  const requests: { method: string; url: string }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    requests.push({ method: init?.method ?? "GET", url });
    if (url.includes("/teamnet/routes?")) {
      return json([
        { id: "route-remembered", network: "10.0.0.1/32", tunnel_id: "cf-tunnel" },
        { id: "route-orphaned", network: "192.168.1.113/32", tunnel_id: "cf-tunnel" }
      ]);
    }
    return json(null);
  };

  const client = new CloudflareClient("account", "token", "live");
  await client.deleteAllTunnelRoutes("cf-tunnel");

  const listed = requests.find((request) => request.method === "GET");
  assert.ok(listed, "the routes are listed by tunnel id");
  assert.match(listed.url, /tunnel_id=cf-tunnel/);
  assert.match(listed.url, /is_deleted=false/);
  assert.deepEqual(
    requests.filter((request) => request.method === "DELETE").map((request) => request.url.split("/teamnet/routes/")[1]),
    ["route-remembered", "route-orphaned"]
  );
});

test("a tunnel without private network routes needs no delete", async () => {
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(`${init?.method ?? "GET"} ${typeof input === "string" ? input : input.toString()}`);
    return json([]);
  };

  const client = new CloudflareClient("account", "token", "live");
  await client.deleteAllTunnelRoutes("cf-tunnel");

  assert.equal(requests.filter((request) => request.startsWith("DELETE")).length, 0);
});
