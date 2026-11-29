import { describe, expect, it } from "vitest";
import type { GuildSettings } from "../src/settings-store.js";
import { SettingsPanelController } from "../src/discord/settings-controller.js";
import { SettingsSessions } from "../src/discord/settings-session.js";

function makeStore() {
  const state: GuildSettings = {
    guildId: "guild-a",
    messageReplies: true,
    decklistReplies: true,
    autoReplyChannelMode: "all",
    selectedChannelIds: [],
    cooldownSeconds: 0,
    cardGames: "both",
    defaultCardGame: "ptcg",
    currency: undefined,
    updatedAt: "",
    updates: [],
  };
  return {
    get: () => ({ ...state, selectedChannelIds: [] }),
    update: () => undefined,
    delete: () => undefined,
    messageRepliesFor: () => undefined,
    currencyFor: () => undefined,
    setCurrency: () => undefined,
    clearCurrency: () => undefined,
    setMessageReplies: () => undefined,
    clearMessageReplies: () => undefined,
    state,
  };
}

async function panelText(mentionEnabled: boolean) {
  const store = makeStore();
  const sessions = new SettingsSessions();
  const controller = new SettingsPanelController(store as never, mentionEnabled, sessions, async () => undefined);
  const sent: string[] = [];
  await controller.openFromLauncher({
    guildId: "guild-a", channelId: "channel-1", user: { id: "member-1" },
    memberPermissions: { has: () => true }, inGuild: () => true,
    deferReply: async () => undefined,
    editReply: async (payload: unknown) => { sent.push(JSON.stringify(payload)); },
    reply: async () => undefined,
  } as never);
  const blocks = JSON.parse(sent[0] ?? "{}") as { components?: { components?: { content?: string }[] }[] };
  const texts = (blocks.components ?? []).flatMap((row) => row.components ?? []).map((part) => part.content ?? "");
  const decklist = texts.find((text) => text.includes("Decklist replies")) ?? "";
  return { text: sent.join("\n"), decklist, store };
}

describe("host-disabled settings state", () => {
  it("shows decklist replies disabled by the host without discarding the saved value", async () => {
    const off = await panelText(false);
    expect(off.decklist).toContain("Off · disabled by the host");
    expect(off.store.state.decklistReplies).toBe(true);
    const on = await panelText(true);
    expect(on.decklist).toContain("On");
    expect(on.decklist).not.toContain("disabled by the host");
  });
});
