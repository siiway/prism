import { Link, MessageBar, MessageBarBody } from "@fluentui/react-components";
import { useTranslation } from "react-i18next";
import { useDestinations } from "./useDestinations";

export function DiscordNotice() {
  const { t } = useTranslation();
  const { prefs } = useDestinations();
  const guild = prefs?.discord_guild;
  if (!guild) return null;
  return (
    <MessageBar intent="info">
      <MessageBarBody>
        {t("notifications.discordDmRequired", {
          name: guild.name || t("notifications.discordGuild"),
        })}{" "}
        {guild.invite_url ? (
          <Link
            href={guild.invite_url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("notifications.discordJoin")}
          </Link>
        ) : (
          t("notifications.discordAskAdmin")
        )}
      </MessageBarBody>
    </MessageBar>
  );
}
