import { expect, test } from "bun:test";
import {
  ADMIN_CONFIG_KEYS,
  prepareConfigUpdates,
} from "../src/worker/lib/adminConfig";

function prepare(body: Record<string, unknown>) {
  return prepareConfigUpdates(body, (key) => ADMIN_CONFIG_KEYS.has(key));
}

test("normalizes Discord invites and allows clearing guild settings", async () => {
  for (const invite of [
    "https://discord.gg/Ab-c",
    "https://discord.com/invite/Ab_c/",
    "",
  ]) {
    const name = invite ? "通知服务器" : "";
    const result = await prepare({
      discord_guild_invite_url: ` ${invite} `,
      discord_guild_name: ` ${name} `,
    });
    expect(result).toEqual({
      updates: { discord_guild_invite_url: invite, discord_guild_name: name },
    });
  }
});

test("rejects invalid Discord guild settings before saving", async () => {
  for (const body of [
    { discord_guild_invite_url: "https://discord.gg.example/code" },
    { discord_guild_invite_url: "http://discord.gg/code" },
    { discord_guild_invite_url: "https://discord.com/invite/" },
    { discord_guild_invite_url: 42 },
    { discord_guild_name: "a".repeat(101) },
  ]) {
    expect(await prepare(body)).toEqual({
      refused: {
        error: "field_invalid",
        params: { field: Object.keys(body)[0] },
      },
    });
  }
});
