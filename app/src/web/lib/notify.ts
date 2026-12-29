// Notifications from the library's toast stack. `useToast` sends a notice;
// this hook mirrors the old `showMsg(type, text)` shape so a page names the
// intent first and stays a thin wrapper.

import { useToast } from "@siiway/ui-react";

export function useNotify() {
  const notify = useToast();
  return (type: "success" | "error", text: string) => notify(text, type);
}
