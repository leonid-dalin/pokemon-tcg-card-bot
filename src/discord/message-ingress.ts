import { ChannelType, type Client } from "discord.js";

type RawMessage = { channel_id?: string; channel_type?: number | null; guild_id?: string } & Record<string, unknown>;

/**
 * discord.js cannot build an uncached DM channel from aMessageCreate packet that
 * omits the optional `channel_type`. Discord documents that field as optional,
 * so normalise DM packets before the installed action resolves the channel.
 * Guild packets and packets that already carry a type are left unchanged.
 */
export function installMessageIngress(client: Client): void {
  const actions = (client as unknown as { actions: Record<string, { handle: (data: RawMessage) => unknown }> }).actions;
  const action = actions.MessageCreate!;
  const original = action.handle.bind(action);
  action.handle = (data: RawMessage) => {
    if (data.channel_type === undefined && data.guild_id === undefined && typeof data.channel_id === "string") {
      return original({ ...data, channel_type: ChannelType.DM });
    }
    return original(data);
  };
}
