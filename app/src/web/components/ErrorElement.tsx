// The page a route shows when it throws: a stale chunk after a deploy, or
// anything else. Reloading fixes the first and is the best offer for the rest.

import { tokens } from "@fluentui/react-components";
import { ErrorCircleRegular } from "@fluentui/react-icons";
import { StatusPage } from "@siiway/ui-react";
import { useTranslation } from "react-i18next";
import { useRouteError } from "react-router-dom";

export function ErrorElement() {
  const { t } = useTranslation();
  const error = useRouteError();

  const isChunkError =
    error instanceof Error &&
    (error.message.includes("error loading dynamically imported module") ||
      error.message.includes("Failed to fetch dynamically imported module") ||
      error.message.includes("Importing a module script failed") ||
      error.name === "ChunkLoadError");

  return (
    <StatusPage
      mark={
        <ErrorCircleRegular
          fontSize={64}
          style={{ color: tokens.colorPaletteRedForeground1 }}
        />
      }
      title={
        isChunkError ? t("error.chunkLoadTitle") : t("error.genericErrorTitle")
      }
      description={
        isChunkError ? t("error.chunkLoadDesc") : t("error.genericErrorDesc")
      }
      primary={{
        label: t("error.refreshPage"),
        onClick: () => window.location.reload(),
      }}
    />
  );
}
