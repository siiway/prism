import { expect, test } from "bun:test";
import { getConfig } from "../src/worker/lib/config";
import { discordNotificationsEnabled } from "../src/worker/lib/notifications";
import { d1, migratedDatabase } from "./setup/d1";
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

test("strips query parameters and fragments from Discord invites", async () => {
  for (const invite of [
    "https://discord.gg/Ab-c",
    "https://discord.com/invite/Ab_c/",
  ]) {
    expect(
      await prepare({
        discord_guild_invite_url: `${invite}?utm_source=test#join`,
      }),
    ).toEqual({ updates: { discord_guild_invite_url: invite } });
  }
});

test("Discord guidance and delivery require the selected enabled Discord source", async () => {
  const sqlite = migratedDatabase();
  try {
    const db = d1(sqlite);
    const config = await getConfig(db);
    config.discord_notify_source_slug = "alerts";
    config.discord_bot_token = "test";
    const enabled = () => discordNotificationsEnabled(db, config);
    expect(await enabled()).toBe(false);
    sqlite.run(`INSERT INTO oauth_sources (id, slug, provider, name, client_id, client_secret, enabled, created_at)
      VALUES ('1', 'alerts', 'discord', 'Alerts', 'test', 'test', 1, 0)`);
    expect(await enabled()).toBe(true);
    config.discord_bot_token = "";
    expect(await enabled()).toBe(false);
    config.discord_bot_token = "test";
    sqlite.run("UPDATE oauth_sources SET enabled = 0 WHERE slug = 'alerts'");
    expect(await enabled()).toBe(false);
    sqlite.run(
      "UPDATE oauth_sources SET enabled = 1, provider = 'github' WHERE slug = 'alerts'",
    );
    expect(await enabled()).toBe(false);
  } finally {
    sqlite.close();
  }
});

test("rejects invalid Discord guild settings before saving", async () => {
  for (const body of [
    { discord_guild_invite_url: "https://discord.gg.example/code" },
    { discord_guild_invite_url: "https://user@discord.gg/code" },
    { discord_guild_invite_url: "https://discord.gg:8080/code" },
    {
      discord_guild_invite_url: "https://discord.com/channels/code?invite=yes",
    },
    { discord_guild_invite_url: "https://" },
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
