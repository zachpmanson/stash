// Actual native screen composition/hooks, synthetic status/DB/router boundaries.
// Reuse the isolated server's matching React + renderer; no new root dependency.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');
const serverRequire = createRequire(path.resolve(__dirname, '../spikes/crsqlite-expo/server/package.json'));
const React = serverRequire('react');
const { create, act } = serverRequire('react-test-renderer');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const account = { username: 'synthetic-owner', serverUrl: 'https://feeds.example/' };
const active = (phase = 'synced', extra = {}) => ({ phase, account, ...extra });
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

async function harness(t, { initial = { phase: 'stopped' }, dev = false, optIn = false, platform = 'android', edit = false,
  layout = 'grid', composeEnabled, savedItems = [{ id: 'item', lat: 1, lng: 2 }],
} = {}) {
  let status = initial, folderId = 'folder-a', focused = true, subscriptions = 0, unsubscribed = 0, renderer, pendingItems;
  let dbItems = savedItems, dbLayout = layout;
  const nativeCalls = [], itemReads = [];
  const listeners = new Set(), nav = [], requests = [], reads = [], scroll = [], writes = [], modals = [], modules = new Map();
  const PaperMenu = ({ visible, anchor, onDismiss, children }) => React.createElement('PaperMenu', { visible, onDismiss }, anchor, visible ? children : null);
  PaperMenu.Item = props => React.createElement('PaperMenuItem', props, props.title);
  const mocks = {
    react: React,
    expo: {
      requireOptionalNativeModule: name => {
        nativeCalls.push(['module', name]);
        return composeEnabled === undefined ? null : { enabled: composeEnabled };
      },
      requireNativeView: name => { nativeCalls.push(['view', name]); return 'ComposeFolderNativeList'; },
    },
    'react-native': {
      ...Object.fromEntries(['View', 'Text', 'TextInput', 'Pressable', 'ScrollView', 'FlatList'].map(x => [x, x])),
      Platform: { OS: platform, Version: 35 }, StyleSheet: { create: x => x },
      useWindowDimensions: () => ({ width: 360, height: 640 }),
    },
    'expo-router': {
      Stack: { Screen: ({ options }) => React.createElement('StackHeader', { onTitlePress: options?.headerTitle?.().props.onPress }, options?.headerRight?.() ?? null) },
      useLocalSearchParams: () => ({ id: folderId, folderName: 'Synthetic folder', folderIcon: 'F' }),
      useRouter: () => ({ push: route => nav.push(route), back: () => nav.push('back') }),
      useFocusEffect: callback => React.useEffect(() => focused ? callback() : undefined, [callback, focused]),
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0, top: 0 }) },
    '@expo/vector-icons': { MaterialIcons: 'MaterialIcons' },
    '@react-navigation/elements': { PlatformPressable: 'PlatformPressable' },
    'react-native-paper': { Menu: PaperMenu },
    'unicode-segmenter/grapheme': { countGraphemes: x => x.length },
    '../db/folders': {
      getFolderById: async id => { reads.push(id); return { id, layout: dbLayout }; },
      ...Object.fromEntries(['archiveFolder', 'updateFolderName', 'updateFolderIcon', 'updateFolderLayout'].map(x => [x, async (...args) => writes.push([x, ...args])])),
    },
    '../db/items': {
      getItemsInFolder: async id => { itemReads.push(id); return pendingItems ? pendingItems.promise : dbItems; },
      archiveItem: async id => { writes.push(['archiveItem', id]); dbItems = dbItems.filter(item => item.id !== id); },
    },
    'src/state/modalState': { showModal: config => modals.push(config) },
    'src/state/scrollTopState': { useScrollTopState: selector => selector({ setHandler: setScroll }) },
    '../state/scrollTopState': { triggerScrollToTop: () => scroll.at(-1)?.() },
    '../db/syncClient': {
      subscribeStashSyncStatus: fn => {
        subscriptions++; listeners.add(fn); fn(status);
        return () => { unsubscribed++; listeners.delete(fn); };
      },
      requestStashFolderFeed: (id, action, signal) => {
        const d = deferred(); requests.push({ id, action, signal, ...d }); return d.promise;
      },
    },
    'expo-clipboard': { setStringAsync: async () => assert.fail('unexpected clipboard access') },
  };
  function setScroll(value) { scroll.push(value); }
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} }; modules.set(file, module);
    const code = ts.transpileModule(readFileSync(path.resolve(__dirname, '..', file), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
    }).outputText;
    vm.runInNewContext(code, {
      module, exports: module.exports, console, URL, AbortController, __DEV__: dev,
      process: { env: { EXPO_PUBLIC_STASH_SYNC_DEV_TOOLS: optIn ? '1' : undefined } },
      require: spec => {
        if (spec in mocks) return mocks[spec];
        if (spec === '../theme') return load('src/theme/index.ts');
        if (spec === '../utils/syncBuildGate') return load('src/utils/syncBuildGate.ts');
        if (spec === '../utils/uiAction') return load('src/utils/uiAction.ts');
        if (spec === '../state/modalState') return mocks['src/state/modalState'];
        if (spec === '../components/Screen') return load('src/components/Screen.tsx');
        if (spec === 'src/components/ComposeFolderList') return load('src/components/ComposeFolderList.tsx');
        if (spec === '../components/TopbarButton' || spec === './TopbarButton') return load('src/components/TopbarButton.tsx');
        if (spec === '../components/OverflowMenu') return load('src/components/OverflowMenu.tsx');
        if (/components\//.test(spec)) return { __esModule: true, default: spec };
        throw Error(`Unexpected import ${spec} in ${file}`);
      },
    }, { filename: file });
    return module.exports;
  }
  const Folder = load(`src/screens/${edit ? 'EditFolderScreen' : 'FolderScreen'}.tsx`).default;
  const Feed = load('src/screens/FolderFeedScreen.tsx').default;
  const tree = page => React.createElement(page === 'feed' ? Feed : Folder);
  const nativeList = () => renderer.root.findByType('ComposeFolderNativeList');
  await act(async () => { renderer = create(tree()); });
  t.after(async () => { if (renderer) await act(() => { renderer.unmount(); renderer = null; }); });
  const publish = async next => { status = next; await act(async () => { for (const fn of [...listeners]) fn(next); }); };
  const text = () => JSON.stringify(renderer.toJSON());
  const menu = () => renderer.root.findByType('PaperMenu');
  const openMenu = async () => {
    if (!menu().props.visible) {
      const trigger = renderer.root.findByProps({ accessibilityLabel: 'Folder actions', accessibilityRole: 'button' });
      await act(async () => trigger.props.onPress());
    }
  };
  const links = () => renderer.root.findAllByType('PaperMenuItem').filter(x => x.props.title === 'Atom feed');
  const select = async title => { await openMenu(); const entry = renderer.root.findAllByType('PaperMenuItem').find(x => x.props.title === title); assert.ok(entry); await act(async () => entry.props.onPress()); };
  const click = () => select('Atom feed');
  return {
    nav, requests, reads, itemReads, scroll, writes, modals, text, links, click, publish, openMenu, select, nativeCalls,
    nativeList,
    list: () => nativeList().props,
    rnList: () => renderer.root.findByType('src/components/ItemGrid').props,
    setDbItems: items => { dbItems = items; },
    setDbLayout: layout => { dbLayout = layout; },
    focus: async value => { focused = value; await act(async () => renderer.update(tree())); },
    add: async mode => {
      await act(async () => renderer.root.findByType('src/components/AddItemFAB').props.onSelect(mode));
      return renderer.root.findByType('src/components/AddItemModal').props;
    },
    startListRefresh: async () => {
      pendingItems = deferred();
      await act(async () => { nativeList().props.onRefresh({ nativeEvent: {} }); });
    },
    finishListRefresh: async items => { dbItems = items; await act(async () => pendingItems.resolve(items)); pendingItems = undefined; },
    failListRefresh: async message => { await act(async () => pendingItems.reject(new Error(message))); pendingItems = undefined; },
    scrollToTop: async () => {
      const header = renderer.root.findByType('StackHeader');
      await act(async () => header.props.onTitlePress());
    },
    menuVisible: () => menu().props.visible,
    menuTitles: () => renderer.root.findAllByType('PaperMenuItem').map(x => x.props.title),
    headerIcons: () => renderer.root.findByType('StackHeader').findAllByType('MaterialIcons').map(x => x.props.name),
    dismissMenu: async () => { await act(async () => menu().props.onDismiss()); },
    confirmArchive: async () => { const config = modals.at(-1); assert.equal(config.title, 'Archive folder?'); await act(async () => config.buttons.find(x => x.text === 'Archive').onPress()); },
    cancelArchive: async () => { const config = modals.at(-1); assert.equal(config.title, 'Archive folder?'); const button = config.buttons.find(x => x.text === 'Cancel'); assert.equal(button.style, 'cancel'); await act(async () => button.onPress?.()); },
    editFolder: async () => { const button = renderer.root.findAllByType('PlatformPressable').find(x => x.findAllByType('MaterialIcons').some(i => i.props.name === 'edit')); assert.ok(button); await act(async () => button.props.onPress()); },

    counts: () => ({ subscriptions, unsubscribed, listeners: listeners.size }),
    folder: async id => { folderId = id; await act(async () => renderer.update(tree())); },
    openFeed: async () => { assert.equal(nav.at(-1)?.pathname, '/folder-feed/[id]'); folderId = nav.at(-1).params.id; await act(async () => renderer.update(tree('feed'))); },
    reply: async (value, n = requests.length - 1) => { await act(async () => requests[n].resolve(value)); },
    toggleMap: async () => {
      const button = renderer.root.findAllByType('PlatformPressable').find(x => x.findAllByType('MaterialIcons').some(i => ['map', 'grid-view'].includes(i.props.name)));
      assert.ok(button); await act(async () => button.props.onPress());
    },
    unmount: async () => { await act(() => { renderer.unmount(); renderer = null; }); },
    remount: async () => { await act(async () => { renderer = create(tree()); }); },
  };
}

for (const state of [
  { phase: 'stopped' }, { phase: 'connecting' }, { phase: 'syncing' }, { phase: 'synced' }, { phase: 'error' },
  active('connecting'), active('stopped'), active('synced', { disconnecting: true }),
  active('syncing', { disconnecting: true }), active('synced', { restartRequired: true }),
  active('error', { authenticationRequired: true }), active('synced', { authenticationRequired: true }),
]) test(`FolderScreen hides contextual feed for ineligible status ${JSON.stringify(state)}`, async t => {
  const h = await harness(t, { initial: state });
  await h.openMenu();
  assert.equal(h.links().length, 0); assert.doesNotMatch(h.text(), /Atom feed|feed URL/);
  assert.deepEqual(h.nav, []); assert.deepEqual(h.requests, []); assert.deepEqual(h.writes, []);
});

for (const phase of ['synced', 'syncing', 'error']) test(`FolderScreen shows a labelled read-only link for established ${phase}, not confirmation`, async t => {
  const h = await harness(t, { initial: active(phase) });
  assert.equal(h.menuVisible(), false); assert.equal(h.links().length, 0);
  await h.openMenu();
  assert.equal(h.links().length, 1); assert.match(h.text(), /Atom feed/);
  assert.doesNotMatch(h.text(), /Available —|confirmed feed|https:\/\/|synthetic-owner|View URL and preview/);
  assert.deepEqual(h.headerIcons(), ['map', 'edit', 'more-vert']);
  assert.deepEqual(h.requests, []); assert.deepEqual(h.writes, []);
  await h.click(); assert.deepEqual(JSON.parse(JSON.stringify(h.nav)), [{ pathname: '/folder-feed/[id]', params: { id: 'folder-a' } }]);
  await h.folder('folder/β'); await h.click();
  assert.deepEqual(JSON.parse(JSON.stringify(h.nav.at(-1))), { pathname: '/folder-feed/[id]', params: { id: 'folder/β' } });
  assert.deepEqual(h.counts(), { subscriptions: 1, unsubscribed: 0, listeners: 1 });
  await h.toggleMap(); await h.openMenu(); assert.equal(h.links().length, 1); assert.match(h.text(), /FolderMap/);
});

for (const config of [
  { dev: false, optIn: false, platform: 'android', allowed: true },
  { dev: false, optIn: true, platform: 'android', allowed: true },
  { dev: true, optIn: false, platform: 'ios', allowed: false },
  { dev: false, optIn: true, platform: 'ios', allowed: false },
  { dev: true, optIn: true, platform: 'web', allowed: false },
]) test(`FolderScreen build gate ${JSON.stringify(config)}`, async t => {
  const h = await harness(t, { ...config, initial: active() });
  await h.openMenu();
  assert.equal(h.links().length, config.allowed ? 1 : 0);
  assert.equal(h.counts().subscriptions, config.allowed ? 1 : 0);
  assert.deepEqual(h.requests, []);
  await h.unmount(); assert.equal(h.counts().listeners, 0);
});

test('FolderScreen account changes, signout/drain/restart/auth rejection and remount follow subscription with cleanup', async t => {
  const h = await harness(t);
  assert.equal(h.links().length, 0);
  await h.publish(active()); await h.click();
  await h.publish(active('synced', { account: { username: 'second-owner', serverUrl: 'https://second.example/' } }));
  await h.folder('second-folder'); await h.click(); assert.equal(h.nav.at(-1).params.id, 'second-folder');
  for (const state of [active('synced', { disconnecting: true }), { phase: 'stopped', disconnecting: true }, { phase: 'stopped', restartRequired: true }, active('error', { authenticationRequired: true }), { phase: 'stopped' }, { phase: 'connecting' }]) {
    await h.publish(state); await h.openMenu(); assert.equal(h.links().length, 0);
  }
  await h.unmount(); assert.deepEqual(h.counts(), { subscriptions: 1, unsubscribed: 1, listeners: 0 });
  assert.equal(h.scroll.at(-1), null);
  await h.publish(active('synced', { restartRequired: true })); await h.remount(); await h.openMenu(); assert.equal(h.links().length, 0);
  await h.publish(active('error')); await h.openMenu(); assert.equal(h.links().length, 1);
  await h.unmount(); assert.deepEqual(h.counts(), { subscriptions: 2, unsubscribed: 2, listeners: 0 });
  await h.publish({ phase: 'stopped', disconnecting: true }); await h.remount(); await h.openMenu(); assert.equal(h.links().length, 0);
});

for (const phase of ['syncing', 'error']) test(`FolderScreen → actual FolderFeedScreen for ${phase} cannot confirm until full exchange and backend response`, async t => {
  const h = await harness(t, { initial: active(phase) });
  await h.click(); await h.openFeed();
  assert.deepEqual(h.counts(), { subscriptions: 2, unsubscribed: 1, listeners: 1 });
  assert.match(h.text(), /Unavailable — status not confirmed/); assert.match(h.text(), /wait for a complete exchange/);
  assert.equal(h.requests.length, 0); assert.doesNotMatch(h.text(), /Available — private|Copy Atom URL/);
  await h.publish(active()); assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].id, 'folder-a'); assert.equal(h.requests[0].action, 'status');
  assert.match(h.text(), /Pending — waiting for backend confirmation/);
  await h.reply(new Response(JSON.stringify({ version: 1, policy: 'always-on', enabled: true, backend: 'https://feeds.example', url: 'https://feeds.example/feeds/folders/folder-a.atom', limit: 50 })));
  assert.match(h.text(), /Available — private authenticated feed/); assert.match(h.text(), /Copy Atom URL/);
  await h.publish(active('synced', { disconnecting: true }));
  assert.match(h.text(), /Unavailable — status not confirmed/); assert.doesNotMatch(h.text(), /Copy Atom URL/);
  await h.unmount(); assert.equal(h.counts().listeners, 0);
});

test('folder actions is the rightmost labelled header control; menu selection and dismissal close it', async t => {
  const h = await harness(t, { initial: active() });
  assert.deepEqual(h.headerIcons(), ['map', 'edit', 'more-vert']);
  assert.equal(h.menuVisible(), false); assert.deepEqual(h.menuTitles(), []);
  assert.doesNotMatch(h.text(), /View URL and preview|availability must be confirmed/);
  await h.openMenu(); assert.deepEqual(h.menuTitles(), ['Atom feed', 'Archive']);
  await h.dismissMenu(); assert.equal(h.menuVisible(), false); assert.deepEqual(h.nav, []);
  await h.click(); assert.equal(h.menuVisible(), false);
  assert.equal(h.nav.at(-1).pathname, '/folder-feed/[id]');
  assert.deepEqual(h.requests, []); assert.deepEqual(h.writes, []); assert.deepEqual(h.modals, []);
});

test('signed-out folder keeps Archive in overflow without a direct archive or feed button', async t => {
  const h = await harness(t);
  assert.deepEqual(h.headerIcons(), ['map', 'edit', 'more-vert']);
  await h.openMenu(); assert.deepEqual(h.menuTitles(), ['Archive']);
  await h.dismissMenu(); await h.toggleMap(); assert.deepEqual(h.headerIcons(), ['grid-view', 'edit', 'more-vert']);
  assert.equal(h.menuVisible(), false); await h.editFolder();
  assert.equal(h.nav.at(-1).pathname, '/edit-folder/[id]'); assert.equal(h.nav.at(-1).params.id, 'folder-a');
  assert.deepEqual(h.requests, []); assert.deepEqual(h.writes, []);
});

test('open menu resets on folder, account and eligibility changes without executing a stale action', async t => {
  const h = await harness(t, { initial: active() });
  await h.openMenu(); await h.publish(active('error')); assert.equal(h.menuVisible(), true, 'same established account may be offline');
  await h.publish(active('synced', { account: { username: 'other', serverUrl: 'https://other.example/' } }));
  assert.equal(h.menuVisible(), false);
  await h.openMenu(); await h.folder('new-folder'); assert.equal(h.menuVisible(), false);
  await h.openMenu(); await h.publish({ phase: 'stopped' }); assert.equal(h.menuVisible(), false);
  await h.openMenu(); assert.deepEqual(h.menuTitles(), ['Archive']);
  await h.publish(active()); assert.equal(h.menuVisible(), false);
  for (const state of [active('synced', { disconnecting: true }), active('synced', { restartRequired: true }), active('error', { authenticationRequired: true })]) {
    await h.publish(active()); await h.openMenu(); await h.publish(state);
    assert.equal(h.menuVisible(), false); await h.openMenu(); assert.deepEqual(h.menuTitles(), ['Archive']);
  }
  assert.deepEqual(h.nav, []); assert.deepEqual(h.writes, []); assert.deepEqual(h.modals, []);
});

test('overflow Archive closes before the existing confirmation; Cancel is inert and confirmation targets current folder', async t => {
  const h = await harness(t);
  await h.select('Archive'); assert.equal(h.menuVisible(), false);
  assert.match(h.modals.at(-1).message, /Synthetic folder.*archive/);
  await h.cancelArchive(); assert.deepEqual(h.writes, []); assert.deepEqual(h.nav, []);
  await h.folder('folder/β'); await h.select('Archive'); await h.confirmArchive();
  assert.deepEqual(JSON.parse(JSON.stringify(h.writes)), [['archiveFolder', 'folder/β']]);
  assert.deepEqual(h.nav, ['back']); assert.deepEqual(h.requests, []);
});

for (const initial of [{ phase: 'stopped' }, active(), active('synced', { disconnecting: true }), active('synced', { restartRequired: true })]) test(`EditFolderScreen has no redundant Feed setting ${JSON.stringify(initial)}`, async t => {
  const h = await harness(t, { initial, edit: true });
  assert.doesNotMatch(h.text(), /Feed|feed|Atom|automatically/);
  assert.match(h.text(), /Name/); assert.match(h.text(), /Icon/); assert.match(h.text(), /Layout/); assert.match(h.text(), /Save/);
  assert.equal(h.counts().subscriptions, 0); assert.deepEqual(h.nav, []); assert.deepEqual(h.requests, []); assert.deepEqual(h.writes, []);
});

for (const config of [
  { composeEnabled: undefined, dev: true, platform: 'android' },
  { composeEnabled: false, dev: false, platform: 'android' },
  { composeEnabled: true, dev: true, platform: 'ios' },
  { composeEnabled: true, dev: true, platform: 'web' },
]) test(`FolderScreen keeps both RN layouts without eligible native opt-in (${JSON.stringify(config)})`, async t => {
  const h = await harness(t, { ...config, layout: 'list' });
  assert.equal(h.rnList().numColumns, 1);
  assert.doesNotMatch(h.text(), /ComposeFolderNativeList/);
  h.setDbLayout('grid');
  await h.focus(false);
  await h.focus(true);
  assert.equal(h.rnList().numColumns, 2);
  assert.doesNotMatch(h.text(), /ComposeFolderNativeList/);
  assert.deepEqual(h.nativeCalls, config.platform === 'android' ? [['module', 'StashComposeFolderList']] : []);
});

for (const layout of ['list', 'grid']) test(`Opted-in ${layout} uses the shared native view even with a bundled non-dev JS build`, async t => {
  const h = await harness(t, { composeEnabled: true, dev: false, layout, savedItems: [
    { id: 'z', type: 'url', uri: 'https://www.example.invalid/path', title: 'Read this',
      article_html: 'not sent to native', thumbnail_path: 'https://example.invalid/thumb.jpg', lat: 1, lng: 2 },
    { id: 'a', type: 'image', uri: 'file:///original', thumbnail_path: 'file:///app/stash/thumb.jpg' },
    { id: 't', type: 'text', uri: 'S'.repeat(5000), thumbnail_path: 'file:///app/irrelevant.jpg' },
  ] });
  assert.deepEqual(h.nativeCalls, [['module', 'StashComposeFolderList'], ['view', 'StashComposeFolderList']]);
  assert.equal(h.list().mode, layout);
  assert.doesNotMatch(h.text(), /ItemGrid|article_html|https:\/\/|file:\/\/\/original|irrelevant/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.list().rows)), [
    { id: 'z', title: 'Read this', subtitle: 'example.invalid', thumbnailUri: null },
    { id: 'a', title: 'Image', subtitle: '', thumbnailUri: 'file:///app/stash/thumb.jpg' },
    { id: 't', title: 'S'.repeat(320), subtitle: 'Saved text', thumbnailUri: null },
  ]);

  h.list().onItemClick({ nativeEvent: { id: 'stale' } });
  h.list().onItemClick({ nativeEvent: { id: 'a' } });
  assert.deepEqual(JSON.parse(JSON.stringify(h.nav)), [{ pathname: '/item/[id]', params: { id: 'a' } }]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.modals, []);

  assert.equal(h.list().refreshing, false);
  await h.startListRefresh();
  assert.equal(h.list().refreshing, true);
  await h.failListRefresh('Folder unavailable');
  assert.equal(h.list().refreshing, false);
  assert.match(h.modals.at(-1).message, /Folder unavailable$/);
  await h.startListRefresh();
  assert.equal(h.list().refreshing, true);
  await h.finishListRefresh([{ id: 'map-item', type: 'file', lat: 1, lng: 2 }]);
  assert.equal(h.list().refreshing, false);
  assert.equal(h.list().rows[0].id, 'map-item');

  assert.equal(h.list().scrollToTopRequest, 0);
  await h.scrollToTop();
  assert.equal(h.list().scrollToTopRequest, 1);
  await h.toggleMap();
  assert.match(h.text(), /FolderMap/);
  assert.doesNotMatch(h.text(), /ComposeFolderNativeList/);
  await h.scrollToTop();
  await h.toggleMap();
  assert.equal(h.list().scrollToTopRequest, 1);
  const add = await h.add('text');
  assert.equal(add.visible, true);
  assert.equal(add.mode, 'text');
  assert.equal(add.initialFolderId, 'folder-a');
  h.setDbItems([{ id: 'added', type: 'text', uri: 'New note' }, { id: 'map-item', type: 'file' }]);
  await act(async () => add.onSaved());
  assert.deepEqual(Array.from(h.list().rows, row => row.id), ['added', 'map-item']);
  await h.unmount();
  assert.equal(h.scroll.at(-1), null);
});

for (const config of [
  { composeEnabled: true, layout: 'list' },
  { composeEnabled: true, layout: 'grid' },
  { composeEnabled: false, layout: 'grid' },
]) test(`Folder Item options shares RN Cancel, Move and Archive for ${JSON.stringify(config)}`, async t => {
  const a = { id: 'a', type: 'text', uri: 'note' }, b = { id: 'b', type: 'file' };
  const h = await harness(t, { ...config, savedItems: [b, a] });
  const longPress = item => config.composeEnabled
    ? h.list().onItemLongPress({ nativeEvent: { id: item.id } })
    : h.rnList().onLongPress(item);
  const options = () => {
    const modal = h.modals.at(-1);
    assert.equal(modal.title, 'Item options');
    assert.deepEqual(Array.from(modal.buttons, ({ text, style }) => [text, style]), [
      ['Cancel', 'cancel'], ['Move...', undefined], ['Archive', 'destructive'],
    ]);
    return modal.buttons;
  };
  longPress(a);
  await act(async () => options()[0].onPress?.());
  assert.deepEqual(h.nav, []);
  assert.deepEqual(h.writes, []);
  longPress(a);
  await act(async () => options()[1].onPress());
  assert.deepEqual(JSON.parse(JSON.stringify(h.nav)), [{ pathname: '/move-item/[id]', params: { id: 'a' } }]);
  assert.deepEqual(h.writes, []);
  longPress(b);
  assert.deepEqual(h.writes, [], 'long press itself is non-mutating');
  await act(async () => options()[2].onPress());
  assert.deepEqual(h.writes, [['archiveItem', 'b']]);
  assert.deepEqual(h.itemReads, ['folder-a', 'folder-a']);
  assert.deepEqual(Array.from(config.composeEnabled ? h.list().rows : h.rnList().items, row => row.id), ['a']);
});

test('Queued native row events and Item options actions ignore removed IDs and previous folders', async t => {
  const item = { id: 'a', type: 'file' };
  const h = await harness(t, { composeEnabled: true, savedItems: [item] });
  const event = { nativeEvent: { id: item.id } };
  const { onItemClick, onItemLongPress } = h.list();
  h.list().onItemLongPress({ nativeEvent: { id: 'unknown' } });
  assert.deepEqual(h.modals, []);
  onItemLongPress(event);
  const [, move, archive] = h.modals[0].buttons;
  await h.startListRefresh();
  await h.finishListRefresh([]);
  onItemLongPress(event);
  onItemClick(event);
  await act(async () => { move.onPress(); await archive.onPress(); });
  assert.equal(h.modals.length, 1);
  assert.deepEqual(h.nav, []);
  assert.deepEqual(h.writes, []);

  h.setDbItems([item]); // Same ID can be present in another folder.
  await h.folder('folder-b');
  assert.equal(h.list().rows[0].id, item.id);
  onItemLongPress(event);
  onItemClick(event);
  await act(async () => { move.onPress(); await archive.onPress(); });
  assert.equal(h.modals.length, 1);
  assert.deepEqual(h.nav, []);
  assert.deepEqual(h.writes, []);
});

for (const layout of ['list', 'grid']) test(`Folder ${layout} focus readback updates items without replacing the native host`, async t => {
  const h = await harness(t, { composeEnabled: true, layout, savedItems: [{ id: 'saved', type: 'url', title: 'Before' }] });
  const host = h.nativeList();
  await h.scrollToTop();
  h.list().onItemClick({ nativeEvent: { id: 'saved' } });
  assert.equal(h.nav.at(-1).pathname, '/item/[id]');
  await h.focus(false);
  h.setDbItems([{ id: 'saved', type: 'url', title: 'After' }]);
  await h.focus(true);
  assert.deepEqual(h.itemReads, ['folder-a', 'folder-a']);
  assert.equal(h.nativeList(), host);
  assert.equal(h.list().rows[0].title, 'After');
  assert.equal(h.list().scrollToTopRequest, 1, 'return does not request a scroll reset');

  await h.focus(false);
  h.setDbLayout(layout === 'grid' ? 'list' : 'grid');
  await h.focus(true);
  assert.equal(h.nativeList(), host, 'layout edit changes only a prop on the same host');
  assert.equal(h.list().mode, layout === 'grid' ? 'list' : 'grid');
});
