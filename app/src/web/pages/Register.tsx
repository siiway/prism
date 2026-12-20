// Registration page

import {
  Button,
  Divider,
  Field,
  Input,
  Link,
  MessageBar,
  Spinner,
  Text,
  Title2,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { setDocumentPageTitle } from "../lib/documentTitle";
import { inviteCodeFrom } from "../lib/inviteCode";
import { AuthShell } from "../components/AuthShell";
import { Captcha } from "../components/Captcha";
import { PasswordInput } from "@siiway/ui-react";
import type { CaptchaValue } from "../components/Captcha";
import { ProviderButton } from "../components/ProviderButton";
import { useAuthStore } from "../store/auth";

const useStyles = makeStyles({
  controls: { display: "flex", flexDirection: "column", gap: "20px" },
  form: { display: "flex", flexDirection: "column", gap: "12px" },

  footer: { textAlign: "center" },
});

export function Register() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { setAuth } = useAuthStore();
  const { t } = useTranslation();
  const { data: site } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });

  const canRegister = !!site?.allow_registration;
  useEffect(() => {
    setDocumentPageTitle(
      canRegister ? t("auth.createAccount") : t("auth.registrationDisabled"),
    );
    return () => setDocumentPageTitle(null);
  }, [canRegister, t]);

  const [form, setForm] = useState({
    email: "",
    username: "",
    password: "",
    display_name: "",
    invite_token: searchParams.get("invite") ?? "",
  });
  const [captcha, setCaptcha] = useState<CaptchaValue>({});
  const [captchaKey, setCaptchaKey] = useState(0);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(false);

  const update = (key: string) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setError("");
    setSuccess("");
    setLoading(true);
    try {
      const res = await api.register({
        ...form,
        email: form.email.trim(),
        username: form.username.trim(),
        display_name: form.display_name.trim(),
        invite_token: inviteCodeFrom(form.invite_token),
        ...captcha,
      });
      if ("user" in res && res.user) {
        setAuth(res.user);
        if (site?.require_email_verification) {
          navigate("/verify-choose");
        } else {
          navigate("/");
        }
      } else {
        setSuccess(t("auth.registrationSuccessEmail"));
      }
    } catch (err) {
      setError(apiErrorText(err, t("auth.registrationFailed")));
      // Single-use captcha token was spent by this attempt — force a fresh solve.
      setCaptcha({});
      setCaptchaKey((v) => v + 1);
    } finally {
      setLoading(false);
    }
  };

  if (!site?.allow_registration) {
    return (
      <AuthShell maxWidth={420}>
        <Title2 as="h1">{t("auth.registrationDisabled")}</Title2>
        <Text>{t("auth.registrationDisabledText")}</Text>
        <Link href="/login">{t("auth.backToSignIn")}</Link>
      </AuthShell>
    );
  }

  // Only an invite-only site asks for one; an open site ignores invites.
  const inviteOnly = !!site?.invite_only;

  return (
    <AuthShell maxWidth={420}>
      <>
        <Title2 as="h1">{t("auth.createAccount")}</Title2>
        <Text as="p" style={{ color: tokens.colorNeutralForeground3 }}>
          {t("auth.join", { siteName: site?.site_name ?? "Prism" })}
        </Text>

        {/* Exclude form labels, captcha widget text, and OAuth buttons from
            search-engine snippets. */}
        <div data-nosnippet="" className={styles.controls}>
          {success ? (
            <MessageBar intent="success">{success}</MessageBar>
          ) : (
            <form onSubmit={handleSubmit} className={styles.form}>
              {/* First: without it nothing else on the form matters. */}
              {inviteOnly && (
                <Field
                  label={t("auth.inviteToken")}
                  required
                  hint={t("auth.inviteTokenHint")}
                >
                  <Input
                    value={form.invite_token}
                    onChange={update("invite_token")}
                    placeholder={t("auth.inviteTokenPlaceholder")}
                    autoComplete="off"
                  />
                </Field>
              )}

              <Field label={t("auth.email")} required>
                <Input
                  type="email"
                  value={form.email}
                  onChange={update("email")}
                  placeholder={t("auth.emailPlaceholder")}
                />
              </Field>

              <Field label={t("auth.username")} required>
                <Input
                  value={form.username}
                  onChange={update("username")}
                  placeholder={t("auth.usernamePlaceholder")}
                />
              </Field>
              <Field label={t("auth.displayName")}>
                <Input
                  value={form.display_name}
                  onChange={update("display_name")}
                  placeholder={t("auth.displayNamePlaceholder")}
                />
              </Field>

              <Field label={t("auth.password")} required>
                <PasswordInput
                  value={form.password}
                  onChange={update("password")}
                  placeholder={t("init.passwordPlaceholder")}
                  autoComplete="new-password"
                />
              </Field>

              {site.captcha.captcha_providers.length > 0 && (
                <Captcha
                  key={captchaKey}
                  captcha={site.captcha}
                  onVerified={setCaptcha}
                  onError={setError}
                />
              )}

              {error && <MessageBar intent="error">{error}</MessageBar>}

              <Button
                appearance="primary"
                type="submit"
                disabled={loading}
                icon={loading ? <Spinner size="tiny" /> : undefined}
              >
                {loading
                  ? t("auth.creatingAccount")
                  : t("auth.createAccountAction")}
              </Button>
            </form>
          )}

          {(site?.enabled_providers?.length ?? 0) > 0 && !success && (
            <>
              <Divider>{t("auth.orSignUpWith")}</Divider>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {site!.enabled_providers.map((p) => (
                  <ProviderButton
                    key={p.slug}
                    provider={p}
                    onClick={() =>
                      api
                        .connectionBegin(p.slug, {
                          mode: "login",
                          // Carry the invite token through the OAuth round-trip so
                          // invite-only mode is enforced when a social login
                          // creates a new account.
                          ...(inviteOnly && form.invite_token.trim()
                            ? { invite: inviteCodeFrom(form.invite_token) }
                            : {}),
                        })
                        .then(
                          ({ redirect }) => (window.location.href = redirect),
                        )
                    }
                  />
                ))}
              </div>
            </>
          )}

          <div className={styles.footer}>
            <Text>{t("auth.alreadyHaveAccount")} </Text>
            <Link href="/login">{t("auth.signIn")}</Link>
          </div>
        </div>
      </>
    </AuthShell>
  );
}
