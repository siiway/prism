import type { AdminUserDetail } from "../../../lib/api";
import { type ConfirmOptions } from "@siiway/ui-react";

/** Shows a success or error notice. */
export type Notify = (text: string, intent?: "success" | "error") => void;

export interface UserTabProps {
  userId: string;
  user: AdminUserDetail["user"];
  /** Personal apps, from the detail response. */
  apps: AdminUserDetail["apps"];
  /** The admin looking at their own account. */
  isSelf: boolean;
  notify: Notify;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}
