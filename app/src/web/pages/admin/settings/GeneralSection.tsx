// Settings → General: the site name, description and icon, the security.txt
// contact, and how pages render.

import { Field, Input } from "@fluentui/react-components";
import { useTranslation } from "react-i18next";
import { ImageUrlInput } from "../../../components/ImageUrlInput";
import {
  Segmented,
  SettingsBody,
  SettingsCard,
  SettingsRow,
} from "@siiway/ui-react";
import { type SectionProps } from "./shared";

interface GeneralSectionProps extends SectionProps {
  /** True when the deploy-time NOINDEX env var forces indexing off. */
  noindexEnforcedByEnv?: boolean;
}

export function GeneralSection({
  draft,
  noindexEnforcedByEnv = false,
}: GeneralSectionProps) {
  const { t } = useTranslation();
  const { get, set, flag } = draft;

  return (
    <>
      <SettingsCard id="admin.cardSite" title={t("admin.cardSite")}>
        <SettingsBody>
          <Field label={t("admin.siteName")}>
            <Input
              value={get("site_name") ?? ""}
              onChange={(e) => set("site_name", e.target.value)}
            />
          </Field>
          <Field label={t("admin.siteDescription")}>
            <Input
              value={get("site_description") ?? ""}
              onChange={(e) => set("site_description", e.target.value)}
            />
          </Field>
          <ImageUrlInput
            label={t("admin.siteIconUrl")}
            value={get("site_icon_url") ?? ""}
            onChange={(v) => set("site_icon_url", v || null)}
          />
        </SettingsBody>
        <SettingsRow
          label={t("admin.searchIndexing")}
          description={
            noindexEnforcedByEnv
              ? t("admin.searchIndexingEnforcedByEnv")
              : t("admin.searchIndexingHint")
          }
        >
          <Segmented
            label={t("admin.searchIndexing")}
            value={
              noindexEnforcedByEnv ? true : flag("disable_search_indexing")
            }
            disabled={noindexEnforcedByEnv}
            options={[
              { value: true, label: t("admin.choiceNotAllowed") },
              { value: false, label: t("admin.choiceAllowed") },
            ]}
            onChange={(v) => set("disable_search_indexing", v)}
          />
        </SettingsRow>
      </SettingsCard>
      <SettingsCard
        id="admin.securityTxtTitle"
        title={t("admin.securityTxtTitle")}
        description={t("admin.securityTxtDesc")}
      >
        <SettingsBody>
          <Field
            label={t("admin.securityContact")}
            hint={t("admin.securityContactHint")}
          >
            <Input
              value={get("security_contact") ?? ""}
              onChange={(e) => set("security_contact", e.target.value)}
              placeholder={t("admin.securityContactPlaceholder")}
            />
          </Field>
          <Field
            label={t("admin.securityPolicyUrl")}
            hint={t("admin.securityPolicyUrlHint")}
          >
            <Input
              value={get("security_policy_url") ?? ""}
              onChange={(e) => set("security_policy_url", e.target.value)}
              placeholder={t("admin.securityPolicyUrlPlaceholder")}
            />
          </Field>
        </SettingsBody>
      </SettingsCard>
      <SettingsCard id="admin.cardAdvanced" title={t("admin.cardAdvanced")}>
        <SettingsRow
          label={t("admin.disableSsr")}
          description={t("admin.disableSsrHint")}
        >
          <Segmented
            label={t("admin.disableSsr")}
            value={flag("disable_ssr")}
            options={[
              { value: false, label: t("admin.renderServer") },
              { value: true, label: t("admin.renderBrowser") },
            ]}
            onChange={(v) => set("disable_ssr", v)}
          />
        </SettingsRow>
      </SettingsCard>
    </>
  );
}
