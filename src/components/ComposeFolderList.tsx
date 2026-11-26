import { requireNativeView, requireOptionalNativeModule } from "expo";
import React, { useMemo } from "react";
import { Platform, type NativeSyntheticEvent, type ViewProps } from "react-native";
import type { FolderLayout, StashItem } from "../types";

const MODULE_NAME = "StashComposeFolderList";

type FolderRow = {
  id: string;
  title: string;
  subtitle: string;
  thumbnailUri: string | null;
};

type NativeProps = ViewProps & {
  rows: FolderRow[];
  mode: FolderLayout;
  folderName: string;
  refreshing: boolean;
  scrollToTopRequest: number;
  onItemClick: (event: NativeSyntheticEvent<{ id: string }>) => void;
  onItemLongPress: (event: NativeSyntheticEvent<{ id: string }>) => void;
  onRefresh: () => void;
};

// A self-contained debug APK can have __DEV__ === false. The native debug
// variant alone publishes enabled=true, and only with the Gradle opt-in.
const NativeList = Platform.OS === "android" &&
  requireOptionalNativeModule<{ enabled: boolean }>(MODULE_NAME)?.enabled === true
  ? requireNativeView<NativeProps>(MODULE_NAME)
  : null;

export const COMPOSE_FOLDER_LIST_ENABLED = NativeList !== null;

const MAX_TITLE_LENGTH = 320;

function itemLabel(item: StashItem): string {
  switch (item.type) {
    case "url":
      try {
        return new URL(item.uri).hostname.replace(/^www\./, "") || "Saved link";
      } catch {
        return "Saved link";
      }
    case "image": return "Image";
    case "file": return "File";
    case "text": return "Saved text";
  }
}

function toRows(items: StashItem[]): FolderRow[] {
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
  return items.map((item) => {
    const label = itemLabel(item);
    const title = item.title?.trim() || (item.type === "text" ? item.uri.slice(0, MAX_TITLE_LENGTH).trim() : "") || label;
    const day = Number.isFinite(item.created_at) && Math.abs(item.created_at) <= 8.64e15 ? date.format(item.created_at) : null;
    return {
      id: item.id,
      title: title.slice(0, MAX_TITLE_LENGTH),
      subtitle: [title !== label ? label : null, day].filter(Boolean).join(" · "),
      thumbnailUri: (item.type === "image" || item.type === "url") && item.thumbnail_path?.startsWith("file:///")
        ? item.thumbnail_path : null,
    };
  });
}

type Props = Pick<NativeProps, "mode" | "folderName" | "refreshing" | "scrollToTopRequest" | "onRefresh"> & {
  items: StashItem[];
  onOpenItem: (id: string) => void;
  onItemOptions: (id: string) => void;
};

export default function ComposeFolderList({ items, onOpenItem, onItemOptions, ...props }: Props) {
  const rows = useMemo(() => toRows(items), [items]);
  if (!NativeList) return null;
  return (
    <NativeList
      style={{ flex: 1 }}
      {...props}
      rows={rows}
      onItemClick={({ nativeEvent: { id } }) => onOpenItem(id)}
      onItemLongPress={({ nativeEvent: { id } }) => onItemOptions(id)}
    />
  );
}
