import { describe, expect, it } from "vitest";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { getPocketCard, searchPocketByName } from "../src/api/pocket.js";
import { lookupCard } from "../src/lookup.js";
import { handleCardCommand } from "../src/discord/commands.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { SettingsStore } from "../src/settings-store.js";

const api = {
  searchByName: async () => [],
  getCard: async () => { throw new TcgdexError("injected missing", 404); },
} as unknown as TcgdexClient;

const opts = { gamePreference: { allowed: "pocket" as const, default: "pocket" as const } };

function store() {
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  settings.update("guild", { cardGames: "pocket", defaultCardGame: "pocket" });
  return settings;
}

async function slash(query: string, settings: SettingsStore) {
  const replies: Record<string, unknown>[] = [];
  await handleCardCommand(
    { client: api, attribution: "TCGdex", energyEmoji: {}, pages: new PageStore(), settings } as never,
    {
      guildId: "guild", user: { id: "member" },
      options: { getString: (key: string) => key === "name" ? query : key === "set" ? "pocket" : null, getBoolean: () => null },
      deferReply: async () => {}, editReply: async (p) => { replies.push(p as never); },
    } as never,
  );
  return replies[0];
}

async function inline(query: string, settings: SettingsStore) {
  const replies: Record<string, unknown>[] = [];
  await createMessageHandler({
    api,
    config: { mentionEnabled: true, decklistEnabled: false, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
    pages: new PageStore(), settings, selfId: () => "bot",
  })({
    id: "m", guildId: "guild", channelId: "channel",
    author: { id: "member", bot: false, username: "member" }, webhookId: null, system: false,
    content: `[[${query}|pocket]]`, attachments: { size: 0 }, embeds: [], stickers: { size: 0 },
    reply: async (p) => { replies.push(p as never); return { id: "reply" }; },
  } as never);
  return replies[0];
}

describe("Pocket evolution origins", () => {
  it("preserves a real evolves_from in the shared card and delivered profiles", async () => {
    const settings = store();
    try {
      const found = await lookupCard(api, "Ivysaur", "pocket", opts);
      expect(found?.card.evolveFrom).toBe("Bulbasaur");
      expect(getPocketCard("a1-002")?.evolveFrom).toBe("Bulbasaur");
      for (const reply of [await slash("Ivysaur", settings), await inline("Ivysaur", settings)]) {
        const view = (reply?.embeds as { data: { description?: string } }[] | undefined)?.[0]?.data.description;
        expect(view).toContain("from Bulbasaur");
      }
    } finally {
      settings.close();
    }
  });

  it("keeps evolved reprints and does not invent origins for Basic cards", () => {
    const affected = searchPocketByName("Venusaur").filter((card) =>
      getPocketCard(card.id)?.evolveFrom === "Ivysaur");
    expect(affected.length).toBeGreaterThan(0);
    const basic = getPocketCard("a1-001");
    expect(basic?.evolveFrom).toBeUndefined();
  });
});
