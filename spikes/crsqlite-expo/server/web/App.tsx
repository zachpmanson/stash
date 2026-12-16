import { Button } from "./components/controls.js";
import { AppHeader } from "./components/AppHeader.js";
import { FolderSidebar } from "./components/FolderSidebar.js";
import { ItemCollection } from "./components/ItemCollection.js";
import { ReaderPane } from "./components/ReaderPane.js";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  useWebRoute,
  readRoute,
  routeUrl,
  type Route,
} from "./hooks/useWebRoute.js";
import { useLayoutPreference } from "./hooks/useLayoutPreference.js";
export { readRoute, routeUrl } from "./hooks/useWebRoute.js";
import type {
  LinkArticleResult,
  WebFolder as Folder,
  WebItem as Item,
  WebItemPage,
} from "../src/contracts.js";
import { ApiResponseError, request, safeLink, uploadImage } from "./items.js";
import { FolderDialog } from "./FolderDialog.js";
import { FolderMenu, type FolderMenuTarget } from "./FolderMenu.js";
import { FolderFeedDialog } from "./FolderFeedDialog.js";
import { Spinner } from "./Spinner.js";
export {
  ApiResponseError,
  ItemEditor,
  ItemReader,
  request,
  safeLink,
} from "./items.js";

const articlePollInterval = 2000;
const articlePollDuration = 60000;

function syncCardTitle(items: Item[], detail: Item | null) {
  return detail ? items.map((item) =>
    item.id === detail.id && item.title !== detail.title ? { ...item, title: detail.title } : item,
  ) : items;
}

export function App({ onLogout }: { onLogout: () => void }) {
  const { route, setRoute, writeRoute } = useWebRoute();
  const { folderId, archived, selected, offset } = route;
  const [folders, setFolders] = useState<Folder[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  // Retained cards after a failed refresh still belong to their last successful query.
  const [loadedPage, setLoadedPage] = useState<Pick<
    Route,
    "folderId" | "archived" | "offset"
  > | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [detail, setDetail] = useState<Item | null>(null);
  // Only an explicit Retry can advance the article revision under an open draft.
  const [editing, setEditor] = useState<"new" | Item | null>(null);
  const editedItem = editing === "new" ? null : editing;
  const editor = editing === "new" ? "new" : editing ? "edit" : null;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refreshingArticle, setRefreshingArticle] = useState(false);
  const mutationInFlight = useRef(false);
  const refreshInFlight = useRef(false);
  const articlePollWindow = useRef<{ id: string; until: number } | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    // The session can remove the workspace while an article lookup is pending.
    return () => { mounted.current = false; };
  }, []);
  const [notice, setNotice] = useState("");
  const [allLayout, setAllLayout] = useLayoutPreference();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [folderAction, setFolderAction] = useState<"new" | null>(null);
  const newFolderTrigger = useRef<HTMLElement | null>(null);
  const creatingFolder = useRef(false);
  const [renameTarget, setRenameTarget] = useState<{
    id: string;
    name: string;
    archived: boolean;
    trigger: HTMLElement;
  } | null>(null);
  const [feedTarget, setFeedTarget] = useState<{
    id: string;
    trigger: HTMLElement;
  } | null>(null);
  const feedFolder = folders.find(
    (f) => f.id === feedTarget?.id && f.archived_at === null,
  );
  const [menuTarget, setMenuTarget] = useState<FolderMenuTarget | null>(null);
  const menuFolder = folders.find((f) => f.id === menuTarget?.id);
  function closeMenu() {
    setMenuTarget(null);
  }
  function closeRename() {
    if (busy || !discard()) return;
    dirty.current = false;
    setRenameTarget(null);
  }
  const [undo, setUndo] = useState<{ id: string; archived: boolean } | null>(
    null,
  );
  const dirty = useRef(false);
  const sequence = useRef(0);
  const readerRef = useRef<HTMLElement>(null);
  const folderButton = useRef<HTMLButtonElement>(null);
  const lastItemButton = useRef<HTMLButtonElement | null>(null);
  const editorReturnFocus = useRef<HTMLElement | null>(null);
  const membershipCount = folders.filter((f) =>
    detail?.folderIds.includes(f.id),
  ).length;
  const activeFolder = folders.find((f) => f.id === folderId);
  const layout = activeFolder
    ? activeFolder.layout === "grid"
      ? "grid"
      : "list"
    : allLayout;
  const discard = () =>
    !dirty.current || window.confirm("Discard unsaved changes?");
  function navigate(change: Partial<Route>) {
    if (busy || mutationInFlight.current || !discard()) return;
    dirty.current = false;
    setEditor(null);
    const next = { ...route, ...change };
    if (
      next.selected !== selected ||
      next.folderId !== folderId ||
      next.archived !== archived
    )
      setDetail(null);
    else if (selected) readerRef.current?.focus({ preventScroll: true });
    setSidebarOpen(false);
    setFolderAction(null);
    setRenameTarget(null);
    setMenuTarget(null);
    setFeedTarget(null);
    writeRoute(next);
  }
  const refresh = useCallback(async () => {
    const token = ++sequence.current;
    refreshInFlight.current = true;
    // Clear the previous error, not a newer save error that could arrive while
    // this read is in flight (e.g. when New item deselects a saved link).
    setError("");
    setLoading(true);
    try {
      const query = new URLSearchParams({
        archived: String(archived),
        offset: String(offset),
        ...(folderId ? { folderId } : {}),
      });
      const [nextFolders, nextItems, nextDetail] = await Promise.all([
        request<Folder[]>("/folders"),
        request<WebItemPage>(`/items?${query}`),
        selected
          ? request<Item>(`/items/${encodeURIComponent(selected)}`).catch(
              (cause) => {
                if (cause instanceof ApiResponseError && cause.status === 404)
                  return null;
                throw cause;
              },
            )
          : Promise.resolve(null),
      ]);
      if (!mounted.current || sequence.current !== token) return;
      const missingFolder =
        folderId !== "" && !nextFolders.some((f) => f.id === folderId);
      const incompatible =
        !!selected &&
        (!nextDetail ||
          (nextDetail.archived_at !== null) !== archived ||
          (!!folderId && !nextDetail.folderIds.includes(folderId)));
      setFolders(nextFolders);
      setFeedTarget((current) =>
        current &&
        nextFolders.some((f) => f.id === current.id && f.archived_at === null)
          ? current
          : null,
      );
      setMenuTarget((current) =>
        current && nextFolders.some((f) => f.id === current.id)
          ? current
          : null,
      );
      setRenameTarget((current) => {
        if (
          current &&
          !nextFolders.some(
            (f) =>
              f.id === current.id &&
              (f.archived_at !== null) === current.archived,
          )
        ) {
          dirty.current = false;
          return null;
        }
        return current;
      });
      const visibleDetail = missingFolder || incompatible ? null : nextDetail;
      setItems(syncCardTitle(nextItems.items, visibleDetail));
      setLoadedPage({ folderId, archived, offset });
      setHasMore(nextItems.hasMore);
      setDetail(visibleDetail);
      if (missingFolder || incompatible) {
        const next = {
          ...route,
          ...(missingFolder ? { folderId: "", offset: 0 } : {}),
          selected: "",
        };
        window.history?.replaceState(null, "", routeUrl(next));
        setRoute(next);
        setEditor((current) => {
          if (current && current !== "new") {
            dirty.current = false;
            return null;
          }
          return current;
        });
        setNotice(
          missingFolder
            ? "Folder removed; showing all items."
            : "That item is no longer available in this view.",
        );
      }
      return visibleDetail;
    } catch (cause) {
      if (mounted.current && sequence.current === token)
        setError(cause instanceof Error ? cause.message : "Refresh failed");
    } finally {
      if (mounted.current && sequence.current === token) {
        refreshInFlight.current = false;
        setLoading(false);
      }
    }
  }, [folderId, archived, offset, selected]);
  useEffect(() => {
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [refresh]);
  const articlePending = detail?.articlePending === true && detail.id === selected;
  useLayoutEffect(() => {
    if (!articlePending) {
      articlePollWindow.current = null;
      return;
    }
    if (articlePollWindow.current?.id !== selected)
      articlePollWindow.current = { id: selected, until: Date.now() + articlePollDuration };
    const { until } = articlePollWindow.current;
    if (editor || busy || loading || until <= Date.now()) return;

    // Poll only the selected detail, without interrupting the reader or drafts.
    // Pausing for a workspace refresh, edit or mutation does not reset the budget.
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const expiry = window.setTimeout(stop, until - Date.now());
    function stop() {
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(expiry);
    }
    function schedule() {
      if (!signal.aborted && Date.now() + articlePollInterval < until)
        timer = window.setTimeout(poll, articlePollInterval);
    }
    async function poll() {
      const token = sequence.current;
      const current = () => !signal.aborted && mounted.current && sequence.current === token &&
        !mutationInFlight.current && !refreshInFlight.current;
      try {
        if (!current()) return;
        const latest = await request<Item>(`/items/${encodeURIComponent(selected)}`, "GET", undefined, signal);
        if (!current()) return;
        if (latest.id !== selected || (latest.archived_at !== null) !== archived ||
            (folderId && !latest.folderIds.includes(folderId))) {
          stop();
          void refresh(); // Apply the regular missing/incompatible selection handling.
          return;
        }
        setDetail((item) => item?.id === selected ? latest : item);
        setItems((items) => syncCardTitle(items, latest));
        if (!latest.articlePending) stop();
      } catch (cause) {
        if (current() && cause instanceof ApiResponseError && cause.status === 404) {
          stop();
          void refresh();
        }
      } finally {
        schedule();
      }
    }
    schedule();
    return stop;
  }, [articlePending, selected, folderId, archived, editor, busy, loading, refresh]);
  useEffect(() => {
    const onFocus = () => {
      if (!editor && !busy && !mutationInFlight.current) void refresh();
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (!document.hidden) onFocus();
    }, 30000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [refresh, editor, busy]);
  useEffect(() => {
    const pop = () => {
      if (busy || mutationInFlight.current || !discard()) {
        window.history?.pushState(null, "", routeUrl(route));
        return;
      }
      dirty.current = false;
      setEditor(null);
      setFolderAction(null);
      setRenameTarget(null);
      setMenuTarget(null);
      setFeedTarget(null);
      const next = readRoute();
      if (
        next.selected !== selected ||
        next.folderId !== folderId ||
        next.archived !== archived
      )
        setDetail(null);
      setRoute(next);
      setSidebarOpen(false);
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (dirty.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("popstate", pop);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener("popstate", pop);
      window.removeEventListener("beforeunload", unload);
    };
  }, [route, busy]);
  useEffect(() => {
    if (detail && !editor && readerRef.current) {
      readerRef.current.scrollTop = 0;
      readerRef.current.focus({ preventScroll: true });
    }
  }, [detail?.id]);
  useEffect(() => {
    if (sidebarOpen)
      document.querySelector<HTMLElement>(".folder-link")?.focus();
  }, [sidebarOpen]);
  async function withMutation(action: () => Promise<void>) {
    if (!mounted.current || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } finally {
      mutationInFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function mutate<T>(action: () => Promise<T>, after?: (result: T) => void) {
    return withMutation(async () => {
      try {
        const result = await action();
        if (!mounted.current) return;
        setNotice("Saved.");
        await refresh();
        if (mounted.current) after?.(result);
      } catch (cause) {
        if (mounted.current) setError(cause instanceof Error ? cause.message : "Save failed");
      }
    });
  }
  function refreshArticle() {
    if (editor || loading || refreshInFlight.current || !detail || detail.id !== selected ||
        detail.type !== "url" || !detail.content || !detail.articleRevision || detail.articlePending) return;
    const { id, content: url, articleRevision: ifRevision, title: observedTitle, article_text: observedBody } = detail;
    const canonicalUrl = safeLink(url);
    if (!canonicalUrl) return;
    const placeholder = canonicalUrl.slice(0, 500);
    const changed = "This link changed. Review it and choose Refresh article to try again.";
    void withMutation(async () => {
      setRefreshingArticle(true);
      try {
        const result = await request<LinkArticleResult>("/link-article", "POST", { url });
        if (!mounted.current) return;
        const foundTitle = result.title?.trim().slice(0, 500);
        const usableTitle = foundTitle && foundTitle !== placeholder ? foundTitle : undefined;
        const usableBody = result.article_text?.trim() ? result.article_text : undefined;
        const { articleToken, articleHtmlHash } = result;
        const sameHtml = Boolean(articleToken && articleHtmlHash && articleHtmlHash === detail.articleHtmlHash);
        let title = usableTitle === observedTitle ? undefined : usableTitle;
        let article_text = usableBody === observedBody && (!articleToken || sameHtml) ? undefined : usableBody;
        let kept = "";
        const confirmTitle = title && observedTitle?.trim() &&
          observedTitle !== placeholder && safeLink(observedTitle) !== canonicalUrl;
        const confirmBody = article_text && detail.articleHasHtml && !sameHtml;
        const replacement = articleToken ? "a new formatted copy" : "plain text";
        if (confirmTitle && confirmBody) {
          if (!window.confirm(`Replace the saved title with “${title}” and the formatted article with ${replacement}?`)) {
            title = article_text = undefined;
            kept = "Kept the saved title and formatted article.";
          }
        } else if (confirmTitle) {
          const bodyNote = !article_text ? "" : articleToken
            ? " A formatted copy will be saved either way." : " The article text will update either way.";
          if (!window.confirm(`Replace the saved title with “${title}”?${bodyNote}`)) {
            title = undefined;
            kept = "Kept the saved title.";
          }
        } else if (confirmBody) {
          const titleNote = title ? " The title will update either way." : "";
          if (!window.confirm(`Replace the formatted article with ${replacement}?${titleNote}`)) {
            article_text = undefined;
            kept = "Kept the formatted article.";
          }
        }
        if (!mounted.current) return;
        if (!title && !article_text) {
          // Without a conditional PATCH, reload to catch a concurrent change to the snapshot.
          const latest = await refresh();
          if (!mounted.current || !latest) return; // Reload handles errors and removed selections.
          const unchanged = usableBody ? "Article already up to date." : usableTitle
            ? "Title already up to date. No article text found."
            : "No title or article text found. Kept the saved copy.";
          setNotice(latest.articleRevision !== ifRevision ? changed : kept || unchanged);
          return;
        }
        try {
          await request(`/items/${encodeURIComponent(id)}/article`, "PATCH", {
            ifRevision,
            ...(title ? { title } : {}),
            ...(article_text ? { article_text, ...(articleToken ? { articleToken } : {}) } : {}),
          });
        } catch (cause) {
          if (!(cause instanceof ApiResponseError) || (cause.status !== 404 && cause.status !== 409)) throw cause;
          if (!mounted.current) return;
          const latest = await refresh();
          if (mounted.current && latest) setNotice(latest.articleRevision !== ifRevision ? changed : cause.message);
          return;
        }
        if (!mounted.current) return;
        const latest = await refresh();
        if (mounted.current && latest) {
          const updated = article_text ? title ? "Title and article updated." : "Article updated." : "Title updated.";
          const note = kept || (!usableBody ? "No article text found." : "");
          setNotice(note ? `${updated} ${note}` : updated);
        }
      } catch (cause) {
        if (!mounted.current) return;
        const message = cause instanceof Error ? ` ${cause.message}` : "";
        setNotice(`Couldn't refresh the article.${message} Try again.`);
      } finally {
        if (mounted.current) setRefreshingArticle(false);
      }
    });
  }
  function closeReader() {
    if (busy || mutationInFlight.current || !discard()) return;
    dirty.current = false;
    setEditor(null);
    setFolderAction(null);
    setRenameTarget(null);
    setMenuTarget(null);
    setDetail(null);
    writeRoute({ ...route, selected: "" });
    const target =
      [
        ...(document.querySelectorAll?.<HTMLButtonElement>("[data-item-id]") ??
          []),
      ].find((button) => button.dataset.itemId === selected) ??
      lastItemButton.current;
    window.setTimeout?.(() => target?.focus({ preventScroll: true }), 0);
  }
  function cancelEditor() {
    if (busy || !discard()) return;
    dirty.current = false;
    setEditor(null);
    window.setTimeout?.(() => {
      const target = selected
        ? document.querySelector<HTMLElement>('[aria-label="Edit item"]')
        : editorReturnFocus.current;
      target?.focus();
    }, 0);
  }
  function startNew() {
    if (busy || mutationInFlight.current || !discard()) return;
    editorReturnFocus.current = document.activeElement as HTMLElement;
    dirty.current = false;
    setFolderAction(null);
    setRenameTarget(null);
    setMenuTarget(null);
    setEditor("new");
    setDetail(null);
    writeRoute({ ...route, selected: "" });
  }
  function openFolderForm(next: "new" | null, trigger?: HTMLElement) {
    if (busy || creatingFolder.current || !discard()) return;
    if (next) newFolderTrigger.current = trigger ?? null;
    dirty.current = false;
    setError("");
    setEditor(null);
    setRenameTarget(null);
    setMenuTarget(null);
    setFeedTarget(null);
    setFolderAction(next);
  }
  function changeLayout(next: "list" | "grid") {
    if (layout === next) return;
    if (activeFolder)
      void mutate(() =>
        request(`/folders/${encodeURIComponent(activeFolder.id)}`, "PATCH", {
          layout: next,
        }),
      );
    else {
      setAllLayout(next);
    }
  }
  const readerOpen = !!selected || !!editor;
  return (
    <div
      className="shell"
      onKeyDown={(e) => {
        if (
          e.key === "Tab" &&
          sidebarOpen &&
          !renameTarget &&
          !folderAction &&
          !menuTarget &&
          !feedTarget
        ) {
          const controls = [
            ...(document.querySelectorAll<HTMLElement>(
              ".sidebar button:not(:disabled), .sidebar input:not(:disabled)",
            ) ?? []),
          ];
          const first = controls[0],
            last = controls.at(-1);
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
          return;
        }
        if (e.key !== "Escape") return;
        if (sidebarOpen) {
          setSidebarOpen(false);
          folderButton.current?.focus();
        } else if (folderAction) {
          openFolderForm(null);
          folderButton.current?.focus();
        } else if (editor) cancelEditor();
        else if (readerOpen) closeReader();
      }}
    >
      <AppHeader
        sidebarOpen={sidebarOpen}
        folderButton={folderButton}
        archived={archived}
        busy={busy}
        loading={loading}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        onRefresh={() => void refresh()}
        onNew={startNew}
        onLogout={() => {
          if (busy || mutationInFlight.current || !discard()) return;
          dirty.current = false;
          onLogout();
        }}
      />
      <div className="feedback px-4" role="status" aria-live="polite">
        {(busy || loading) && <Spinner />}
        {busy
          ? (refreshingArticle ? "Fetching article…" : "Saving…")
          : loading
            ? items.length
              ? "Refreshing…"
              : "Loading…"
            : notice}
        {undo && (
          <Button
            disabled={busy}
            onClick={() =>
              void mutate(
                () =>
                  request(`/items/${encodeURIComponent(undo.id)}`, "PATCH", {
                    archived: undo.archived,
                  }),
                () => {
                  setUndo(null);
                },
              )
            }
          >
            Undo
          </Button>
        )}
      </div>
      {error && !renameTarget && !folderAction && (
        <div role="alert" className="error px-4">
          {error}{" "}
          <Button disabled={loading || busy} onClick={async () => {
            const latest = await refresh();
            if (latest?.type === "url" && editedItem?.id === latest.id) {
              // ItemEditor keeps its original inputs and dirty-field baseline.
              // The next Save must confirm removal of this newly observed copy.
              setEditor(current => current === editedItem ? latest : current);
            }
          }}>
            Retry
          </Button>
        </div>
      )}
      <div className={`workspace ${readerOpen ? "reader-open" : ""}`}>
        {sidebarOpen && (
          <Button
            className="sidebar-shade"
            aria-label="Close folders"
            onClick={() => {
              setSidebarOpen(false);
              folderButton.current?.focus();
            }}
          />
        )}
        <FolderSidebar
          menuId={menuTarget?.id}
          sidebarOpen={sidebarOpen}
          folders={folders}
          selected={folderId}
          archived={archived}
          busy={busy}
          onClose={() => {
            setSidebarOpen(false);
            folderButton.current?.focus();
          }}
          onMenu={(id, trigger, point) => {
            if (busy) return;
            const box = trigger.getBoundingClientRect();
            setMenuTarget({
              id,
              trigger,
              x: point?.x ?? box.left,
              y: point?.y ?? box.bottom,
            });
          }}
          onSelect={(id) => navigate({ folderId: id, offset: 0, selected: "" })}
          onNew={(trigger) => openFolderForm("new", trigger)}
          onArchive={(archived) => navigate({ archived, selected: "", offset: 0 })}
        />
        <ItemCollection
          folderName={activeFolder?.name}
          folderId={folderId}
          archived={archived}
          selected={selected}
          offset={offset}
          items={items}
          loadedPage={loadedPage}
          hasMore={hasMore}
          loading={loading}
          busy={busy}
          layout={layout}
          onLayout={changeLayout}
          onUnarchive={() =>
            navigate({ archived: false, selected: "", offset: 0 })
          }
          onNew={startNew}
          onSelect={(id) => {
            if (busy) return;
            lastItemButton.current =
              [
                ...(document.querySelectorAll?.<HTMLButtonElement>(
                  "[data-item-id]",
                ) ?? []),
              ].find((button) => button.dataset.itemId === id) ?? null;
            navigate({ selected: id });
          }}
          onPage={(offset) => navigate({ offset, selected: "" })}
        />
        <ReaderPane
          readerRef={readerRef}
          readerOpen={readerOpen}
          selected={selected}
          editor={editor}
          detail={editedItem ?? detail}
          busy={busy}
          loading={loading}
          folders={folders}
          membershipCount={membershipCount}
          onClose={closeReader}
          onDirty={(value) => {
            dirty.current = value;
          }}
          onCancel={cancelEditor}
          onSave={(data, image) => {
            if (!mounted.current || mutationInFlight.current) return;
            if (editor === "edit" && !Object.keys(data).length) {
              dirty.current = false;
              setEditor(null);
              return;
            }
            let ifArticleRevision: string | undefined;
            if (editedItem?.type === "url" && data.content !== undefined &&
                (editedItem.article_text || editedItem.articleHasHtml || editedItem.articleHasRecipe)) {
              const nextUrl = safeLink(data.content)?.split("#", 1)[0];
              if (nextUrl && nextUrl !== safeLink(editedItem.content)?.split("#", 1)[0]) {
                const recipe = editedItem.articleHasRecipe ? " and recipe" : "";
                const preview = (editedItem.article_text || editedItem.title || editedItem.content || "").slice(0, 180);
                if (!window.confirm(`Change the URL and remove the saved article${recipe} from this link?\n\n${preview}`)) return;
                ifArticleRevision = editedItem.articleRevision;
              }
            }
            void mutate(
              async () => {
                if (editor === "new" && image) {
                  await uploadImage(image);
                  return request<{ id: string }>(`/media/uploads/${encodeURIComponent(image.id)}/finalize`, "POST", {
                    title: data.title || null, ...(folderId ? { folderId } : {}),
                  });
                }
                if (editor === "new" && data.type === "url")
                  data = { ...data, title: (safeLink(data.content) ?? data.content).slice(0, 500) };
                return request<{ id: string }>(
                  editor === "new"
                    ? "/items"
                    : `/items/${encodeURIComponent(selected)}`,
                  editor === "new" ? "POST" : "PATCH",
                  {
                    ...data,
                    ...(ifArticleRevision ? { ifArticleRevision } : {}),
                    ...(editor === "new" && folderId ? { folderId } : {}),
                  },
                );
              },
              (result) => {
                if (!result) return;
                dirty.current = false;
                setEditor(null);
                writeRoute({
                  ...route,
                  selected: result.id,
                  offset: editor === "new" ? 0 : offset,
                });
              },
            );
          }}
          onRefreshArticle={refreshArticle}
          onEdit={() => {
            if (!detail || busy || mutationInFlight.current || !discard()) return;
            dirty.current = false;
            setFolderAction(null);
            setRenameTarget(null);
            setMenuTarget(null);
            setEditor(detail);
          }}
          onArchive={() => {
            if (!detail) return;
            const index = items.findIndex((i) => i.id === detail.id);
            const next = items[index + 1] ?? items[index - 1];
            void mutate(
              () =>
                request(`/items/${encodeURIComponent(detail.id)}`, "PATCH", {
                  archived: detail.archived_at === null,
                }),
              () => {
                setUndo({
                  id: detail.id,
                  archived: detail.archived_at !== null,
                });
                writeRoute({
                  ...route,
                  selected: next?.id ?? "",
                });
                setNotice(
                  detail.archived_at === null
                    ? "Item archived."
                    : "Item restored.",
                );
              },
            );
          }}
          onMembership={(id, present) => {
            if (!detail) return;
            void mutate(() =>
              request(
                `/items/${encodeURIComponent(detail.id)}/folders/${encodeURIComponent(id)}`,
                "PUT",
                { present },
              ),
            );
          }}
        />
      </div>
      {folderAction === "new" && (
        <FolderDialog
          key="new"
          name={null}
          busy={busy}
          error={error}
          returnFocus={newFolderTrigger.current}
          onCancel={() => openFolderForm(null)}
          onDirty={(value) => { dirty.current = value; }}
          onSave={(name) => {
            if (busy || creatingFolder.current || name === null) return;
            creatingFolder.current = true;
            void mutate(
              () => request<{ id: string }>("/folders", "POST", { name }),
              (result) => {
                dirty.current = false;
                setFolderAction(null);
                setSidebarOpen(false);
                setEditor(null);
                setDetail(null);
                writeRoute({ ...route, folderId: result.id, selected: "", offset: 0 });
              },
            ).finally(() => { creatingFolder.current = false; });
          }}
        />
      )}
      {menuTarget && menuFolder && (
        <FolderMenu
          target={menuTarget}
          folder={menuFolder}
          busy={busy}
          onClose={closeMenu}
          onFeed={() => {
            if (busy || menuFolder.archived_at !== null) return;
            // Viewing a URL is not consent to discard any underlying draft.
            setFeedTarget({ id: menuFolder.id, trigger: menuTarget.trigger });
            setMenuTarget(null);
          }}
          onRename={() => {
            if (busy || !discard()) return;
            dirty.current = false;
            setEditor(null);
            setFolderAction(null);
            setRenameTarget({
              id: menuFolder.id,
              name: menuFolder.name,
              archived: menuFolder.archived_at !== null,
              trigger: menuTarget.trigger,
            });
            setMenuTarget(null);
          }}
          onArchive={() => {
            if (busy || !discard()) return;
            // A discarded editor must not remain mounted with a stale dirty flag.
            dirty.current = false;
            setEditor(null);
            setFolderAction(null);
            closeMenu();
            void mutate(() =>
              request(
                `/folders/${encodeURIComponent(menuFolder.id)}`,
                "PATCH",
                {
                  archived: menuFolder.archived_at === null,
                },
              ),
            );
          }}
        />
      )}
      {feedTarget && feedFolder && (
        <FolderFeedDialog
          key={feedTarget.id}
          id={feedFolder.id}
          name={feedFolder.name}
          returnFocus={feedTarget.trigger}
          onClose={() => setFeedTarget(null)}
        />
      )}
      {renameTarget && (
        <FolderDialog
          key={renameTarget.id}
          name={renameTarget.name}
          busy={busy}
          error={error}
          returnFocus={renameTarget.trigger}
          onCancel={closeRename}
          onDirty={(value) => {
            dirty.current = value;
          }}
          onSave={(name) => {
            if (
              busy ||
              !folders.some(
                (f) =>
                  f.id === renameTarget.id &&
                  (f.archived_at !== null) === renameTarget.archived,
              )
            )
              return;
            if (name === null) {
              dirty.current = false;
              setRenameTarget(null);
              return;
            }
            void mutate(
              () =>
                request(
                  `/folders/${encodeURIComponent(renameTarget.id)}`,
                  "PATCH",
                  { name },
                ),
              () => {
                dirty.current = false;
                setRenameTarget(null);
              },
            );
          }}
        />
      )}
    </div>
  );
}
