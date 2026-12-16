import React from "react";
import { Checkbox } from "@base-ui/react/checkbox";
import { Collapsible } from "@base-ui/react/collapsible";
import { IconCheck, IconChevronRight } from "@tabler/icons-react";
import type { WebFolder, WebItem } from "../../src/contracts.js";
import { ItemEditor, ItemReader, safeLink } from "../items.js";
import { Icon } from "./Icon.js";
import { Button } from "./controls.js";

type RefreshTitle = (archiveFallback: boolean, setMissed: (missed: boolean) => void) => void;

type TitleLookup = { archives: boolean; label: string } | null;

function LinkTitleRefresh({ busy, url, title, titleLookup, onRefresh }: {
  busy: boolean;
  url: string;
  title: string | null;
  titleLookup: TitleLookup;
  onRefresh: RefreshTitle;
}) {
  const [missedFor, setMissedFor] = React.useState<{ url: string; title: string | null } | null>(null);
  const missed = missedFor?.url === url && missedFor.title === title;
  if (missedFor && !missed) setMissedFor(null);
  const refreshButton = React.useRef<HTMLButtonElement>(null);
  const retryButton = React.useRef<HTMLButtonElement>(null);
  const helpId = React.useId();
  function setMissed(value: boolean) {
    if (!value && retryButton.current === document.activeElement)
      refreshButton.current?.focus({ preventScroll: true });
    setMissedFor(value ? { url, title } : null);
  }
  return <>
    <Button ref={refreshButton} className="link-title-action" disabled={busy} focusableWhenDisabled
      onClick={() => onRefresh(false, setMissed)}>
      {titleLookup && !titleLookup.archives ? titleLookup.label : "Refresh title"}
    </Button>
    {missed && !url.split("#")[0].includes("?") && (
      <div className="w-full">
        <p className="field-help" id={helpId}>
          Retrying may share this URL with the Wayback Machine and archive.is. Fragments are not shared. Avoid using archives for sensitive paths.
        </p>
        <Button ref={retryButton} className="link-title-action" disabled={busy} focusableWhenDisabled
          aria-describedby={helpId} onClick={() => onRefresh(true, setMissed)}>
          {titleLookup?.archives ? titleLookup.label : "Retry with archives"}
        </Button>
      </div>
    )}
  </>;
}

/** Persistent and unkeyed: retain the editor's ancestor types and child slot. */
export function ReaderPane({
  readerRef,
  readerOpen,
  selected,
  editor,
  detail,
  busy,
  loading,
  folders,
  membershipCount,
  titleLookup,
  onClose,
  onDirty,
  onCancel,
  onSave,
  onRefreshTitle,
  onEdit,
  onArchive,
  onMembership,
}: {
  readerRef: React.Ref<HTMLElement>;
  readerOpen: boolean;
  selected: string;
  editor: "new" | "edit" | null;
  detail: WebItem | null;
  busy: boolean;
  loading: boolean;
  folders: WebFolder[];
  membershipCount: number;
  titleLookup: TitleLookup;
  onClose: () => void;
  onDirty: (dirty: boolean) => void;
  onCancel: () => void;
  onSave: React.ComponentProps<typeof ItemEditor>["onSave"];
  onRefreshTitle: RefreshTitle;
  onEdit: () => void;
  onArchive: () => void;
  onMembership: (id: string, present: boolean) => void;
}) {
  return (
    <section
      className="reader"
      aria-label="Selected item"
      tabIndex={-1}
      ref={readerRef}
    >
      {readerOpen && (
        <Button className="back-button mb-3" disabled={busy} onClick={onClose}>
          <Icon name="back" />
          Back to collection
        </Button>
      )}
      {editor ? (
        <ItemEditor
          key={editor === "new" ? "new" : selected}
          item={editor === "edit" ? detail : null}
          busy={busy}
          titleLookupLabel={titleLookup?.label}
          onDirty={onDirty}
          onCancel={onCancel}
          onSave={onSave}
        />
      ) : detail ? (
        <div className="reader-content">
          <p className="eyebrow">
            {detail.type === "url"
              ? "Saved link"
              : detail.type === "text"
                ? "Note"
                : detail.image ? "Saved image" : "On your device"}
          </p>
          <ItemReader
            item={detail}
            actions={
              !detail.mediaUnavailable && (
                <div className="actions my-3">
                  <Button
                    aria-label="Edit item"
                    disabled={busy}
                    onClick={onEdit}
                  >
                    Edit item
                  </Button>
                  <Button disabled={busy} onClick={onArchive}>
                    {detail.archived_at === null
                      ? "Archive item"
                      : "Unarchive item"}
                  </Button>
                  {detail.type === "url" && detail.content && safeLink(detail.content) && (
                    <LinkTitleRefresh
                      key={detail.id}
                      busy={busy}
                      url={detail.content}
                      title={detail.title}
                      titleLookup={titleLookup}
                      onRefresh={onRefreshTitle}
                    />
                  )}
                </div>
              )
            }
          />
          {!detail.mediaUnavailable && (
            <>
              <Collapsible.Root className="organise">
                <Collapsible.Trigger className="organise-trigger">
                  <IconChevronRight size={14} aria-hidden="true" />
                  <span className="sr-only">Folder membership: </span>
                  Organise ·{" "}
                  {membershipCount === 0
                    ? "No folders"
                    : `${membershipCount} ${membershipCount === 1 ? "folder" : "folders"}`}
                </Collapsible.Trigger>
                <Collapsible.Panel keepMounted>
                <fieldset disabled={busy}>
                  <legend className="sr-only">Folder membership</legend>
                  {folders.map((f) => (
                    <label className="check" key={f.id}>
                      <Checkbox.Root className="membership-checkbox" disabled={busy}
                        checked={detail.folderIds.includes(f.id)}
                        onCheckedChange={(checked) => onMembership(f.id, checked)}>
                        <Checkbox.Indicator><IconCheck size={14} aria-hidden="true" /></Checkbox.Indicator>
                      </Checkbox.Root>
                      {f.name}
                      {f.archived_at !== null ? " (archived)" : ""}
                    </label>
                  ))}
                  {!folders.length && (
                    <p>Create a folder to organize this item.</p>
                  )}
                </fieldset>
                </Collapsible.Panel>
              </Collapsible.Root>
            </>
          )}
        </div>
      ) : (
        <div className="reader-placeholder">
          <Icon name="text" />
          <h2>{selected && loading ? "Loading item…" : "No item selected"}</h2>
          <p>Choose an item to read it.</p>
        </div>
      )}
    </section>
  );
}
