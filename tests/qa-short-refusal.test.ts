import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { Card, CardSetDetail, CardSummary } from "../src/api/types.js";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { OverloadedError } from "../src/api/limiter.js";
import { handleCardCommand } from "../src/discord/commands.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { lookupCard } from "../src/lookup.js";
import { printingsOf } from "../src/printings.js";
import { SettingsStore } from "../src/settings-store.js";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/captured/${name}`, import.meta.url), "utf8"));
const card = read("live-N-30th-c-021.json") as Card;
const setDetail = read("live-set-30th-c.json") as CardSetDetail;

function client(refuse: boolean) {
  return {
    searchByName: async () => [] as CardSummary[],
    getCard: async (id: string) => {
      if (id === card.id) return card;
      throw new TcgdexError("missing", 404);
    },
    getSet: async (id: string) => {
      if (refuse) throw new OverloadedError("queue-full");
      if (id === "30th-c") return setDetail;
      throw new TcgdexError("missing set", 404);
    },
  } as unknown as TcgdexClient;
}

const opts = { gamePreference: { allowed: "both" as const, default: "ptcg" as const } };

function store() {
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  settings.update("guild", { cardGames: "both", defaultCardGame: "ptcg" });
  return settings;
}

async function slash(settings: SettingsStore) {
  const replies: { content?: string }[] = [];
  await handleCardCommand(
    { client: client(true), attribution: "TCGdex", energyEmoji: {}, pages: new PageStore(), settings } as never,
    {
      guildId: "guild", user: { id: "member" },
      options: { getString: (key: string) => key === "name" ? "N" : key === "set" ? "30th-c" : null, getBoolean: () => null },
      deferReply: async () => {}, editReply: async (p) => { replies.push(p as never); },
    } as never,
  );
  return replies[0];
}

async function inline(settings: SettingsStore) {
  const replies: { content?: string }[] = [];
  await createMessageHandler({
    api: client(true),
    config: { mentionEnabled: true, decklistEnabled: false, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
    pages: new PageStore(), settings, selfId: () => "bot",
  })({
    id: "m", guildId: "guild", channelId: "channel",
    author: { id: "member", bot: false, username: "member" }, webhookId: null, system: false,
    content: "[[N|30th-c]]", attachments: { size: 0 }, embeds: [], stickers: { size: 0 },
    reply: async (p) => { replies.push(p as never); return { id: "reply" }; },
  } as never);
  return replies[0];
}

describe("short-set fallback refusal handling", () => {
  it("reports queue refusal instead of no match through helper and handlers", async () => {
    await expect(lookupCard(client(true), "N", "30th-c", opts)).rejects.toBeInstanceOf(OverloadedError);
    const settings = store();
    try {
      for (const reply of [await slash(settings), await inline(settings)]) {
        expect(reply?.content).toContain("card service is busy");
        expect(reply?.content).not.toContain("No card matched");
      }
    } finally {
      settings.close();
    }
  });

  it("reports queue refusal in printing discovery", async () => {
    await expect(printingsOf(client(true), "N", "ptcg")).rejects.toBeInstanceOf(OverloadedError);
  });

  it("keeps cached healthy positives and real 404 controls", async () => {
    expect((await lookupCard(client(false), "N", "30th-c", opts))?.card.id).toBe("30th-c-021");
    const rows = await printingsOf(client(false), "N", "ptcg");
    expect(rows.map((row) => row.id)).toContain("30th-c-021");
  });
});
