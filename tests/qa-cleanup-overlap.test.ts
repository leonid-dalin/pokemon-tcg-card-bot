import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { ChannelType } from "discord.js";
import type { Card } from "../src/api/types.js";
import { CleanupWorker } from "../src/discord/cleanup-worker.js";
import { handleOpenCardMenu } from "../src/discord/commands.js";
import { missMenu } from "../src/discord/printing-buttons.js";
import { PageStore } from "../src/discord/pages.js";
import { TcgdexClient } from "../src/api/tcgdex.js";
import { SettingsStore } from "../src/settings-store.js";

const card = JSON.parse(
  readFileSync(new URL("./fixtures/selection-card-swsh11-062.json", import.meta.url), "utf8"),
) as Card;

async function overlap(start: boolean) {
  const events: string[] = [];
  let entered!: () => void;
  let release!: () => void;
  const fetched = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const messageId = start ? "startup-converted-reply" : "converted-reply";
  const store = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  store.scheduleCleanup({ messageId, channelId: "channel", invokeMessageId: "", deleteAfter: Date.now() - 1, attempts: 0 });
  let fetches = 0;
  const channel = {
    type: 0 as ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: async (id: string) => {
        fetches += 1;
        events.push("cleanup fetch entered");
        entered();
        await gate;
        return { delete: async () => { events.push(`deleted ${id}`); } };
      },
    },
  };
  const worker = new CleanupWorker(
    { user: { id: "bot" }, channels: { fetch: async () => channel } } as never,
    store,
  );
  const client = new TcgdexClient({ retries: 0 });
  client.getCard = async () => structuredClone(card);
  client.searchByName = async () => [{ id: card.id, name: card.name }];
  const drains = [worker.drain(), worker.drain()];
  if (start) worker.start();
  await fetched;
  const menu = missMenu([{ id: card.id, name: card.name }], 0, "member")[0]!.toJSON().components[0]!;
  let payload: Record<string, unknown> | undefined;
  await handleOpenCardMenu(
    { client, settings: store, cleanup: worker, pages: new PageStore(), attribution: "TCGdex", energyEmoji: {} } as never,
    {
      customId: menu.custom_id, values: [menu.options![0]!.value], user: { id: "member" },
      guildId: "guild", channelId: "channel", message: { id: messageId },
      deferUpdate: async () => { events.push("pick acknowledged"); },
      editReply: async (p) => { payload = p as never; events.push("converted"); },
      followUp: async () => { events.push("private failure reply"); },
    } as never,
  );
  const jobsAfter = store.cleanupSize();
  const cancellationsAfter = worker.cancellationSize();
  release();
  await Promise.all(drains);
  worker.stop();
  store.close();
  return { events, fetches, jobsAfter, cancellationsAfter, payload };
}

describe("cleanup overlap cancellation", () => {
  it("keeps a converted reply under two overlapping drains", async () => {
    const result = await overlap(false);
    expect(result.fetches).toBe(2);
    expect(JSON.stringify(result.payload)).toContain("details:swsh11-062");
    expect(result.events).not.toContain("deleted converted-reply");
    expect(result.jobsAfter).toBe(0);
  });

  it("keeps the converted reply when worker startup overlaps its wake", async () => {
    const result = await overlap(true);
    expect(result.events).not.toContain("deleted startup-converted-reply");
  });

  it("releases cancellation bookkeeping for early picks", () => {
    const store = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
    const worker = new CleanupWorker({ user: { id: "bot" }, channels: {} } as never, store);
    for (let index = 0; index < 1_000; index += 1) {
      worker.cancel(`early-${index}`);
    }
    expect(worker.cancellationSize()).toBe(0);
    worker.stop();
    store.close();
  });
});
