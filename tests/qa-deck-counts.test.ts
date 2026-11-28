import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { parseDecklist } from "../src/decklist.js";
import { renderDecklist } from "../src/render.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { SettingsStore } from "../src/settings-store.js";

const cases = JSON.parse(
  readFileSync(new URL("./fixtures/deck-count-results.json", import.meta.url), "utf8"),
) as { label: string; input: string }[];
const deck = (label: string) => cases.find((entry) => entry.label === label)!.input;

const api = {
  searchByName: async () => [],
  getCard: async () => {
    throw new TcgdexError("injected missing", 404);
  },
} as unknown as TcgdexClient;

async function deliver(content: string) {
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: true, cooldownSeconds: 0 });
  settings.update("guild", { decklistReplies: true, messageReplies: true, cooldownSeconds: 0 });
  const payloads: Record<string, unknown>[] = [];
  await createMessageHandler({
    api,
    config: { mentionEnabled: true, decklistEnabled: true, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
    pages: new PageStore(),
    settings,
    selfId: () => "bot",
  })({
    id: "m", guildId: "guild", channelId: "channel",
    author: { id: "owner", bot: false, username: "owner" }, webhookId: null, system: false,
    content, attachments: { size: 0 }, embeds: [], stickers: { size: 0 },
    reply: async (p) => { payloads.push(p as never); return { id: "reply" }; },
  } as never);
  settings.close();
  return payloads[0];
}

describe("deck count contracts", () => {
  it("keeps a 21-copy Basic Energy row and all 60 copies", async () => {
    const text = deck("high-basic-energy");
    const parsed = parseDecklist(text)!;
    expect(parsed.lines).toHaveLength(7);
    expect(parsed.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
    expect(parsed.lines.find((line) => line.name === "Basic {P} Energy")?.count).toBe(21);
    const payload = await deliver(text);
    expect(JSON.stringify(payload)).toContain("21 Basic {P} Energy");
    expect(JSON.stringify(payload)).toContain("60");
  });

  it("keeps the 20/20 control", () => {
    const parsed = parseDecklist(deck("consistent"))!;
    expect(parsed.lines).toHaveLength(7);
    expect(parsed.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
  });

  it("discloses a stale declared total while keeping the parsed count", async () => {
    const text = deck("stale-declared-total");
    const parsed = parseDecklist(text)!;
    expect(parsed.conflict).toEqual({ declaredTotal: 60, parsedTotal: 59 });
    const payload = await deliver(text);
    const rendered = JSON.stringify(payload);
    expect(rendered).toContain("Declared 60 cards");
    expect(rendered).toContain("59");
  });

  it("keeps the no-declaration control explicit", () => {
    const parsed = parseDecklist(deck("same-rows-no-declaration"))!;
    expect(parsed.conflict).toBeUndefined();
    expect(renderDecklist(parsed)).not.toContain("Declared 60 cards");
  });
});
