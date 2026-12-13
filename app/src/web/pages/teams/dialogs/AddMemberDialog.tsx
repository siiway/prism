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
import { Select } from "@siiway/ui-react";
import { AddRegular } from "@fluentui/react-icons";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiErrorText } from "../../../lib/apiError";
import { useApi } from "../../../lib/api-context";

/** Shows a success or error notice. */
type Notify = (text: string, intent?: "success" | "error") => void;

interface AddMemberDialogProps {
  teamId: string;
  notify: Notify;
}

export function AddMemberDialog({ teamId, notify }: AddMemberDialogProps) {
  const api = useApi();
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ username: "", role: "member" });
  const [adding, setAdding] = useState(false);

  const handleAdd = async () => {
    if (!form.username.trim()) return;
    setAdding(true);
    try {
      await api.addTeamMember(teamId, {
        username: form.username.trim(),
        role: form.role,
      });
      await qc.invalidateQueries({ queryKey: ["team", teamId] });
      await qc.invalidateQueries({ queryKey: ["team-members", teamId] });
      setOpen(false);
      setForm({ username: "", role: "member" });
      notify(t("teams.memberAdded"), "success");
    } catch (err) {
      notify(apiErrorText(err, t("teams.failedAddMember")), "error");
    } finally {
      setAdding(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => setOpen(d.open)}>
      <DialogTrigger disableButtonEnhancement>
        <Button icon={<AddRegular />} size="small">
          {t("teams.addMemberButton")}
        </Button>
      </DialogTrigger>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t("teams.addTeamMemberTitle")}</DialogTitle>
          <DialogContent>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <Field label={t("teams.usernameField")} required>
                <Input
                  value={form.username}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, username: e.target.value }))
                  }
                  placeholder={t("teams.usernamePlaceholder")}
                />
              </Field>
              <Field label={t("teams.inviteRole")}>
                <Select
                  value={form.role}
                  onChange={(_, d) => setForm((f) => ({ ...f, role: d.value }))}
                >
                  <option value="member">{t("teams.roleMember")}</option>
                  <option value="admin">{t("teams.roleAdmin")}</option>
                  <option value="co-owner">{t("teams.roleCoOwner")}</option>
                </Select>
              </Field>
            </div>
          </DialogContent>
          <DialogActions>
            <DialogTrigger>
              <Button>{t("common.cancel")}</Button>
            </DialogTrigger>
            <Button appearance="primary" onClick={handleAdd} disabled={adding}>
              {adding ? <Spinner size="tiny" /> : t("common.add")}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
