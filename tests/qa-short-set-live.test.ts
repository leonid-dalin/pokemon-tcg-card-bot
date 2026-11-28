import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { Card, CardSetDetail, CardSummary } from "../src/api/types.js";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { handleCardCommand } from "../src/discord/commands.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { lookupCard } from "../src/lookup.js";
import { printingsOf } from "../src/printings.js";
import { SettingsStore } from "../src/settings-store.js";

const E = "/var/home/user/.hermes/profiles/qa/cache/scratch/postmerge-358ecc9/";
const read = (name: string): unknown => JSON.parse(readFileSync(E + name, "utf8"));
const card = read("live-N-30th-c-021.json") as Card;
const setDetail = read("live-set-30th-c.json") as CardSetDetail;
const base = JSON.parse(
  readFileSync(new URL("./fixtures/selection-card-swsh11-062.json", import.meta.url), "utf8"),
) as Card;

const client = {
  searchByName: async () => [] as CardSummary[],
  getCard: async (id: string) => {
    if (id === card.id) return card;
    throw new TcgdexError("missing card", 404);
  },
  getSet: async (id: string) => {
    if (id === "30th-c") return setDetail;
    throw new TcgdexError("missing set", 404);
  },
} as unknown as TcgdexClient;

function store() {
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  settings.update("guild", { cardGames: "both", defaultCardGame: "ptcg" });
  return settings;
}

const opts = { gamePreference: { allowed: "both" as const, default: "ptcg" as const } };

async function slash(query: string, hint: string, settings: SettingsStore) {
  const replies: Record<string, unknown>[] = [];
  await handleCardCommand(
    { client, attribution: "TCGdex", energyEmoji: {}, pages: new PageStore(), settings } as never,
    {
      guildId: "guild", user: { id: "member" },
      options: { getString: (key: string) => key === "name" ? query : key === "set" ? hint : null, getBoolean: () => null },
      deferReply: async () => {}, editReply: async (p) => { replies.push(p as never); },
    } as never,
  );
  return replies[0];
}

async function inline(query: string, hint: string, settings: SettingsStore) {
  const replies: Record<string, unknown>[] = [];
  await createMessageHandler({
    api: client,
    config: { mentionEnabled: true, decklistEnabled: false, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
    pages: new PageStore(), settings, selfId: () => "bot",
  })({
    id: "m", guildId: "guild", channelId: "channel",
    author: { id: "member", bot: false, username: "member" }, webhookId: null, system: false,
    content: `[[${query}|${hint}]]`, attachments: { size: 0 }, embeds: [], stickers: { size: 0 },
    reply: async (p) => { replies.push(p as never); return { id: "reply" }; },
  } as never);
  return replies[0];
}

describe("short name with a concrete set absent from the wording index", () => {
  it("opens 30th-c-021 through helper, slash and inline", async () => {
    const settings = store();
    try {
      const found = await lookupCard(client, "N", "30th-c", opts);
      expect(found?.card.id).toBe("30th-c-021");
      for (const reply of [await slash("N", "30th-c", settings), await inline("N", "30th-c", settings)]) {
        expect(JSON.stringify(reply)).toContain("details:30th-c-021");
      }
    } finally {
      settings.close();
    }
  });

  it("includes the card in printing discovery", async () => {
    const rows = await printingsOf(client, "N", "ptcg");
    expect(rows.map((row) => row.id)).toContain("30th-c-021");
  });

  it("keeps the FCO and wrong-set controls", async () => {
    const fco = await lookupCard(client, "N", "FCO", opts);
    expect(fco).toBeUndefined();
    expect(await lookupCard(client, "N", "30th-c-999", opts)).toBeUndefined();
  });
});
