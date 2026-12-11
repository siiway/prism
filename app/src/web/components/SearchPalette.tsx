// Ctrl/⌘ K search across pages, settings cards, admin sections and data
// (apps, teams, users, …), in the library's CommandPalette. What is
// searchable comes from lib/search. Layout mounts it only while open, so
// each search starts anew and the entries are worked out fresh.

import {
  CommandPalette,
  useDebouncedSearch,
  type CommandGroup,
  type CommandItem,
} from "@siiway/ui-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useAdminViewStore } from "../store/adminView";
import {
  searchEntries,
  useRemoteEntries,
  useStaticEntries,
  type SearchGroup,
  type SearchResult,
} from "../lib/search";

const MAX_RESULTS = 40;

export function SearchPalette({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const staticEntries = useStaticEntries();
  // Server-side search waits for a pause in typing.
  const { query, setQuery, search: remoteQuery } = useDebouncedSearch();
  const remote = useRemoteEntries(remoteQuery);
  // Server results belong to the query they were fetched for; while the
  // next one is pending, drop them rather than show stale matches.
  const remoteCurrent = remoteQuery === query.trim();
  const remoteLoading =
    remote.loading || (!remoteCurrent && query.trim().length >= 2);
  const entries = useMemo(
    () => [...staticEntries, ...(remoteCurrent ? remote.entries : [])],
    [staticEntries, remote.entries, remoteCurrent],
  );

  const results = useMemo(
    () => searchEntries(entries, query).slice(0, MAX_RESULTS),
    [entries, query],
  );

  // With no query the list is grouped as the sidebar is; with one, it's
  // ranked, and group labels would only interrupt the ranking.
  const grouped = query.trim() === "";
  const groups = useMemo(() => {
    const groups: CommandGroup<SearchResult>[] = [];
    let current: SearchGroup | null = null;
    for (const r of results) {
      if (groups.length === 0 || (grouped && r.entry.group !== current)) {
        groups.push({
          label: grouped ? t(groupKey(r.entry.group)) : undefined,
          items: [],
        });
        current = r.entry.group;
      }
      const Icon = r.entry.icon;
      const subtitle = [
        r.entry.context?.text,
        r.matchedKeyword ?? r.entry.description?.text,
      ]
        .filter(Boolean)
        .join(" · ");
      groups[groups.length - 1].items.push({
        id: r.entry.id,
        data: r,
        title: r.entry.title.text,
        subtitle: subtitle || undefined,
        icon: <Icon />,
      });
    }
    return groups;
  }, [results, grouped, t]);

  const setNormalView = useAdminViewStore((s) => s.setNormalView);
  const go = ({ data: r }: CommandItem<SearchResult>) => {
    if (!r) return;
    onClose();
    // Admin results (any user's app or team) need the site-admin override,
    // which is otherwise only switched on by navigating via the admin panel;
    // without it the request counts as the admin's own membership and
    // resources they don't belong to answer 403.
    if (r.entry.adminAuthority) setNormalView(false);
    navigate(r.entry.to);
  };

  return (
    <CommandPalette
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      query={query}
      onQueryChange={setQuery}
      groups={groups}
      onSelect={go}
      placeholder={t("search.placeholder")}
      loading={remoteLoading}
      empty={
        remoteLoading
          ? t("search.searching")
          : t("search.noResults", { query: query.trim() })
      }
    />
  );
}

function groupKey(group: SearchGroup): string {
  return `search.group.${group}`;
}
