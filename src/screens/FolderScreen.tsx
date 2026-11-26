import { MaterialIcons } from "@expo/vector-icons";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FlatList } from "react-native";
import ItemGrid from "src/components/ItemGrid";
import ComposeFolderList, { COMPOSE_FOLDER_LIST_ENABLED } from "src/components/ComposeFolderList";
import FolderMap from "src/components/FolderMap";
import AddItemFAB, { AddItemMode } from "src/components/AddItemFAB";
import AddItemModal from "src/components/AddItemModal";
import { showModal } from "src/state/modalState";
import { useScrollTopState } from "src/state/scrollTopState";
import Screen from "../components/Screen";
import TopbarButton from "../components/TopbarButton";
import OverflowMenu from "../components/OverflowMenu";
import { archiveFolder, getFolderById } from "../db/folders";
import { archiveItem, getItemsInFolder } from "../db/items";
import { subscribeStashSyncStatus, type StashSyncStatus } from "../db/syncClient";
import { STASH_SYNC_DEV_TOOLS } from "../utils/syncBuildGate";
import { runUiAction } from "../utils/uiAction";
import { Colors } from "../theme";
import { FolderLayout, StashItem } from "../types";

const EMPTY_ITEMS: StashItem[] = [];
type FolderItems = { folderId: string; items: StashItem[] };

export default function FolderScreen() {
  const {
    id: folderId,
    folderName,
    folderIcon,
  } = useLocalSearchParams<{ id: string; folderName: string; folderIcon?: string }>();
  const router = useRouter();
  const [loadedItems, setLoadedItems] = useState<FolderItems>();
  const items = loadedItems && loadedItems.folderId === folderId ? loadedItems.items : EMPTY_ITEMS;
  const currentItems = useRef<FolderItems | null>(null);
  useLayoutEffect(() => {
    currentItems.current = { folderId, items };
    return () => { currentItems.current = null; };
  }, [folderId, items]);

  const [loadedLayout, setLoadedLayout] = useState<{ folderId: string; layout: FolderLayout }>();
  const layout = loadedLayout && loadedLayout.folderId === folderId ? loadedLayout.layout : "grid";
  const [showMap, setShowMap] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [scrollToTopRequest, setScrollToTopRequest] = useState(0);
  const showCompose = COMPOSE_FOLDER_LIST_ENABLED && !showMap;
  const [addItemMode, setAddItemMode] = useState<AddItemMode | null>(null);
  const [sync, setSync] = useState<StashSyncStatus | null>(null);

  useEffect(() => {
    if (!STASH_SYNC_DEV_TOOLS) return;
    return subscribeStashSyncStatus(setSync);
  }, []);

  // An established account may still be syncing/offline. The feed view alone
  // confirms availability after a full exchange and a validated backend response.
  const showFeed = STASH_SYNC_DEV_TOOLS && !!sync?.account &&
    (sync.phase === "synced" || sync.phase === "syncing" || sync.phase === "error") &&
    !sync.disconnecting && !sync.restartRequired && !sync.authenticationRequired;
  const listRef = useRef<FlatList>(null);
  const setScrollTopHandler = useScrollTopState((s) => s.setHandler);

  const loadItems = useCallback(async () => {
    const data = await getItemsInFolder(folderId);
    if (currentItems.current?.folderId === folderId) setLoadedItems({ folderId, items: data });
  }, [folderId]);

  const hasGpsItems = items.some((i) => i.lat != null && i.lng != null);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      getFolderById(folderId).then((f) => {
        if (active) setLoadedLayout({ folderId, layout: f?.layout ?? "grid" });
      });
      loadItems();
      return () => { active = false; };
    }, [loadItems, folderId]),
  );

  useFocusEffect(
    useCallback(() => {
      setScrollTopHandler(showCompose
        ? () => setScrollToTopRequest((request) => request + 1)
        : () => listRef.current?.scrollToOffset({ offset: 0, animated: true }));
      return () => setScrollTopHandler(null);
    }, [setScrollTopHandler, showCompose]),
  );

  const onRefresh = useCallback(() => runUiAction(async () => {
    setRefreshing(true);
    try {
      await loadItems();
    } finally {
      setRefreshing(false);
    }
  }), [loadItems]);

  // Queued native events and modal actions may outlive the displayed rows.
  const hasItem = useCallback((id: string) => {
    const snapshot = currentItems.current;
    return snapshot !== null && snapshot.folderId === folderId && snapshot.items.some((item) => item.id === id);
  }, [folderId]);

  const handleOpenItem = useCallback((id: string) => {
    if (hasItem(id)) router.push({ pathname: "/item/[id]", params: { id } });
  }, [hasItem, router]);

  const handleLongPress = useCallback(
    (id: string) => {
      if (!hasItem(id)) return;
      showModal({
        title: "Item options",
        buttons: [
          { text: "Cancel", style: "cancel" },
          {
            text: "Move...",
            onPress: () => {
              if (hasItem(id)) router.push({ pathname: "/move-item/[id]", params: { id } });
            },
          },
          {
            text: "Archive",
            style: "destructive",
            onPress: async () => {
              if (!hasItem(id)) return;
              await archiveItem(id);
              await loadItems();
            },
          },
        ],
      });
    },
    [hasItem, router, loadItems],
  );

  const handleEdit = useCallback(() => {
    router.push({
      pathname: "/edit-folder/[id]",
      params: { id: folderId, folderName, folderIcon },
    });
  }, [router, folderId, folderName, folderIcon]);

  const handleArchive = useCallback(() => {
    showModal({
      title: "Archive folder?",
      message: `"${folderName}" will be moved to the archive.`,
      buttons: [
        { text: "Cancel", style: "cancel" },
        {
          text: "Archive",
          style: "destructive",
          onPress: async () => {
            await archiveFolder(folderId);
            router.back();
          },
        },
      ],
    });
  }, [folderId, folderName, router]);

  return (
    <Screen
      title={folderName}
      buttons={
        <>
          {hasGpsItems && (
            <TopbarButton onPress={() => setShowMap((v) => !v)}>
              <MaterialIcons name={showMap ? "grid-view" : "map"} size={20} color={Colors.text} />
            </TopbarButton>
          )}
          <TopbarButton onPress={handleEdit}>
            <MaterialIcons name="edit" size={20} color={Colors.text} />
          </TopbarButton>
          <OverflowMenu
            // Only ephemeral menu state resets when its folder/account changes.
            key={JSON.stringify([folderId, showFeed, sync?.account?.serverUrl, sync?.account?.username])}
            accessibilityLabel="Folder actions"
            items={[
              ...(showFeed ? [{
                title: "Atom feed",
                onPress: () => router.push({ pathname: "/folder-feed/[id]", params: { id: folderId } }),
              }] : []),
              { title: "Archive", destructive: true, onPress: handleArchive },
            ]}
          />
        </>
      }
    >
      {showMap ? (
        <FolderMap items={items} folderName={folderName} />
      ) : showCompose ? (
        <ComposeFolderList
          key={folderId}
          mode={layout}
          items={items}
          folderName={folderName ?? "this folder"}
          onOpenItem={handleOpenItem}
          onItemOptions={handleLongPress}
          onRefresh={onRefresh}
          refreshing={refreshing}
          scrollToTopRequest={scrollToTopRequest}
        />
      ) : (
        <ItemGrid
          ref={listRef}
          items={items}
          onPress={(item) => handleOpenItem(item.id)}
          onLongPress={(item) => handleLongPress(item.id)}
          onRefresh={onRefresh}
          refreshing={refreshing}
          folderName={folderName}
          numColumns={layout === "list" ? 1 : 2}
        />
      )}
      <AddItemFAB onSelect={setAddItemMode} />
      <AddItemModal
        visible={addItemMode !== null}
        mode={addItemMode}
        onClose={() => setAddItemMode(null)}
        initialFolderId={folderId}
        onSaved={loadItems}
      />
    </Screen>
  );
}
