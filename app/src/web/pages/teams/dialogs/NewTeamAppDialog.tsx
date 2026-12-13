import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Spinner,
} from "@fluentui/react-components";
import { AddRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { type RedirectUri } from "../../../lib/api";
import { apiErrorText } from "../../../lib/apiError";
import { useApi } from "../../../lib/api-context";
import { RedirectUriEditor } from "../../../components/RedirectUriEditor";
import {} from "@siiway/ui-react";

/** Shows a success or error notice. */
type Notify = (text: string, intent?: "success" | "error") => void;

interface NewTeamAppDialogProps {
  teamId: string;
  notify: Notify;
}

export function NewTeamAppDialog({ teamId, notify }: NewTeamAppDialogProps) {
  const api = useApi();
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{
    name: string;
    description: string;
    website_url: string;
    redirect_uris: RedirectUri[];
  }>({
    name: "",
    description: "",
    website_url: "",
    redirect_uris: [],
  });
  const [creating, setCreating] = useState(false);

  const update =
    (k: string) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm((f) => ({ ...f, [k]: e.target.value }));

  const handleCreate = async () => {
    if (!form.name.trim()) return;
    const uris = form.redirect_uris.filter((u) => u.value.trim());
    setCreating(true);
    try {
      const res = await api.createTeamApp(teamId, {
        name: form.name.trim(),
        description: form.description.trim() || undefined,
        website_url: form.website_url.trim() || undefined,
        redirect_uris: uris,
      });
      await qc.invalidateQueries({ queryKey: ["team-apps", teamId] });
      setOpen(false);
      setForm({
        name: "",
        description: "",
        website_url: "",
        redirect_uris: [],
      });
      navigate(`/apps/${res.app.id}?tab=oauth`, {
        state: { clientSecret: res.app.client_secret },
      });
    } catch (err) {
      notify(apiErrorText(err, t("teams.failedCreateApp")), "error");
    } finally {
      setCreating(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogTrigger disableButtonEnhancement>
        <Button icon={<AddRegular />} size="small">
          {t("teams.newAppButton")}
        </Button>
      </DialogTrigger>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t("teams.createTeamAppTitle")}</DialogTitle>
          <DialogContent>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <Field label={t("teams.appName")} required>
                <Input
                  value={form.name}
                  onChange={update("name")}
                  placeholder={t("teams.appNamePlaceholder")}
                />
              </Field>
              <Field label={t("teams.descriptionField")}>
                <Input
                  value={form.description}
                  onChange={update("description")}
                />
              </Field>
              <Field label={t("teams.websiteUrlField")}>
                <Input
                  value={form.website_url}
                  onChange={update("website_url")}
                  placeholder={t("teams.websiteUrlPlaceholder")}
                />
              </Field>
              {/* Unlike personal apps, team apps cannot learn their first
                  redirect URI, so the server requires one up front. */}
              <Field
                label={t("teams.redirectUrisField")}
                hint={t("teams.teamAppRedirectRequired")}
                required
              >
                <RedirectUriEditor
                  value={form.redirect_uris}
                  onChange={(v) => setForm((f) => ({ ...f, redirect_uris: v }))}
                />
              </Field>
            </div>
          </DialogContent>
          <DialogActions>
            <DialogTrigger>
              <Button>{t("common.cancel")}</Button>
            </DialogTrigger>
            <Button
              appearance="primary"
              onClick={handleCreate}
              disabled={
                creating ||
                !form.name.trim() ||
                !form.redirect_uris.some((u) => u.value.trim())
              }
            >
              {creating ? <Spinner size="tiny" /> : t("common.create")}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
