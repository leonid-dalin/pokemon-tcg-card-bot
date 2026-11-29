import { describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { TcgdexClient, TcgdexError } from "../src/api/tcgdex.js";
import { OverloadedError } from "../src/api/limiter.js";
import { lookupCard, lookupById } from "../src/lookup.js";
import { printingsOf } from "../src/printings.js";

const ids = ["xy10-105", "xy10-105a", "bw3-92", "bw3-101", "bwp-BW100", "bw5-96"];
const cards = new Map<string, unknown>(
  ids.map((id) => [id, JSON.parse(readFileSync(new URL(`./fixtures/captured/capture-${id}.json`, import.meta.url), "utf8"))]),
);
cards.set("30th-c-021", JSON.parse(readFileSync(new URL("./fixtures/captured/live-N-30th-c-021.json", import.meta.url), "utf8")));

interface Rig { client: TcgdexClient; close: () => Promise<void>; release: () => void }
async function warmRig(): Promise<Rig> {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let server!: Server;
  const listening = new Promise<void>((resolve) => { server = createServer(async (req, res) => {
    const id = (req.url ?? "").split("/").at(-1) ?? "";
    if (id === "30th-c-021") { entered(); await gate; }
    const card = cards.get(id);
    res.writeHead(card ? 200 : 404, { "content-type": "application/json" });
    res.end(card ? JSON.stringify(card) : "");
  }); server.listen(0, "127.0.0.1", resolve); });
  await listening;
  const port = (server.address() as { port: number }).port;
  const client = new TcgdexClient({ baseUrl: `http://127.0.0.1:${port}`, retries: 0, timeoutMs: 10_000, limiter: { concurrency: 1, queueLimit: 0 } });
  for (const id of ids) await client.getCard(id);
  const blocking = client.getCard("30th-c-021");
  await ready;
  return {
    client,
    release: () => release(),
    close: async () => { release(); await blocking; server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}

const opts = { gamePreference: { allowed: "physical" as const, default: "ptcg" as const } };

describe("scoped cached short-name lookup under a full queue", () => {
  it("resolves cached FCO and NVI positives with zero network requests", async () => {
    const rig = await warmRig();
    try {
      for (const [hint, expected] of [["FCO", "xy10-105a"], ["NVI", "bw3-101"]]) {
        const found = await lookupCard(rig.client, "N", hint, opts);
        expect(found?.card.id).toBe(expected);
      }
    } finally {
      await rig.close();
    }
  });

  it("keeps exact-ID lookup working under the same full queue", async () => {
    const rig = await warmRig();
    try {
      expect((await lookupById(rig.client, "xy10-105a", opts))?.card.id).toBe("xy10-105a");
    } finally {
      await rig.close();
    }
  });

  it("still surfaces a cold missing-record refusal as busy", async () => {
    const rig = await warmRig();
    try {
      await expect(lookupCard(rig.client, "N", "FCO", opts)).resolves.toBeDefined();
      await expect(printingsOf(rig.client, "N")).rejects.toBeInstanceOf(OverloadedError);
      await expect(lookupById(rig.client, "not-cached-id", opts)).rejects.toBeInstanceOf(OverloadedError);
      await expect(lookupCard(rig.client, "N", "30th-c", opts)).rejects.toBeInstanceOf(OverloadedError);
    } finally {
      await rig.close();
    }
  });
});
