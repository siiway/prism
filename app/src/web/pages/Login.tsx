// Login page with TOTP, passkey, and social provider support

import {
  Button,
  Divider,
  Field,
  Input,
  Link,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  Spinner,
  Text,
  Textarea,
  Title2,
  Tooltip,
  makeStyles,
  tokens,
} from "@fluentui/react-components";
import {
  ArrowUploadRegular,
  CodeRegular,
  KeyMultipleRegular,
  LockClosedRegular,
} from "@fluentui/react-icons";
// openpgp is the single largest dependency in the public bundle (~250KB
// minified). Defer it until the user actually triggers in-browser GPG
// signing — most logins are password / passkey / social and never load it.
type OpenPGP = typeof import("openpgp");
let openpgpPromise: Promise<OpenPGP> | null = null;
function loadOpenPGP(): Promise<OpenPGP> {
  if (!openpgpPromise) openpgpPromise = import("openpgp");
  return openpgpPromise;
}
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { startAuthentication } from "@simplewebauthn/browser";
import { useTranslation } from "react-i18next";
import { apiErrorText } from "../lib/apiError";
import { useApi } from "../lib/api-context";
import { setDocumentPageTitle } from "../lib/documentTitle";
import { AuthShell } from "../components/AuthShell";
import { Captcha } from "../components/Captcha";
import { PasswordInput, CopyButton } from "@siiway/ui-react";
import type { CaptchaValue } from "../components/Captcha";
import { ProviderButton } from "../components/ProviderButton";
import { useAuthStore } from "../store/auth";
import type { SessionUser } from "../lib/api";
import {
  isTwoFactorCode,
  TWO_FACTOR_CODE_MAX_LENGTH,
} from "../../shared/limits";

const useStyles = makeStyles({
  controls: { display: "flex", flexDirection: "column", gap: "20px" },
  form: { display: "flex", flexDirection: "column", gap: "12px" },
  providers: { display: "flex", flexDirection: "column", gap: "8px" },
  footer: { textAlign: "center" },
});

export function Login() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const qc = useQueryClient();
  const setAuth = useAuthStore((state) => state.setAuth);
  const { t } = useTranslation();
  const { data: site } = useQuery({
    queryKey: ["site"],
    queryFn: api.site,
    staleTime: 60_000,
  });

  useEffect(() => {
    setDocumentPageTitle(t("auth.signIn"));
    return () => setDocumentPageTitle(null);
  }, [t]);

  const [identifier, setIdentifier] = useState("");
  // Shown on the identifier field itself (not the form-level error) when
  // GPG sign-in is started without one, and the field takes focus.
  const [identifierError, setIdentifierError] = useState("");
  const identifierRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [totpCodeError, setTotpCodeError] = useState("");
  const [totpRequired, setTotpRequired] = useState(false);
  // Which sign-in method is waiting on the shared 2FA prompt.
  const [totpFlow, setTotpFlow] = useState<"password" | "gpg">("password");
  const [captcha, setCaptcha] = useState<CaptchaValue>({});
  const [captchaKey, setCaptchaKey] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  // GPG login state
  const [gpgStep, setGpgStep] = useState<"idle" | "challenge" | "verify">(
    "idle",
  );
  const [gpgLoading, setGpgLoading] = useState(false);
  const [gpgChallengeText, setGpgChallengeText] = useState("");
  const [gpgSignedMessage, setGpgSignedMessage] = useState("");

  // GPG in-browser signing state
  const [gpgSignMode, setGpgSignMode] = useState<"clearsign" | "sign">(
    "clearsign",
  );
  const [gpgShowAutoSign, setGpgShowAutoSign] = useState(false);
  const [gpgPrivateKey, setGpgPrivateKey] = useState("");
  const [gpgPassphrase, setGpgPassphrase] = useState("");
  const [gpgAutoSigning, setGpgAutoSigning] = useState(false);
  const gpgFileRef = useRef<HTMLInputElement>(null);
  // Only ever bounce to a path on this site. A protocol-relative value like
  // "//example.com" resolves to another origin, which react-router's history
  // push falls back to window.location.assign for — an open redirect on a
  // sign-in page, which is the worst place to have one.
  const redirectParam = searchParams.get("redirect");
  const redirectTo =
    redirectParam &&
    redirectParam.startsWith("/") &&
    !redirectParam.startsWith("//")
      ? redirectParam
      : "/";
  const errorParam = searchParams.get("error");
  const errorParamMessage = errorParam
    ? t(
        errorParam === "invalid_token"
          ? "auth.errorInvalidToken"
          : errorParam === "no_token"
            ? "auth.errorNoToken"
            : errorParam === "invite_required"
              ? "auth.errorInviteRequired"
              : errorParam === "account_disabled"
                ? "apiErrors.account_disabled"
                : "auth.errorGeneric",
      )
    : null;

  const completeLogin = async (profile: SessionUser) => {
    // Reauthentication can replace an existing cookie session. Drop cached
    // user data before rendering the newly authenticated identity.
    await qc.clear();
    setAuth(profile);
    navigate(redirectTo, { replace: true });
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    // Guard against a double submit racing two requests with the same single-use
    // captcha token — the second would fail "Captcha failed" and both would eat
    // rate-limit budget.
    if (loading) return;
    // The 2FA prompt is shared by both sign-in methods — hand the code back
    // to whichever one asked for it.
    if (totpRequired && totpFlow === "gpg") {
      await handleGpgVerify();
      return;
    }
    if (totpRequired && !isTwoFactorCode(totpCode)) {
      // Clear the form-level error too, or both it and this field error
      // would sit on screen at once after a wrong-but-valid attempt.
      setError("");
      setTotpCodeError(t("auth.twoFactorCodeInvalid"));
      return;
    }
    setError("");
    setLoading(true);
    try {
      const res = await api.login({
        identifier: identifier.trim(),
        password,
        totp_code: totpRequired ? totpCode : undefined,
        ...captcha,
      });

      if (res.totp_required) {
        setTotpRequired(true);
        // First-step captcha tokens are one-time-use. Refresh captcha for 2FA submit.
        setCaptcha({});
        setCaptchaKey((v) => v + 1);
        setLoading(false);
        return;
      }

      if (res.user) await completeLogin(res.user);
    } catch (err) {
      setError(apiErrorText(err, t("auth.loginFailed")));
      // Captcha tokens are single-use server-side: this attempt spent it (the
      // server verifies captcha before checking the password), so clear it and
      // remount the widget to force a fresh solve. Without this the stale token
      // is reused on the next click → "Captcha failed" → eventually 429.
      setCaptcha({});
      setCaptchaKey((v) => v + 1);
    } finally {
      setLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setError("");
    setPasskeyLoading(true);
    try {
      const options = await api.passkeyAuthBegin(identifier || undefined);
      const response = await startAuthentication({
        optionsJSON: options as Parameters<
          typeof startAuthentication
        >[0]["optionsJSON"],
      });
      const res = await api.passkeyAuthFinish(
        (options as { challenge: string }).challenge,
        response,
      );
      await completeLogin(res.user);
    } catch (err) {
      setError(apiErrorText(err, t("auth.passkeyFailed")));
    } finally {
      setPasskeyLoading(false);
    }
  };

  const handleSocialLogin = async (provider: string) => {
    const { redirect } = await api.connectionBegin(provider, { mode: "login" });
    window.location.assign(redirect);
  };

  const handleGpgBegin = async () => {
    if (!identifier.trim()) {
      setIdentifierError(t("auth.emailOrUsernameRequired"));
      identifierRef.current?.focus();
      return;
    }
    setError("");
    setGpgLoading(true);
    try {
      const res = await api.gpgChallenge(identifier);
      setGpgChallengeText(res.text);
      setGpgSignedMessage("");
      setGpgStep("challenge");
    } catch (err) {
      setError(apiErrorText(err, t("auth.gpgFailed")));
    } finally {
      setGpgLoading(false);
    }
  };

  const handleGpgVerify = async () => {
    if (totpRequired && !isTwoFactorCode(totpCode)) {
      // Same as the password flow: don't leave the form-level error up.
      setError("");
      setTotpCodeError(t("auth.twoFactorCodeInvalid"));
      return;
    }
    setError("");
    setGpgLoading(true);
    try {
      const res = await api.gpgLogin(
        identifier,
        gpgSignedMessage,
        totpRequired ? totpCode : undefined,
      );
      if (res.totp_required) {
        // The account has 2FA: reuse the shared prompt, then come back here
        // with the code and the same signed message.
        setTotpFlow("gpg");
        setTotpRequired(true);
        return;
      }
      if (res.user) await completeLogin(res.user);
    } catch (err) {
      setError(apiErrorText(err, t("auth.gpgFailed")));
    } finally {
      setGpgLoading(false);
    }
  };

  const getGpgCommand = () => {
    const quotedChallenge = `'${gpgChallengeText.replace(/'/g, "'\\''")}'`;
    return gpgSignMode === "clearsign"
      ? `echo ${quotedChallenge} | gpg --clearsign`
      : `echo ${quotedChallenge} | gpg --sign --armor`;
  };

  const handleGpgAutoSign = async () => {
    setError("");
    setGpgAutoSigning(true);
    try {
      const openpgp = await loadOpenPGP();
      let privateKeyObj = await openpgp.readPrivateKey({
        armoredKey: gpgPrivateKey,
      });
      if (!privateKeyObj.isDecrypted()) {
        privateKeyObj = await openpgp.decryptKey({
          privateKey: privateKeyObj,
          passphrase: gpgPassphrase,
        });
      }
      const signed =
        gpgSignMode === "clearsign"
          ? await openpgp.sign({
              message: await openpgp.createCleartextMessage({
                text: gpgChallengeText,
              }),
              signingKeys: privateKeyObj,
            })
          : await openpgp.sign({
              message: await openpgp.createMessage({ text: gpgChallengeText }),
              signingKeys: privateKeyObj,
            });
      setGpgSignedMessage(signed);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("security.gpgSignFailed"),
      );
    } finally {
      setGpgAutoSigning(false);
    }
  };

  const handleGpgFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) =>
      setGpgPrivateKey((ev.target?.result as string) ?? "");
    reader.readAsText(file);
    e.target.value = "";
  };

  return (
    <AuthShell>
      <>
        <Title2 as="h1">
          {t("auth.signInTo", { siteName: site?.site_name ?? "Prism" })}
        </Title2>

        {/* Keep form labels, captcha prompts, and OAuth button text out of
            search-engine snippets so Google uses the page's meta description. */}
        <div data-nosnippet="" className={styles.controls}>
          {errorParamMessage && (
            <MessageBar intent="error">
              <MessageBarBody>{errorParamMessage}</MessageBarBody>
            </MessageBar>
          )}

          <form onSubmit={handleLogin} className={styles.form}>
            {!totpRequired ? (
              <>
                <Field
                  label={t("auth.emailOrUsername")}
                  validationMessage={identifierError || undefined}
                >
                  <Input
                    ref={identifierRef}
                    value={identifier}
                    onChange={(e) => {
                      setIdentifier(e.target.value);
                      if (identifierError) setIdentifierError("");
                    }}
                    placeholder={t("auth.emailPlaceholder")}
                    autoComplete="username"
                    autoFocus
                  />
                </Field>
                <Field label={t("auth.password")}>
                  <PasswordInput
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                  />
                </Field>
              </>
            ) : (
              <Field
                label={t("auth.twoFactorCode")}
                validationMessage={totpCodeError || undefined}
              >
                <Input
                  value={totpCode}
                  onChange={(e) => {
                    setTotpCode(e.target.value);
                    if (totpCodeError) setTotpCodeError("");
                  }}
                  placeholder={t("auth.twoFactorPlaceholder")}
                  maxLength={TWO_FACTOR_CODE_MAX_LENGTH}
                  autoFocus
                  autoComplete="one-time-code"
                />
              </Field>
            )}

            {site && site.captcha.captcha_providers.length > 0 && (
              <Captcha
                key={captchaKey}
                captcha={site.captcha}
                onVerified={setCaptcha}
                onError={setError}
              />
            )}

            {error && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}

            <Button
              appearance="primary"
              type="submit"
              disabled={loading}
              icon={loading ? <Spinner size="tiny" /> : undefined}
            >
              {loading
                ? t("auth.signingIn")
                : totpRequired
                  ? t("common.verify")
                  : t("auth.signIn")}
            </Button>

            {totpRequired && (
              <Button
                appearance="subtle"
                onClick={() => {
                  setTotpRequired(false);
                  setTotpFlow("password");
                  setTotpCodeError("");
                  setCaptcha({});
                  setCaptchaKey((v) => v + 1);
                }}
              >
                {t("common.back")}
              </Button>
            )}
          </form>

          {!totpRequired && gpgStep === "idle" && (
            <>
              <div className={styles.providers}>
                <Button
                  appearance="outline"
                  icon={<KeyMultipleRegular />}
                  onClick={handlePasskeyLogin}
                  disabled={passkeyLoading}
                >
                  {passkeyLoading
                    ? t("auth.authenticating")
                    : t("auth.signInWithPasskey")}
                </Button>

                <Button
                  appearance="outline"
                  icon={<LockClosedRegular />}
                  onClick={handleGpgBegin}
                  disabled={gpgLoading}
                >
                  {gpgLoading ? (
                    <Spinner size="tiny" />
                  ) : (
                    t("security.signInWithGpg")
                  )}
                </Button>
              </div>

              {(site?.enabled_providers?.length ?? 0) > 0 && (
                <>
                  <Divider>{t("auth.orContinueWith")}</Divider>
                  <div className={styles.providers}>
                    {site!.enabled_providers.map((p) => (
                      <ProviderButton
                        key={p.slug}
                        provider={p}
                        onClick={() => handleSocialLogin(p.slug)}
                      />
                    ))}
                  </div>
                </>
              )}
            </>
          )}

          {!totpRequired && gpgStep === "challenge" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <Text weight="semibold">{t("security.gpgLoginTitle")}</Text>
              <Text
                size={200}
                style={{ color: tokens.colorNeutralForeground3 }}
              >
                {t("security.gpgChallengePrompt")}
              </Text>
              <RadioGroup
                value={gpgSignMode}
                onChange={(_, d) =>
                  setGpgSignMode(d.value as "clearsign" | "sign")
                }
                layout="horizontal"
              >
                <Radio
                  value="clearsign"
                  label={t("security.gpgModeClearsign")}
                />
                <Radio value="sign" label={t("security.gpgModeSign")} />
              </RadioGroup>

              {/* Challenge text with copy buttons */}
              <div style={{ position: "relative" }}>
                <pre
                  style={{
                    margin: 0,
                    padding: "8px 76px 8px 8px",
                    background: tokens.colorNeutralBackground3,
                    borderRadius: 4,
                    fontSize: 12,
                    fontFamily: "monospace",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                  }}
                >
                  {gpgChallengeText}
                </pre>
                <div
                  style={{
                    position: "absolute",
                    top: 4,
                    right: 4,
                    display: "flex",
                    gap: 2,
                  }}
                >
                  <CopyButton
                    text={gpgChallengeText}
                    appearance="transparent"
                  />
                  <CopyButton
                    text={getGpgCommand}
                    label={t("security.gpgCopyCommand")}
                    icon={<CodeRegular />}
                    appearance="transparent"
                  />
                </div>
              </div>

              {/* In-browser signing — collapsed behind a toggle */}
              <input
                ref={gpgFileRef}
                type="file"
                accept=".asc,.gpg,.pgp,application/pgp-keys"
                style={{ display: "none" }}
                onChange={handleGpgFileUpload}
              />
              <Button
                appearance="subtle"
                size="small"
                onClick={() => setGpgShowAutoSign((v) => !v)}
                style={{ alignSelf: "flex-start" }}
              >
                {gpgShowAutoSign
                  ? t("security.gpgAutoSignHide")
                  : t("security.gpgAutoSignTitle")}
              </Button>

              {gpgShowAutoSign && (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                    padding: "12px 14px",
                    background: tokens.colorNeutralBackground3,
                    borderRadius: 6,
                  }}
                >
                  <Field label={t("security.gpgPrivateKey")}>
                    <div
                      style={{
                        display: "flex",
                        gap: 6,
                        alignItems: "flex-start",
                      }}
                    >
                      <Textarea
                        value={gpgPrivateKey}
                        onChange={(e) => setGpgPrivateKey(e.target.value)}
                        placeholder={t("security.gpgPrivateKeyPlaceholder")}
                        rows={3}
                        style={{
                          fontFamily: "monospace",
                          fontSize: 11,
                          flex: 1,
                        }}
                      />
                      <Tooltip
                        content={t("security.gpgUploadKey")}
                        relationship="label"
                      >
                        <Button
                          appearance="subtle"
                          icon={<ArrowUploadRegular />}
                          size="small"
                          style={{ marginTop: 2, flexShrink: 0 }}
                          onClick={() => gpgFileRef.current?.click()}
                        />
                      </Tooltip>
                    </div>
                  </Field>
                  <Field label={t("security.gpgPassphrase")}>
                    <PasswordInput
                      value={gpgPassphrase}
                      onChange={(e) => setGpgPassphrase(e.target.value)}
                      placeholder={t("security.gpgPassphrasePlaceholder")}
                    />
                  </Field>
                  <Button
                    appearance="secondary"
                    icon={
                      gpgAutoSigning ? (
                        <Spinner size="tiny" />
                      ) : (
                        <KeyMultipleRegular />
                      )
                    }
                    disabled={gpgAutoSigning || !gpgPrivateKey.trim()}
                    onClick={handleGpgAutoSign}
                  >
                    {gpgAutoSigning
                      ? t("security.gpgAutoSigning")
                      : t("security.gpgAutoSign")}
                  </Button>
                  <Text
                    size={100}
                    style={{ color: tokens.colorNeutralForeground3 }}
                  >
                    {t("security.gpgPrivacyNote")}
                  </Text>
                </div>
              )}

              <Divider />

              <Field label={t("security.gpgSignedMessage")}>
                <Textarea
                  value={gpgSignedMessage}
                  onChange={(e) => setGpgSignedMessage(e.target.value)}
                  placeholder={t("security.gpgSignedMessagePlaceholder")}
                  rows={6}
                  style={{ fontFamily: "monospace", fontSize: 12 }}
                />
              </Field>
              <div style={{ display: "flex", gap: 8 }}>
                <Button
                  appearance="primary"
                  icon={gpgLoading ? <Spinner size="tiny" /> : undefined}
                  disabled={gpgLoading || !gpgSignedMessage.trim()}
                  onClick={handleGpgVerify}
                  style={{ flex: 1 }}
                >
                  {t("security.gpgVerify")}
                </Button>
                <Button
                  appearance="subtle"
                  onClick={() => {
                    setGpgStep("idle");
                    setError("");
                    setGpgPrivateKey("");
                    setGpgPassphrase("");
                  }}
                >
                  {t("common.back")}
                </Button>
              </div>
            </div>
          )}

          {site?.allow_registration && !totpRequired && (
            <div className={styles.footer}>
              <Text>{t("auth.dontHaveAccount")} </Text>
              <Link href="/register">{t("auth.signUp")}</Link>
            </div>
          )}
        </div>
      </>
    </AuthShell>
  );
}
