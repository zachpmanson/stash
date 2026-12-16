import { Input } from "@base-ui/react/input";
import { Select } from "@base-ui/react/select";
import { Field } from "@base-ui/react/field";
import { IconChevronDown, IconCheck } from "@tabler/icons-react";
import { Button } from "./components/controls.js";
import React, { useId, useState, useRef } from "react";
import { uploadImage, type ImageUpload } from "./media.js";
export { uploadImage };

import type { WebItem as Item } from "../src/contracts.js";
export class ApiResponseError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiResponseError";
  }
}
export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers:
      method === "GET"
        ? {}
        : { "Content-Type": "application/json", "X-Stash-Request": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    if (response.status === 401)
      throw new Error(
        "Authentication required. Reopen this page through the authenticated Stash address.",
      );
    const data = await response.json().catch(() => null);
    throw new ApiResponseError(
      response.status,
      typeof data?.error === "string"
        ? data.error
        : "Could not reach Stash. Check your connection and retry.",
    );
  }
  return response.json();
}
export function safeLink(value: string | null): string | null {
  try {
    const url = new URL(value ?? "");
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
export function PrivateImage({ url, alt, className }: { url: string; alt: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return failed ? <span role="status">Image unavailable. <Button type="button" onClick={() => { setAttempt(n => n + 1); setFailed(false); }}>Retry image</Button></span> :
    <img key={`${url}:${attempt}`} src={url} alt={alt} className={className} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}
export function ItemReader({
  item,
  actions,
}: {
  item: Item;
  actions?: React.ReactNode;
}) {
  const linkHintId = useId();
  const href = item.type === "url" ? safeLink(item.content) : null;
  return (
    <>
      <h2>
        {item.title ||
          (item.type === "url"
            ? "Link"
            : item.type === "text"
              ? "Text"
              : "Media")}
      </h2>
      {actions}
      {item.image?.state === "available" ? (
        <PrivateImage key={item.id} url={item.image.previewUrl} alt={item.title || "Saved image"} className="reader-image" />
      ) : item.image?.state === "pending" ? <p role="status">Image bytes pending. Connect the device with the original and check Settings → Sync for transfer/retry status.</p> : item.mediaUnavailable ? (
        <p>
          Media unavailable on the web. Open this item on a device that has the
          file.
        </p>
      ) : (
        <>
          {item.type === "url" ? (
            href ? (
              <p>
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-describedby={linkHintId}
                >
                  {href}
                </a>
                <span id={linkHintId} className="external-link-hint">
                  Opens in a new tab
                </span>
              </p>
            ) : (
              <p>This link is unavailable or unsafe to open.</p>
            )
          ) : (
            <p className="plaintext">{item.content}</p>
          )}
          {item.description && <p className="plaintext">{item.description}</p>}
          {item.article_text && (
            <section aria-label="Saved article">
              <h3>Saved article</h3>
              <p className="plaintext">{item.article_text}</p>
            </section>
          )}
        </>
      )}
    </>
  );
}
const itemTypes = { text: "Text", url: "Link", image: "Image" };

export function ItemEditor({
  item,
  busy,
  titleLookupLabel,
  onSave,
  onCancel,
  onDirty,
}: {
  item: Item | null;
  busy: boolean;
  titleLookupLabel?: string;
  onSave: (data: Record<string, string>, image?: ImageUpload, archiveFallback?: boolean) => void;
  onCancel: () => void;
  onDirty?: (dirty: boolean) => void;
}) {
  const contentHelpId = useId();
  const contentId = useId();
  const fileId = useId();
  const archiveHelpId = useId();
  const [newType, setNewType] = useState("text");
  const isLink = (item?.type ?? newType) === "url";
  const newLink = !item && isLink;
  const contentDraft = useRef(item?.content ?? "");
  const [file, setFile] = useState<File | null>(null);
  const uploadId = useRef<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [imageError, setImageError] = useState("");
  const fields = item?.type === "image" ? ["title"] as const : ["title", "content"] as const;
  function chooseFile(files: FileList | File[]) {
    if (busy) return;
    if (files.length !== 1 || !files[0].size || files[0].size > 20 * 1024 * 1024) {
      setImageError("Choose one JPEG, PNG or still WebP image up to 20 MiB."); return;
    }
    setFile(files[0]); uploadId.current = crypto.randomUUID(); setImageError(""); setProgress(0); onDirty?.(true);
  }
  // Freeze the editor's observed baseline; refreshes must not turn untouched
  // fields into writes that overwrite concurrent edits from another device.
  const [initial] = useState(() =>
    item ? { title: item.title ?? "", content: item.content ?? "" } : null,
  );
  return (
    <form
      onDragOver={event => { if (!item && newType === "image") event.preventDefault(); }}
      onDrop={event => { if (!item && newType === "image") { event.preventDefault(); chooseFile(event.dataTransfer.files); } }}
      onPaste={event => { if (!item && newType === "image" && event.clipboardData.files.length) { event.preventDefault(); chooseFile(event.clipboardData.files); } }}
      onChange={(event) => {
        const values = new FormData(event.currentTarget);
        onDirty?.(
          !initial ||
            fields.some(
              (key) => values.get(key) !== initial[key as keyof typeof initial],
            ),
        );
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const values = new FormData(event.currentTarget);
        const changes = Object.fromEntries(values) as Record<string, string>;
        if (!item && newType === "image") {
          if (!file || !uploadId.current) { setImageError("Choose, drop or paste an image first."); return; }
          onSave({ type: "image", title: String(values.get("title") ?? "") }, { file, id: uploadId.current, onProgress: setProgress });
          return;
        }
        if (initial)
          for (const key of ["title", "content"] as const) {
            if (changes[key] === initial[key]) delete changes[key];
          }
        if (newLink) delete changes.title;
        const archiveFallback = newLink && changes.archiveFallback === "on";
        delete changes.archiveFallback;
        onSave(changes, undefined, archiveFallback);
      }}
    >
      <h2>{item ? "Edit item" : "New item"}</h2>
      <fieldset disabled={busy}>
        {!item && (
          <Field.Root className="form-field" disabled={busy}>
            <Field.Label>Type</Field.Label>
            <Select.Root name="type" items={itemTypes} value={newType} disabled={busy}
              onValueChange={value => { if (value) { setNewType(value); onDirty?.(true); } }}>
              <Select.Trigger className="type-select"><Select.Value /><Select.Icon><IconChevronDown size={14} aria-hidden="true" /></Select.Icon></Select.Trigger>
              <Select.Portal>
                <Select.Positioner alignItemWithTrigger={false} sideOffset={4} collisionPadding={8} className="type-select-positioner">
                  <Select.Popup className="type-select-popup">
                    <Select.List>
                      {Object.entries(itemTypes).map(([value, label]) => <Select.Item key={value} value={value} className="type-select-item">
                        <Select.ItemText>{label}</Select.ItemText><Select.ItemIndicator><IconCheck size={14} aria-hidden="true" /></Select.ItemIndicator>
                      </Select.Item>)}
                    </Select.List>
                  </Select.Popup>
                </Select.Positioner>
              </Select.Portal>
            </Select.Root>
          </Field.Root>
        )}
        <Field.Root className="form-field" hidden={newLink} disabled={busy || newLink}>
          <Field.Label>Title (optional)</Field.Label>
          <Input
            name="title"
            disabled={newLink}
            autoFocus
            maxLength={500}
            defaultValue={initial?.title ?? ""}
          />
          <Field.Description className="field-help">Up to 500 characters.</Field.Description>
        </Field.Root>
        {!item && newType === "image" ? <div className="image-drop-zone" tabIndex={0}>
          <Field.Root className="form-field" disabled={busy}>
          <Field.Label htmlFor={fileId}>Image</Field.Label>
          <input id={fileId} type="file" aria-describedby={`${fileId}-help`} accept="image/jpeg,image/png,image/webp" onChange={e => { if (e.target.files) chooseFile(e.target.files); }} />
          <Field.Description id={`${fileId}-help`} className="field-help">Choose, drop or paste one JPEG, PNG or still WebP image. Maximum 20 MiB, 24 megapixels and 12,000 pixels per edge. Animated images, HEIC, AVIF and SVG are not supported; your original is never modified.</Field.Description>
          </Field.Root>
          {file && <p>{file.name} · {Math.ceil(file.size / 1024)} KiB</p>}
          {busy && <p role="status">{progress < 100 ? `Uploading image: ${progress}%` : "Bytes uploaded; validating and saving…"}</p>}
          {imageError && <p role="alert">{imageError}</p>}
        </div> : item?.type === "image" ? null : <Field.Root className="form-field" disabled={busy} validationMode="onBlur">
          <Field.Label htmlFor={contentId}>{newLink ? "URL (required)" : "Content (required)"}</Field.Label>
          {newLink ? <Input
            id={contentId}
            type="url"
            required
            aria-describedby={contentHelpId}
            name="content"
            maxLength={4096}
            placeholder="https://example.com/article"
            defaultValue={contentDraft.current}
            onChange={e => { contentDraft.current = e.target.value; }}
          /> : <textarea
            id={contentId}
            required
            aria-describedby={contentHelpId}
            name="content"
            maxLength={isLink ? 4096 : 48000}
            rows={6}
            defaultValue={contentDraft.current}
            onChange={e => { contentDraft.current = e.target.value; }}
          />}
        <Field.Description id={contentHelpId} className="field-help">
          {newLink ? "Paste a full http:// or https:// address. The page title is fetched when you save; if unavailable, the URL is used." : "Content is required. For links, paste a full http:// or https:// address."}
        </Field.Description>
        {newLink && <><Field.Error className="field-error" match="valueMissing">Enter a URL.</Field.Error><Field.Error className="field-error" match="typeMismatch">Enter a full URL.</Field.Error></>}
        </Field.Root>}
        {newLink && <>
          <label className="check">
            <input type="checkbox" name="archiveFallback" aria-describedby={archiveHelpId} />
            Try existing archived copies for the title
          </label>
          <p id={archiveHelpId} className="field-help">If the original title lookup fails, Stash may share this URL with the Wayback Machine and archive.is. URLs with queries are skipped; fragments are not shared.</p>
        </>}
        <div className="actions">
          <Button type="submit" className="primary">
            {busy ? titleLookupLabel ?? "Saving…" : "Save item"}
          </Button>
          <Button type="button" onClick={() => { if (!busy) onCancel(); }}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
