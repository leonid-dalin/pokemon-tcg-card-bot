import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { parseDecklist } from "../src/decklist.js";
import { renderDecklist } from "../src/render.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { SettingsStore } from "../src/settings-store.js";

const boundaries = JSON.parse(
  readFileSync(new URL("./fixtures/deck-boundaries-results.json", import.meta.url), "utf8"),
) as { label: string; input: string; tree: string; retainedCopies: number; lines: { count: number; name: string; setCode: string; number: string }[]; rendered: { description: string; fields: Field[] }; payload: { embeds?: Embed[] } }[];
const counts = JSON.parse(
  readFileSync(new URL("./fixtures/deck-count-results.json", import.meta.url), "utf8"),
) as { label: string; input: string }[];
const input = (label: string, set = boundaries) => set.find((entry) => entry.label === label)!.input;
const head = (label: string) => boundaries.find((entry) => entry.tree === "head" && entry.label === label)!;

const api = {
  searchByName: async () => [],
  getCard: async () => { throw new TcgdexError("injected missing", 404); },
} as unknown as TcgdexClient;

interface Field { name: string; value: string }
interface Embed { title?: string; description?: string; fields?: Field[] }

async function deliver(content: string) {
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: true, cooldownSeconds: 0 });
  settings.update("guild", { decklistReplies: true, messageReplies: true, cooldownSeconds: 0 });
  const payloads: { embeds?: Embed[] }[] = [];
  await createMessageHandler({
    api,
    config: { mentionEnabled: true, decklistEnabled: true, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
    pages: new PageStore(), settings, selfId: () => "bot",
  })({
    id: "m", guildId: "guild", channelId: "channel",
    author: { id: "owner", bot: false, username: "owner" }, webhookId: null, system: false,
    content, attachments: { size: 0 }, embeds: [], stickers: { size: 0 },
    reply: async (p) => { payloads.push(p as never); return { id: "reply" }; },
  } as never);
  settings.close();
  return payloads[0]!;
}

function deliveredEmbed(payload: { embeds?: unknown[] }): Embed {
  const embed = payload.embeds![0] as { toJSON: () => Embed };
  return "toJSON" in embed ? embed.toJSON() : embed as Embed;
}

function field(view: { fields?: (Field | { toJSON: () => Field })[] }, name: string): string {
  const found = view.fields
    ?.map((entry) => ("toJSON" in entry ? entry.toJSON() : entry))
    .find((entry) => entry.name === name);
  expect(found, `field ${name}`).toBeDefined();
  return found!.value;
}

describe("deck boundary rows and rendered fields", () => {
  it("retains every row and 60 copies for the named-21 input", async () => {
    const text = input("named-21");
    const parsed = parseDecklist(text)!;
    expect(parsed.lines).toHaveLength(7);
    expect(parsed.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
    expect(parsed.lines.find((line) => line.name === "Basic Psychic Energy")?.count).toBe(21);
    const view = renderDecklist(parsed);
    expect(view.description).toContain("21 Basic Psychic Energy");
    expect(field(view as never, "Cards")).toBe("60");
    const payload = await deliver(text);
    expect(deliveredEmbed(payload).description).toContain("21 Basic Psychic Energy");
  });

  it("retains every row and 60 copies for the braced-21 input", () => {
    const parsed = parseDecklist(input("braced-21"))!;
    expect(parsed.lines).toHaveLength(7);
    expect(parsed.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
    expect(parsed.lines.find((line) => line.name === "Basic {P} Energy")?.count).toBe(21);
  });

  it("retains every row and 60 copies for the braced-41 input", () => {
    const parsed = parseDecklist(input("braced-41"))!;
    expect(parsed.lines).toHaveLength(6);
    expect(parsed.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
    expect(parsed.lines.find((line) => line.name === "Basic {P} Energy")?.count).toBe(41);
  });

  it("records 60 copies with the Energy row and no conflict in both head results", async () => {
    for (const label of ["named-21", "braced-41"]) {
      const result = head(label);
      expect(result.retainedCopies).toBe(60);
      expect(result.lines.reduce((sum, line) => sum + line.count, 0)).toBe(60);
      expect(result.lines.some((line) => line.name.includes("Energy"))).toBe(true);
      expect(result.rendered.fields.map((f) => f.name)).not.toContain("Count");
      const parsed = parseDecklist(result.input)!;
      expect(result.lines).toEqual(parsed.lines.map((line) => ({ count: line.count, name: line.name, setCode: line.setCode, number: line.number })));
      expect(result.rendered.description).toBe(renderDecklist(parsed).description);
      const payload = await deliver(result.input);
      const embed = deliveredEmbed(payload);
      expect(embed.description).toBe(result.rendered.description);
      expect(field(embed as never, "Cards")).toBe("60");
      expect(embed.fields?.map((f) => f.name)).not.toContain("Count");
    }
  });

  it("asserts exact Cards and Count fields for a stale declared total", async () => {
    const view = renderDecklist(parseDecklist(input("stale-declared-total", counts))!);
    expect(field(view as never, "Cards")).toBe("60");
    expect(field(view as never, "Count")).toBe("Declared 60 cards, but the listed rows total 59");
    const payload = await deliver(input("stale-declared-total", counts));
    expect(deliveredEmbed(payload).description).toBe(view.description);
    expect(field(deliveredEmbed(payload) as never, "Count")).toBe("Declared 60 cards, but the listed rows total 59");
  });

  it("asserts exact Cards and Count fields with no declaration", async () => {
    const view = renderDecklist(parseDecklist(input("same-rows-no-declaration", counts))!);
    expect(field(view as never, "Cards")).toBe("59");
    expect(field(view as never, "Count")).toBe("Decklists are 60 cards, this one lists 59");
    const payload = await deliver(input("same-rows-no-declaration", counts));
    expect(deliveredEmbed(payload).description).toBe(view.description);
    expect(field(deliveredEmbed(payload) as never, "Count")).toBe("Decklists are 60 cards, this one lists 59");
  });
});
