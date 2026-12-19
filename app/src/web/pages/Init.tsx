// First-run initialization page — creates the first admin account

import {
  Button,
  Field,
  Input,
  MessageBar,
  Spinner,
  Text,
  Title1,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { setDocumentPageTitle } from "../lib/documentTitle";
import { AuthShell } from "../components/AuthShell";
import { PasswordInput } from "@siiway/ui-react";
import { useAuthStore } from "../store/auth";

const useStyles = makeStyles({
  header: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  },
  badge: {
    display: "inline-block",
    padding: "2px 8px",
    background: tokens.colorBrandBackground,
    color: tokens.colorNeutralForegroundOnBrand,
    borderRadius: "4px",
    fontSize: tokens.fontSizeBase100,
    fontWeight: tokens.fontWeightSemibold,
    width: "fit-content",
    marginBottom: "4px",
  },
  form: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
  },
});

export function Init() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const { setAuth } = useAuthStore();
  const { t } = useTranslation();

  useEffect(() => {
    setDocumentPageTitle(t("init.firstRunSetup"));
    return () => setDocumentPageTitle(null);
  }, [t]);

  const [form, setForm] = useState({
    site_name: "Prism",
    email: "",
    username: "",
    password: "",
    display_name: "",
  });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const update = (key: string) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await api.init({
        ...form,
        site_name: form.site_name.trim(),
        email: form.email.trim(),
        username: form.username.trim(),
        display_name: form.display_name.trim(),
      });
      setAuth(res.user);
      navigate("/");
    } catch (err) {
      setError(apiErrorText(err, t("common.error")));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell hideBrand>
      <>
        <div className={styles.header}>
          <Text className={styles.badge}>{t("init.firstRunSetup")}</Text>
          <Title1 as="h1">{t("init.welcomeToPrism")}</Title1>
          <Text style={{ color: tokens.colorNeutralForeground3 }}>
            {t("init.createAdminDesc")}
          </Text>
        </div>

        <form onSubmit={handleSubmit} className={styles.form}>
          <Field label={t("init.siteName")}>
            <Input
              value={form.site_name}
              onChange={update("site_name")}
              placeholder={t("init.siteNamePlaceholder")}
            />
          </Field>

          <Field label={t("init.adminEmail")} required>
            <Input
              type="email"
              value={form.email}
              onChange={update("email")}
              placeholder={t("init.adminEmailPlaceholder")}
            />
          </Field>

          <Field label={t("init.username")} required>
            <Input
              value={form.username}
              onChange={update("username")}
              placeholder={t("init.usernamePlaceholder")}
            />
          </Field>
          <Field label={t("init.displayName")}>
            <Input
              value={form.display_name}
              onChange={update("display_name")}
              placeholder={t("init.displayNamePlaceholder")}
            />
          </Field>

          <Field label={t("init.password")} required>
            <PasswordInput
              value={form.password}
              onChange={update("password")}
              placeholder={t("init.passwordPlaceholder")}
              autoComplete="new-password"
            />
          </Field>

          {error && <MessageBar intent="error">{error}</MessageBar>}

          <Button
            appearance="primary"
            type="submit"
            disabled={loading}
            icon={loading ? <Spinner size="tiny" /> : undefined}
          >
            {loading ? t("init.creating") : t("init.createAdminAccount")}
          </Button>
        </form>
      </>
    </AuthShell>
  );
}
