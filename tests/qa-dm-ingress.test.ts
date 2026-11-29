import { describe, expect, it } from "vitest";
import {
  ChannelType,
  Client,
  ClientUser,
  Events,
  GatewayIntentBits,
  Partials,
} from "discord.js";
import { clientOptions } from "../src/discord/client-options.js";

const author = { id: "222222222222222222", username: "qa-member", discriminator: "0000", avatar: null, bot: false };
const packet = {
  id: "333333333333333333",
  channel_id: "444444444444444444",
  channel_type: ChannelType.DM,
  author,
  content: "[[Pikachu]]",
  timestamp: "2026-11-28T00:00:00.000Z",
  edited_timestamp: null,
  tts: false,
  mention_everyone: false,
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  pinned: false,
  type: 0,
};

async function ingress(mentionEnabled: boolean, cached: boolean) {
  const options = clientOptions({ mentionEnabled });
  const client = new Client(options);
  client.user = new ClientUser(client, {
    id: "111111111111111111",
    username: "qa-bot",
    discriminator: "0000",
    avatar: null,
    bot: true,
  });
  let emitted = 0;
  const messages: unknown[] = [];
  client.on(Events.MessageCreate, (message) => {
    emitted += 1;
    messages.push(message);
  });
  if (cached) client.channels._add({ id: packet.channel_id, type: ChannelType.DM, recipients: [author] });
  const result = client.actions.MessageCreate.handle(packet);
  await client.destroy();
  return { emitted, messages, result, options };
}

describe("DM ingress through installed discord.js", () => {
  it("emits an uncached DM message when mention replies are enabled", async () => {
    const { emitted, messages, result, options } = await ingress(true, false);
    expect(options.intents).toContain(GatewayIntentBits.DirectMessages);
    expect(options.partials).toContain(Partials.Channel);
    expect(emitted).toBe(1);
    expect(messages).toHaveLength(1);
    expect(result.message).toBeTruthy();
  });

  it("keeps the cached DM control working", async () => {
    const { emitted } = await ingress(true, true);
    expect(emitted).toBe(1);
  });

  it("does not request DM intents when mention replies are off", async () => {
    const options = clientOptions({ mentionEnabled: false });
    expect(options.intents).not.toContain(GatewayIntentBits.DirectMessages);
    expect(options.partials ?? []).not.toContain(Partials.Channel);
  });
});
