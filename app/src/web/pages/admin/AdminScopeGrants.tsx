// Team-level scope grants that apps still hold.
//
// One row per app and team; each opens on its own page, where it can be
// revoked.

import { Badge, makeStyles } from "@fluentui/react-components";
import { KeyMultipleRegular } from "@fluentui/react-icons";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useApi } from "../../lib/api-context";
import { formatDate } from "../../lib/datetime";
import {
  DataList,
  type DataListColumn,
  DataListLink,
  DataListName,
  DataListRow,
  DataListSkeleton,
  EmptyState,
  ListSearch,
  Pagination,
  SettingsToast,
  useDebouncedSearch,
  usePageClamp,
  useToastMessage,
} from "@siiway/ui-react";

const PAGE_SIZE = 20;

const useStyles = makeStyles({
  toast: { marginBottom: "12px" },
  scopes: { display: "flex", gap: "4px", flexWrap: "wrap" },
});

export function AdminScopeGrants() {
  const api = useApi();
  const styles = useStyles();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  const { message, showMsg } = useToastMessage();

  const [page, setPage] = useState(1);
  const { query, setQuery, search } = useDebouncedSearch(() => setPage(1));
  const { data, isFetching } = useQuery({
    queryKey: ["admin-scope-grants", page, search],
    queryFn: () => api.adminScopeGrants(page, { q: search || undefined }),
  });
  const grants = data?.grants ?? [];
  const total = data?.total ?? 0;
  usePageClamp(page, data?.total, PAGE_SIZE, setPage);

  // Back from revoking a grant: say so once, then drop the flag so a reload
  // doesn't repeat it.
  const revoked = (location.state as { revoked?: string } | null)?.revoked;
  useEffect(() => {
    if (!revoked) return;
    showMsg("success", t("admin.grantRevokedToast", { app: revoked }));
    navigate(location.pathname + location.search, {
      replace: true,
      state: null,
    });
  }, [revoked, showMsg, t, navigate, location.pathname, location.search]);

  const columns: DataListColumn[] = [
    { label: t("admin.grantAppHeader"), width: "minmax(0, 1.5fr)" },
    {
      label: t("admin.permissionsHeader"),
      width: "minmax(0, 2fr)",
      secondary: true,
    },
    { label: t("admin.teamHeader"), width: "minmax(0, 1fr)", secondary: true },
    { label: t("admin.grantedHeader"), width: "100px", secondary: true },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
      {message && (
        <div className={styles.toast}>
          <SettingsToast message={message} />
        </div>
      )}
      <ListSearch
        value={query}
        onChange={setQuery}
        placeholder={t("admin.searchTeamGrants")}
      />

      {isFetching && !data ? (
        <DataListSkeleton columns={columns} rows={3} />
      ) : grants.length === 0 ? (
        <EmptyState
          icon={<KeyMultipleRegular />}
          title={search ? t("teams.noResultsMatch") : t("admin.noTeamGrants")}
        />
      ) : (
        <>
          <DataList columns={columns}>
            {grants.map((row) => {
              const path = `/admin/scope-grants/${row.id}`;
              return (
                <DataListRow
                  key={row.id}
                  onClick={() => navigate(path)}
                  cells={[
                    <DataListName
                      key="app"
                      name={
                        <DataListLink to={path}>
                          {row.app_name ?? t("admin.unknownApp")}
                        </DataListLink>
                      }
                      sub={row.client_id}
                    />,
                    <div key="s" className={styles.scopes}>
                      {row.permissions.map((s) => (
                        <Badge
                          key={s}
                          appearance="tint"
                          color="informative"
                          size="small"
                        >
                          {s}
                        </Badge>
                      ))}
                    </div>,
                    row.team_name ?? row.team_id ?? "—",
                    formatDate(row.granted_at),
                  ]}
                />
              );
            })}
          </DataList>
          <Pagination
            page={page}
            total={total}
            pageSize={PAGE_SIZE}
            onChange={setPage}
            disabled={isFetching}
          />
        </>
      )}
    </div>
  );
}
