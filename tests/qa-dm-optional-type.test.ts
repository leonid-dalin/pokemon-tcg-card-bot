import { describe, expect, it } from "vitest";
import { ChannelType, Client, ClientUser, Events } from "discord.js";
import type { TcgdexClient } from "../src/api/tcgdex.js";
import { TcgdexError } from "../src/api/tcgdex.js";
import { clientOptions } from "../src/discord/client-options.js";
import { installMessageIngress } from "../src/discord/message-ingress.js";
import { createMessageHandler } from "../src/discord/messages.js";
import { PageStore } from "../src/discord/pages.js";
import { SettingsStore } from "../src/settings-store.js";

const author = { id: "222222222222222222", username: "qa-member", discriminator: "0000", avatar: null, bot: false };
const packet = {
  id: "333333333333333333", channel_id: "444444444444444444", channel_type: ChannelType.DM,
  author, content: "[[a1-002]]", timestamp: "2026-11-28T00:00:00.000Z", edited_timestamp: null,
  tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [],
  pinned: false, type: 0,
};

async function ingress(withType: boolean, cached: boolean, mentionEnabled: boolean) {
  const options = clientOptions({ mentionEnabled });
  const client = new Client(options);
  installMessageIngress(client);
  client.user = new ClientUser(client, {
    id: "111111111111111111", username: "qa-bot", discriminator: "0000", avatar: null, bot: true,
  });
  const settings = new SettingsStore(undefined, { messageReplies: true, decklistReplies: false, cooldownSeconds: 0 });
  const api = {
    searchByName: async () => [],
    getCard: async () => { throw new TcgdexError("injected missing", 404); },
  } as unknown as TcgdexClient;
  const handler = createMessageHandler({
    api, settings, pages: new PageStore(), selfId: () => client.user!.id,
    config: { mentionEnabled, decklistEnabled: false, mentionCooldownSeconds: 0, attribution: "TCGdex", energyEmoji: {} },
  });
  const replies: Record<string, unknown>[] = [];
  const tasks: Promise<void>[] = [];
  let emitted = 0;
  client.on(Events.MessageCreate, (message) => {
    emitted += 1;
    message.reply = async (payload: never) => { replies.push(JSON.parse(JSON.stringify(payload))); return { id: "reply" }; };
    tasks.push(handler(message));
  });
  if (cached) client.channels._add({ id: packet.channel_id, type: ChannelType.DM, recipients: [author] });
  const event = structuredClone(packet);
  if (!withType) delete (event as { channel_type?: number }).channel_type;
  client.actions.MessageCreate.handle(event);
  await Promise.all(tasks);
  settings.close();
  await client.destroy();
  return { emitted, replies };
}

describe("uncached DM ingress with optional channel_type", () => {
  it("reaches the handler and replies for the documented untyped packet", async () => {
    const result = await ingress(false, false, true);
    expect(result.emitted).toBe(1);
    expect(result.replies).toHaveLength(1);
    expect(result.replies[0]?.embeds).toBeTruthy();
  });

  it("keeps the typed uncached control", async () => {
    const result = await ingress(true, false, true);
    expect(result.emitted).toBe(1);
    expect(result.replies).toHaveLength(1);
  });

  it("keeps cached and disabled controls", async () => {
    expect((await ingress(false, true, true)).replies).toHaveLength(1);
    expect((await ingress(false, false, false)).emitted).toBe(0);
    expect((await ingress(false, false, false)).replies).toHaveLength(0);
  });
});
