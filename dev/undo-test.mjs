// Undo/redo, Duplicate, keeping the current tab visible, and never closing the window's
// last tab — driven against the fake browser.
import { createFakeBrowser, settle } from './fake-browser.mjs';

let failures = 0;
const check = (cond, label, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && extra !== undefined ? `  -> ${JSON.stringify(extra)}` : ''}`);
  if (!cond) failures++;
};
process.on('unhandledRejection', (e) => { console.log('UNHANDLED', e); failures++; });
const origError = console.error;
console.error = (...a) => { origError('CONSOLE.ERROR', ...a); failures++; };

const { browser, helpers: B } = createFakeBrowser();
globalThis.browser = browser;
const W = B.addWindow();
const A = B.seedTab({ windowId: W, url: 'https://a.example/', title: 'A', active: true });
const Bt = B.seedTab({ windowId: W, url: 'https://b.example/', title: 'B' });
B.seedTab({ windowId: W, url: 'https://work.example/', title: 'Work', cookieStoreId: 'firefox-container-1' });

await import('../extension/background/main.js');
const { state, entryByTab, getEntry } = await import('../extension/background/store.js');
const ops = await import('../extension/background/ops.js');
await settle();

const personal = state.spaces[0];
const work = state.spaces[1];
const sb = B.connectSidebar(W);
await settle(100);
const activeId = () => [...B.tabs.values()].find((t) => t.windowId === W && t.active)?.id;
const titles = (list) => list.map((n) => n.customTitle || n.title);
const tabsIn = (wid) => [...B.tabs.values()].filter((t) => t.windowId === wid);

// ---- Duplicate ----
const nodeA = entryByTab(A.id).node;
await sb.cmd('duplicateNode', { nodeId: nodeA.id });
await settle(100);
const iA = personal.temp.indexOf(nodeA);
const dup = personal.temp[iA + 1];
check(dup && dup.id !== nodeA.id && dup.url === 'https://a.example/', 'duplicate sits right below the original', titles(personal.temp));
check(dup?.tabId != null && B.log.some((l) => l[0] === 'duplicate' && l[1] === A.id && l[2] === dup.tabId), 'open tab duplicated with tabs.duplicate (keeps history)');
check(activeId() === dup?.tabId, 'duplicate is focused');
check(entryByTab(dup.tabId)?.node === dup, 'duplicate tab linked to its own node (not the original)');

await sb.cmd('undo');
await settle(100);
check(!personal.temp.includes(dup) && !personal.temp.some((n) => n.id === dup.id), 'undo removes the duplicate');
check(!B.tabs.has(dup.tabId), 'undo closes the duplicate tab');
check(activeId() === A.id, 'undo puts focus back on the original', activeId());
await sb.cmd('redo');
await settle(100);
const dup2 = state.spaces[0].temp.find((n) => n.id === dup.id);
check(!!dup2 && dup2.tabId != null && B.tabs.has(dup2.tabId), 'redo brings the duplicate back, open');
await sb.cmd('closeNode', { nodeId: dup.id });
await settle(100);

// Pinned tab inside a folder: the copy is pinned, in the same folder.
const P = state.spaces[0];
const folderId = await sb.cmd('createFolder', { spaceId: P.id, title: 'F' });
await sb.cmd('moveNode', { nodeId: entryByTab(Bt.id).node.id, spaceId: P.id, section: 'pinned', parentId: folderId, index: 0 });
await settle(100);
const pinB = entryByTab(Bt.id).node;
await sb.cmd('duplicateNode', { nodeId: pinB.id });
await settle(100);
const folder = getEntry(folderId).node;
check(folder.children.length === 2 && folder.children[0] === pinB && folder.children[1].pinnedUrl === 'https://b.example/',
  'duplicate of a pinned tab is pinned, in the same folder, below it', folder.children.map((n) => n.title));
const pinDup = folder.children[1];
await sb.cmd('deleteNode', { nodeId: pinDup.id });
await settle(100);

// ---- The current tab stays visible ----
await sb.cmd('activateNode', { nodeId: nodeA.id });
await sb.cmd('toggleFolder', { nodeId: folderId }); // collapse (it doesn't hold the active tab)
check(getEntry(folderId).node.collapsed, 'folder collapsed');
await sb.cmd('moveNode', { nodeId: nodeA.id, spaceId: P.id, section: 'pinned', parentId: folderId, index: 0 });
await settle(100);
check(!getEntry(folderId).node.collapsed, 'moving the active tab into a collapsed folder opens the folder');
const outer = await sb.cmd('createFolder', { spaceId: P.id, title: 'Outer' });
await sb.cmd('toggleFolder', { nodeId: outer });
await sb.cmd('moveNode', { nodeId: folderId, spaceId: P.id, section: 'pinned', parentId: outer, index: 0 });
await settle(100);
check(!getEntry(outer).node.collapsed && !getEntry(folderId).node.collapsed,
  'moving a folder holding the active tab into a collapsed folder opens it');

// ---- Undo of moves, pins and folders ----
await sb.cmd('undo'); // folder move
await sb.cmd('undo'); // toggle isn't recorded, so this undoes "New folder" (Outer)
await settle(100);
check(!getEntry(outer) && getEntry(folderId)?.parent == null, 'undo reverses the folder move and the new folder');
await sb.cmd('undo'); // pinning A into F
await settle(100);
check(getEntry(nodeA.id)?.section === 'temp', 'undo unpins the tab back to temporary tabs');
check(activeId() === A.id && B.tabs.has(A.id), 'unpin undo keeps the same live tab, still focused');
await sb.cmd('redo');
await settle(100);
check(getEntry(nodeA.id)?.section === 'pinned' && getEntry(nodeA.id)?.parent?.id === folderId, 'redo pins it into the folder again');
await sb.cmd('undo');
await settle(100);

// ---- Undo close (sidebar and Firefox) restores with history ----
const tempBefore = titles(P.temp);
const nodeAPos = P.temp.indexOf(getEntry(nodeA.id).node);
await sb.cmd('closeNode', { nodeId: nodeA.id });
await settle(100);
check(!B.tabs.has(A.id) && !getEntry(nodeA.id), 'closing the tab removes it');
// A link opened after the close must survive the undo.
const later = B.openTab({ windowId: W, url: 'https://later.example/', active: false });
await settle(100);
check(!!entryByTab(later.id), 'later tab joined the space');
const label = await sb.cmd('undo');
await settle(150);
const back = getEntry(nodeA.id);
check(label === 'Close tab', 'undo reports what it undid', label);
check(!!back && back.section === 'temp', 'undo brings the closed tab back');
check(B.log.some((l) => l[0] === 'restore' && l[2] === 'https://a.example/'), 'closed tab reopened from recently closed (history kept)');
check(back && B.tabs.has(back.node.tabId) && activeId() === back.node.tabId, 'restored tab is open and focused (it was the active one)');
check(back && P.temp.indexOf(back.node) === nodeAPos + 1, 'restored tab returns to its place', titles(P.temp));
check(B.tabs.has(later.id) && !!entryByTab(later.id), 'a tab opened after the action is kept');
check(tempBefore.every((t) => titles(P.temp).includes(t)), 'all earlier tabs are there');

const liveA = back.node.tabId;
B.userClose(liveA);
await settle(150);
check(!getEntry(nodeA.id), 'closing in Firefox removes the tab');
await sb.cmd('undo');
await settle(150);
check(!!getEntry(nodeA.id) && B.tabs.has(getEntry(nodeA.id).node.tabId), 'Ctrl+W close is undoable too');

// Pinned "close (keep pinned)" undo reopens it.
const pinNode = entryByTab(Bt.id).node;
await sb.cmd('activateNode', { nodeId: pinNode.id });
await sb.cmd('closeNode', { nodeId: pinNode.id });
await settle(100);
check(pinNode.tabId == null && !!getEntry(pinNode.id), 'pinned tab unloaded, stays pinned');
await sb.cmd('undo');
await settle(150);
check(getEntry(pinNode.id).node.tabId != null && B.tabs.has(getEntry(pinNode.id).node.tabId), 'undo reopens the pinned tab');
check(activeId() === getEntry(pinNode.id).node.tabId, 'and focuses it again');
await sb.cmd('redo');
await settle(150);
check(getEntry(pinNode.id).node.tabId == null, 'redo unloads it again');

// A new action clears redo.
await sb.cmd('undo');
await sb.cmd('renameNode', { nodeId: pinNode.id, title: 'Renamed' });
let err = null;
try { await sb.cmd('redo'); } catch (e) { err = e.message; }
check(err === 'Nothing to redo.', 'a new action clears redo', err);
await sb.cmd('undo');
check(!getEntry(pinNode.id).node.customTitle, 'rename undone');

// ---- Moving across spaces / deleting a space ----
const nA = getEntry(nodeA.id).node;
await sb.cmd('activateNode', { nodeId: nA.id });
await sb.cmd('moveNode', { nodeId: nA.id, spaceId: work.id, section: 'temp', index: 0 });
await settle(150);
check(getEntry(nA.id).space === work && B.tabs.get(nA.tabId)?.cookieStoreId === 'firefox-container-1', 'moved to Work, into its container');
await sb.cmd('undo');
await settle(150);
check(getEntry(nA.id).space.id === personal.id && B.tabs.get(nA.tabId)?.cookieStoreId === 'firefox-default', 'undo moves it back into the Personal container');

await sb.cmd('deleteSpace', { spaceId: personal.id });
await settle(150);
check(state.spaces.length === 1 && ops.windowSpace.get(W) === work.id, 'space deleted, window on Work');
await sb.cmd('undo');
await settle(200);
check(state.spaces.length === 2 && state.spaces[0].id === personal.id, 'undo brings the space back in its place');
check(ops.windowSpace.get(W) === personal.id, 'and the window shows it again');
check(entryByTab(activeId())?.space.id === personal.id, 'with one of its tabs in front');
check(state.spaces[0].temp.filter((n) => n.url.startsWith('https')).every((n) => n.tabId != null && B.tabs.has(n.tabId)), 'its open tabs are open again');

// ---- Closing the last tab never closes the window ----
const W2 = B.addWindow();
const solo = B.openTab({ windowId: W2, url: 'https://solo.example/' });
await settle(150);
const sb2 = B.connectSidebar(W2);
await settle(100);
const soloNode = entryByTab(solo.id).node;
await sb2.cmd('closeNode', { nodeId: soloNode.id });
await settle(150);
const left = tabsIn(W2);
check(B.windows.has(W2) && left.length === 1 && left[0].url === 'about:newtab' && left[0].active,
  'closing the window’s only tab from the sidebar leaves a New Tab', left.map((t) => t.url));
check(!!entryByTab(left[0].id), 'the New Tab belongs to the space');

// Closing the last visible tab of a space in a window that has hidden tabs: no flicker
// through a hidden tab, a New Tab is opened first.
const spaceW2 = ops.windowSpace.get(W2);
await sb2.cmd('switchSpace', { spaceId: spaceW2 === work.id ? personal.id : work.id });
await settle(150);
const before = B.log.length;
const only = entryByTab(tabsIn(W2).find((t) => t.active)?.id);
check(!!only, 'window 2 has an active tab in its space');
const visible = tabsIn(W2).filter((t) => !t.hidden && entryByTab(t.id)?.space.id === ops.windowSpace.get(W2));
check(visible.length === 1, 'the space shows a single tab in window 2', visible.length);
if (visible.length === 1) {
  await sb2.cmd('closeNode', { nodeId: only.node.id });
  await settle(150);
  const act = tabsIn(W2).find((t) => t.active);
  check(act && entryByTab(act.id)?.space.id === ops.windowSpace.get(W2) && act.url === 'about:newtab',
    'closing a space’s last tab focuses a New Tab in the same space', act);
  check(B.log.slice(before).some((l) => l[0] === 'create'), 'the New Tab was created before the close');
}

await settle(300);
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED (undo, duplicate)');
process.exit(failures ? 1 : 0);
