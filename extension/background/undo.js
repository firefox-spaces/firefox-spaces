// Undo and redo for what the user does to their spaces: sidebar actions (close, pin/unpin,
// move, rename, folders, clear, duplicate, space edits, ...) and closing a tab in Firefox.
// The last MAX steps are kept in memory.
//
// Each step keeps the model just before and just after the action. Undo puts the "before"
// model back, three-way merged with the current one, so things that changed after the
// action for other reasons (links opened since, pages that navigated) are kept:
//   - in before, not after: the action removed it, so it comes back. A tab that was open
//     is reopened, with its back/forward history when Firefox still has it under
//     recently closed tabs.
//   - in after, not before: the action added it, so it goes (its tab is closed).
//   - in neither: it appeared later, so it stays.
//   - in both but gone now: it was removed later, so it stays gone.
// Redo is the same merge in the other direction.

import {
  state, reindex, link, unlink, getSpace, getEntry, entryByTab, tabIndex, spaceTabNodes,
} from './store.js';
import {
  windowSpace, activeTab, liveTabs, setWindowSpace, openTabForNode, newTabInSpace, reopenInContainer,
  applyVisibility, applyVisibilityAll, applyTheme, scheduleOrderSync, lastActiveOf,
} from './ops.js';
import { UserError } from './queue.js';

const MAX = 20;
const undoStack = [];
const redoStack = [];

export function snapshot() {
  const windows = new Map();
  for (const [windowId, spaceId] of windowSpace) {
    windows.set(windowId, { spaceId, activeNodeId: tabIndex.get(activeTab.get(windowId)) ?? null });
  }
  return { spaces: structuredClone(state.spaces), archive: structuredClone(state.archive), windows };
}

const signature = (snap) => JSON.stringify([snap.spaces, snap.archive]);

// Call after an action, with the snapshot taken before it. Does nothing if the action
// changed nothing.
export function record(label, before) {
  const after = snapshot();
  if (signature(before) === signature(after)) return;
  undoStack.push({ label, before, after });
  if (undoStack.length > MAX) undoStack.shift();
  redoStack.length = 0;
}

// Changes that don't go through record() (an import, a sync from another computer) would
// make the saved steps lie about what's there, so they end the history.
export function clearHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
}

export function clearHistoryIfChanged(before) {
  if (signature(before) !== signature(snapshot())) clearHistory();
}

export async function undo() {
  const step = undoStack.pop();
  if (!step) throw new UserError('Nothing to undo.');
  const pre = snapshot();
  await restore(step.before, step.after);
  redoStack.push({ label: step.label, before: pre, after: snapshot() });
  return step.label;
}

export async function redo() {
  const step = redoStack.pop();
  if (!step) throw new UserError('Nothing to redo.');
  const pre = snapshot();
  await restore(step.before, step.after);
  undoStack.push({ label: step.label, before: pre, after: snapshot() });
  return step.label;
}

// ---- Putting a snapshot back -----------------------------------------------------------

function nodesById(spaces) {
  const out = new Map();
  const walk = (list, space) => {
    for (const n of list) {
      out.set(n.id, { node: n, space });
      if (n.type === 'folder') walk(n.children, space);
    }
  };
  for (const s of spaces) {
    walk(s.pinned, s);
    walk(s.temp, s);
  }
  return out;
}

const isLive = (node) => node?.tabId != null && liveTabs.has(node.tabId);
const normalize = (u) => String(u || '').replace(/#.*$/, '').replace(/\/$/, '');

// Moves the model to `target`, undoing what happened between `target` and `from`.
async function restore(target, from) {
  const now = nodesById(state.spaces);
  const was = nodesById(from.spaces);
  const result = structuredClone(target.spaces);
  const reopen = [];        // nodes whose tab the action closed
  const closeIds = new Set(); // live tabs to close (their nodes leave, or go back to unloaded)

  const merge = (list) => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i];
      if (node.type === 'folder') {
        merge(node.children);
        continue;
      }
      const cur = now.get(node.id)?.node;
      const prev = was.get(node.id)?.node;
      if (!cur && prev) {
        // Removed after the action, by something else: leave it out.
        list.splice(i--, 1);
        continue;
      }
      const wantLive = node.tabId != null;
      const actionLive = prev?.tabId != null;
      node.tabId = null;
      if (isLive(cur)) {
        const live = liveTabs.get(cur.tabId);
        if (!wantLive && actionLive) {
          closeIds.add(cur.tabId); // the action opened it (e.g. redoing "close, keep pinned")
        } else {
          node.tabId = cur.tabId;
          node.url = live.url || cur.url;
          node.title = live.title || cur.title;
          node.favIconUrl = live.favIconUrl || cur.favIconUrl;
        }
      } else if (wantLive && !actionLive) {
        reopen.push(node);
      }
      if (cur) node.lastActive = Math.max(node.lastActive || 0, cur.lastActive || 0);
    }
  };
  for (const s of result) {
    merge(s.pinned);
    merge(s.temp);
  }

  // What exists now but isn't in the target: added by the action (goes), or later (stays).
  const inResult = nodesById(result);
  const resultSpaces = new Map(result.map((s) => [s.id, s]));
  const fromSpaceIds = new Set(from.spaces.map((s) => s.id));
  for (const space of state.spaces) {
    if (!resultSpaces.has(space.id) && !fromSpaceIds.has(space.id)) {
      // A whole space that appeared later (e.g. imported): keep it as it is.
      result.push(space);
      resultSpaces.set(space.id, space);
      for (const [id, v] of nodesById([space])) inResult.set(id, v);
    }
  }
  for (const [id, { node, space }] of now) {
    if (inResult.has(id) || node.type === 'folder') continue;
    if (was.has(id)) {
      if (isLive(node)) closeIds.add(node.tabId);
      continue;
    }
    const home = resultSpaces.get(space.id) || result[0];
    const at = space.temp.indexOf(node);
    home.temp.splice(at < 0 ? 0 : Math.min(at, home.temp.length), 0, node);
  }

  // The archive, merged the same way by id.
  const nowArchive = new Set(state.archive.map((a) => a.id));
  const wasArchive = new Set(from.archive.map((a) => a.id));
  const targetArchive = new Set(target.archive.map((a) => a.id));
  const archive = [
    ...state.archive.filter((a) => !wasArchive.has(a.id) && !targetArchive.has(a.id)),
    ...structuredClone(target.archive).filter((a) => nowArchive.has(a.id) || !wasArchive.has(a.id)),
  ];

  // Each window goes back to the space it showed, unless the user has switched since.
  const prevActive = new Map(activeTab);
  const wantSpace = new Map();
  for (const [windowId, cur] of windowSpace) {
    const t = target.windows.get(windowId)?.spaceId;
    const f = from.windows.get(windowId)?.spaceId;
    let id = cur;
    if (t && f === cur && resultSpaces.has(t)) id = t;
    if (!resultSpaces.has(id)) id = result[0]?.id;
    wantSpace.set(windowId, id);
  }

  // Write the result into the existing space and node objects where there are any, so
  // nothing holding on to one is left with a stale copy.
  const assignInto = (cur, next) => {
    for (const k of Object.keys(cur)) if (!(k in next)) delete cur[k];
    return Object.assign(cur, next);
  };
  const adopt = (list) => list.map((n) => {
    if (n.type === 'folder') n.children = adopt(n.children);
    const cur = now.get(n.id)?.node;
    return cur && cur !== n ? assignInto(cur, n) : n;
  });
  const currentSpaces = new Map(state.spaces.map((s) => [s.id, s]));
  for (let i = 0; i < result.length; i++) {
    const s = result[i];
    s.pinned = adopt(s.pinned);
    s.temp = adopt(s.temp);
    const cur = currentSpaces.get(s.id);
    if (cur && cur !== s) result[i] = assignInto(cur, s);
  }

  for (const tabId of closeIds) tabIndex.delete(tabId);
  state.spaces = result;
  state.archive = archive;
  reindex();
  for (const [windowId, id] of wantSpace) if (id && id !== windowSpace.get(windowId)) setWindowSpace(windowId, id);

  // Reopen what the action closed.
  const reopened = new Set();
  const usedSessions = new Set();
  let closed = null;
  for (const { id } of reopen) {
    const entry = getEntry(id);
    if (!entry) continue;
    const { node } = entry;
    const windowId = [...windowSpace].find(([, s]) => s === entry.space.id)?.[0]
      ?? [...windowSpace.keys()][0];
    if (windowId == null) continue;
    if (!closed) closed = await browser.sessions.getRecentlyClosed?.({ maxResults: 25 }).catch(() => []) || [];
    const hit = closed.find((c) => c.tab?.sessionId && !usedSessions.has(c.tab.sessionId)
      && normalize(c.tab.url) === normalize(node.url));
    let tab = null;
    if (hit) {
      usedSessions.add(hit.tab.sessionId);
      tab = (await browser.sessions.restore(hit.tab.sessionId).catch(() => null))?.tab || null;
    }
    if (tab) {
      liveTabs.set(tab.id, tab);
      link(node, tab.id);
    } else {
      await openTabForNode(node, entry.space, windowId, { active: false }).catch(() => unlink(node));
    }
    if (node.tabId != null) reopened.add(node.tabId);
  }

  // Focus: the tab the undone action closed while it was active comes back to the front;
  // otherwise stay on the current tab if it's still there, or pick one in the space.
  for (const windowId of windowSpace.keys()) {
    const space = getSpace(windowSpace.get(windowId));
    if (!space) continue;
    const usable = (tabId) => {
      const t = tabId != null ? liveTabs.get(tabId) : null;
      return !!t && t.windowId === windowId && !closeIds.has(tabId) && entryByTab(tabId)?.space === space;
    };
    const targetActive = getEntry(target.windows.get(windowId)?.activeNodeId)?.node.tabId;
    let pick = null;
    if (reopened.has(targetActive) && usable(targetActive)) pick = targetActive;
    else if (usable(prevActive.get(windowId))) pick = prevActive.get(windowId);
    else if (usable(targetActive)) pick = targetActive;
    else {
      const mine = spaceTabNodes(space).map((n) => n.tabId).filter(usable);
      if (mine.length) pick = mine.reduce((a, b) => (lastActiveOf(b) > lastActiveOf(a) ? b : a));
    }
    await applyVisibility(windowId);
    const [actual] = await browser.tabs.query({ windowId, active: true }).catch(() => []);
    if (pick == null) {
      await newTabInSpace(space, windowId);
    } else if (actual?.id !== pick) {
      await browser.tabs.update(pick, { active: true }).catch(() => {});
      activeTab.set(windowId, pick);
    }
  }

  if (closeIds.size) await browser.tabs.remove([...closeIds]).catch(() => {});
  for (const tabId of closeIds) liveTabs.delete(tabId);

  // A tab can't change container, so tabs whose space's profile differs are reopened.
  for (const space of state.spaces) {
    for (const node of spaceTabNodes(space)) {
      const live = isLive(node) ? liveTabs.get(node.tabId) : null;
      if (live && live.cookieStoreId && live.cookieStoreId !== space.cookieStoreId) {
        await reopenInContainer(node.tabId, space.cookieStoreId);
      }
    }
  }

  await applyVisibilityAll();
  for (const windowId of windowSpace.keys()) {
    await applyTheme(windowId);
    scheduleOrderSync(windowId);
  }
}
