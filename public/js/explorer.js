import { api } from './api.js';
import { toast } from './toast.js';
import { t } from './i18n.js';
import { SVG_NS } from './utils.js';

function createToggleChevronSvg() {
  const createSvgEl = (tag) =>
    typeof document.createElementNS === 'function'
      ? document.createElementNS(SVG_NS, tag)
      : document.createElement(tag);
  const svg = createSvgEl('svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'toggle');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('width', '10');
  svg.setAttribute('height', '10');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const polyline = createSvgEl('polyline');
  polyline.setAttribute('points', '9 18 15 12 9 6');
  svg.appendChild(polyline);
  return svg;
}

export function createExplorerManager(dom, openFileCallback, lifecycleCallbacks = {}) {
  let _currentDir = null;
  let _visibleNodesCache = null;
  let _loadSeq = 0;

  function invalidateVisibleNodesCache() {
    _visibleNodesCache = null;
  }

  function debounce(fn, delay) {
    let timer;
    const debounced = function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
    debounced.cancel = () => clearTimeout(timer);
    return debounced;
  }

  // ─── Context menu ─────────────────────────────────────────
  let _ctxMenu = null;
  let _ctxMenuTrigger = null;

  function _ensureContextMenu() {
    if (_ctxMenu) return _ctxMenu;
    _ctxMenu = document.createElement('div');
    _ctxMenu.className = 'tree-context-menu u-hidden';
    _ctxMenu.setAttribute('role', 'menu');
    document.body.appendChild(_ctxMenu);
    document.addEventListener(
      'click',
      (e) => {
        if (!_ctxMenu || !_ctxMenu.contains(e.target)) _hideContextMenu();
      },
      { capture: true },
    );
    document.addEventListener('keydown', (e) => {
      if (!_ctxMenu || _ctxMenu.classList.contains('u-hidden')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        _hideContextMenu({ restoreFocus: true });
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const items = [..._ctxMenu.querySelectorAll('.ctx-menu-item')];
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement);
        let nextIdx = 0;
        if (e.key === 'ArrowDown') nextIdx = curIdx === -1 ? 0 : (curIdx + 1) % items.length;
        else if (e.key === 'ArrowUp')
          nextIdx = curIdx === -1 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
        else if (e.key === 'End') nextIdx = items.length - 1;
        items[nextIdx]?.focus?.();
      }
    });
    return _ctxMenu;
  }

  function _hideContextMenu({ restoreFocus = false } = {}) {
    if (_ctxMenu) _ctxMenu.classList.add('u-hidden');
    if (restoreFocus && _ctxMenuTrigger && _ctxMenuTrigger.isConnected !== false) {
      _ctxMenuTrigger.focus?.();
    }
    if (restoreFocus) _ctxMenuTrigger = null;
  }

  function _showContextMenu(x, y, items, triggerEl = null) {
    const menu = _ensureContextMenu();
    _ctxMenuTrigger = triggerEl;
    menu.textContent = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.className = 'ctx-menu-item' + (item.danger ? ' danger' : '');
      btn.textContent = item.label;
      btn.onclick = () => {
        _hideContextMenu();
        item.action();
      };
      menu.appendChild(btn);
    }
    menu.classList.remove('u-hidden');
    const mw = 160,
      mh = items.length * 34 + 8;
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - mw - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, window.innerHeight - mh - 8)) + 'px';
    menu.querySelector('.ctx-menu-item')?.focus?.();
  }

  // ─── File search filter ────────────────────────────────────
  function _bindFileSearch() {
    const searchInput = document.getElementById('fileSearchInput');
    const clearBtn = document.getElementById('fileSearchClear');
    if (!searchInput) return;

    const debouncedFilter = debounce((q) => _applyFilter(q), 200);

    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      clearBtn?.classList.toggle('u-hidden', !q);
      debouncedFilter(q);
    });

    clearBtn?.addEventListener('click', () => {
      // Cancel any pending debounced filter first: otherwise it fires ~200ms
      // later with the pre-clear query and re-filters an empty search box.
      debouncedFilter.cancel();
      searchInput.value = '';
      clearBtn.classList.add('u-hidden');
      _applyFilter('');
      searchInput.focus();
    });
  }

  function _applyFilter(query) {
    const tree = dom.fileTree;
    if (!tree) return;

    // A group revealed by a previous query must not stay revealed: the query
    // below re-adds the class only for the folders it actually matches.
    tree.querySelectorAll('.tree-children.is-filter-revealed').forEach((el) => {
      el.classList.remove('is-filter-revealed');
    });

    if (!query) {
      tree.querySelectorAll('.tree-node, .tree-children').forEach((el) => {
        el.style.display = '';
      });
      invalidateVisibleNodesCache();
      return;
    }

    tree.querySelectorAll('.tree-node').forEach((el) => {
      el.style.display = 'none';
    });
    tree.querySelectorAll('.tree-children').forEach((el) => {
      el.style.display = 'none';
    });

    tree.querySelectorAll('.tree-node.file').forEach((node) => {
      const name = (node.dataset.path || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
      if (name.includes(query)) {
        node.style.display = '';
        let parent = node.parentElement;
        while (parent && parent !== tree) {
          parent.style.display = '';
          // A collapsed folder keeps `.tree-children` hidden through the
          // stylesheet rule, so clearing the inline style is not enough to
          // reveal a match inside it. `is-filter-revealed` overrides that
          // rule without changing the user's expand/collapse state.
          if (parent.classList?.contains('tree-children')) {
            parent.classList.add('is-filter-revealed');
            const folderRow = parent.previousElementSibling;
            if (folderRow?.classList?.contains('tree-node') && folderRow.classList.contains('folder')) {
              folderRow.style.display = '';
            }
          }
          parent = parent.parentElement;
        }
      }
    });

    invalidateVisibleNodesCache();
  }

  // ─── New file / folder ────────────────────────────────────
  async function createNewItem(type, baseDirOverride) {
    const basePath = baseDirOverride || _currentDir || dom.explorerPath?.value?.trim();
    if (!basePath) {
      toast.warning(t('explorer_no_folder'));
      return;
    }

    const label = type === 'directory' ? t('new_folder_prompt') : t('new_file_prompt');
    const defaultName = type === 'directory' ? 'new-folder' : 'new-file.js';
    const name = await toast.prompt(label, defaultName);
    const trimmedName = name ? name.trim() : '';
    if (!trimmedName) return;

    const cleanName = trimmedName.replace(/^[\\/]+/, '');
    if (!cleanName || cleanName.split(/[/\\]/).some((seg) => seg === '.' || seg === '..' || seg === '')) {
      toast.error(t('create_failed', { error: 'Invalid name' }));
      return;
    }

    const sep = basePath.includes('\\') ? '\\' : '/';
    const newPath = basePath.replace(/[\\/]+$/, '') + sep + cleanName;

    try {
      await api('/api/fs/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: newPath, type }),
      });
      toast.success(type === 'directory' ? t('folder_created') : t('file_created'));
      await loadWorkspace(_currentDir || basePath);
    } catch (e) {
      toast.error(t('create_failed', { error: e.message }));
    }
  }

  function _bindNewButtons() {
    document.getElementById('newFileBtn')?.addEventListener('click', () => createNewItem('file'));
    document.getElementById('newFolderBtn')?.addEventListener('click', () => createNewItem('directory'));
  }

  // ─── Rename ───────────────────────────────────────────────
  async function renameItem(filePath) {
    const normalizedTarget = filePath.replace(/[\\/]+$/, '');
    const currentName = normalizedTarget.replace(/\\/g, '/').split('/').pop();
    const newName = await toast.prompt(t('rename_prompt'), currentName);
    const trimmedName = newName ? newName.trim() : '';
    if (!trimmedName || trimmedName === currentName) return;
    if (trimmedName === '.' || trimmedName === '..' || /[/\\]/.test(trimmedName)) {
      toast.error(t('rename_failed', { error: 'Invalid name' }));
      return;
    }

    const parts = normalizedTarget.replace(/\\/g, '/').split('/');
    parts[parts.length - 1] = trimmedName;
    const newPath = parts.join(normalizedTarget.includes('\\') ? '\\' : '/');

    // Ask before merging onto an open, modified destination tab: that merge
    // keeps the destination buffer and discards the renamed file's edits.
    if (lifecycleCallbacks?.confirmRenameOverwrite) {
      const accepted = await lifecycleCallbacks.confirmRenameOverwrite(normalizedTarget, newPath);
      if (!accepted) return;
    }

    try {
      await api('/api/fs/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPath: filePath, newPath }),
      });
      lifecycleCallbacks?.onRenamePath?.(filePath, newPath);
      toast.success(t('rename_complete'));
      await loadWorkspace(_currentDir);
    } catch (e) {
      toast.error(t('rename_failed', { error: e.message }));
    }
  }

  // ─── Delete ───────────────────────────────────────────────
  async function deleteItem(filePath) {
    const name = filePath.replace(/\\/g, '/').split('/').pop();
    const confirmed = await toast.confirm(t('delete_confirm', { name }), {
      confirmText: t('btn_delete'),
      cancelText: t('btn_cancel'),
      type: 'warning',
    });
    if (!confirmed) return;

    try {
      await api('/api/fs/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      lifecycleCallbacks?.onDeletePath?.(filePath);
      toast.success(t('delete_complete'));
      await loadWorkspace(_currentDir);
    } catch (e) {
      toast.error(t('delete_failed', { error: e.message }));
    }
  }

  // ─── Load workspace ───────────────────────────────────────
  async function loadWorkspace(dirPath = null) {
    const loadSeq = ++_loadSeq;
    try {
      const tree = dom.fileTree;
      tree.textContent = '';
      for (let i = 0; i < 6; i++) {
        const skeleton = document.createElement('div');
        skeleton.className = 'skeleton-node';
        const icon = document.createElement('div');
        icon.className = 'skeleton skeleton-icon';
        const line = document.createElement('div');
        line.className = 'skeleton skeleton-line w-75';
        skeleton.appendChild(icon);
        skeleton.appendChild(line);
        tree.appendChild(skeleton);
      }

      const data = await api(`/api/fs/list${dirPath ? `?dir=${encodeURIComponent(dirPath)}` : ''}`);
      if (loadSeq !== _loadSeq) return;
      _currentDir = data.dir;
      dom.explorerPath.value = data.dir;
      tree.textContent = '';
      await renderTreeNodes(data.items, tree, 0);
      if (loadSeq !== _loadSeq) return;
      if (data.truncated) {
        toast.info(t('explorer_truncated', 'Directory listing was truncated due to item limit'));
      }
      const activeQuery = document.getElementById('fileSearchInput')?.value?.trim().toLowerCase();
      if (activeQuery) {
        _applyFilter(activeQuery);
      } else {
        invalidateVisibleNodesCache();
      }
    } catch (e) {
      if (loadSeq !== _loadSeq) return;
      if (dom.fileTree) dom.fileTree.textContent = '';
      toast.error(t('workspace_load_failed', { error: e.message }));
    }
  }

  function _getFileIcon(name) {
    const ext = name.split('.').pop().toLowerCase();
    const map = {
      js: '🟨',
      ts: '🔷',
      jsx: '⚛️',
      tsx: '⚛️',
      py: '🐍',
      rb: '💎',
      go: '🐹',
      rs: '🦀',
      html: '🌐',
      css: '🎨',
      scss: '🎨',
      less: '🎨',
      json: '📋',
      yml: '📋',
      yaml: '📋',
      toml: '📋',
      md: '📝',
      txt: '📄',
      sh: '⚙️',
      bat: '⚙️',
      png: '🖼️',
      jpg: '🖼️',
      jpeg: '🖼️',
      gif: '🖼️',
      svg: '🖼️',
      webp: '🖼️',
      mp4: '🎬',
      mp3: '🎵',
      pdf: '📑',
      zip: '📦',
    };
    return Object.hasOwn(map, ext) ? map[ext] : '📄';
  }

  async function renderTreeNodes(items, container, depth = 0) {
    for (const item of items) {
      const node = document.createElement('div');
      node.className = `tree-node ${item.isDirectory ? 'folder' : 'file'}`;
      node.dataset.path = item.path;
      node.dataset.depth = depth;
      node.setAttribute('role', 'treeitem');
      node.setAttribute('tabindex', '0');
      if (item.isDirectory) node.setAttribute('aria-expanded', 'false');

      const toggle = document.createElement('span');
      toggle.className = 'node-toggle';
      if (item.isDirectory) {
        toggle.appendChild(createToggleChevronSvg());
      }
      node.appendChild(toggle);

      const icon = document.createElement('span');
      icon.className = 'node-icon';
      icon.textContent = item.isDirectory ? '📁' : _getFileIcon(item.name);
      node.appendChild(icon);

      const name = document.createElement('span');
      name.className = 'node-name';
      name.textContent = item.name;
      node.appendChild(name);

      container.appendChild(node);

      // Right-click context menu
      node.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const menuItems = [];
        if (!item.isDirectory) {
          menuItems.push({ label: t('ctx_open'), action: () => openFileCallback(item.path) });
        } else {
          menuItems.push({ label: t('ctx_new_file_here'), action: () => createNewItem('file', item.path) });
          menuItems.push({
            label: t('ctx_new_folder_here'),
            action: () => createNewItem('directory', item.path),
          });
        }
        menuItems.push({ label: t('ctx_rename'), action: () => renameItem(item.path) });
        menuItems.push({ label: t('ctx_delete'), danger: true, action: () => deleteItem(item.path) });
        _showContextMenu(e.clientX, e.clientY, menuItems, node);
      });

      if (item.isDirectory) {
        const childrenContainer = document.createElement('div');
        childrenContainer.className = 'tree-children';
        childrenContainer.setAttribute('role', 'group');
        container.appendChild(childrenContainer);

        let isLoadingDir = false;
        node.onclick = async (e) => {
          e.stopPropagation();
          if (isLoadingDir) return;
          if (
            !node.classList.contains('expanded') &&
            childrenContainer.classList.contains('is-filter-revealed')
          ) {
            childrenContainer.classList.remove('is-filter-revealed');
            childrenContainer.classList.remove('is-expanded');
            toggle.classList.remove('expanded');
            node.setAttribute('aria-expanded', 'false');
            invalidateVisibleNodesCache();
            return;
          }
          const isExpanded = node.classList.toggle('expanded');
          node.setAttribute('aria-expanded', String(isExpanded));
          if (isExpanded) {
            childrenContainer.classList.add('is-expanded');
            toggle.classList.add('expanded');
            if (childrenContainer.childElementCount === 0) {
              isLoadingDir = true;
              const seq = _loadSeq;
              try {
                const res = await api(`/api/fs/list?dir=${encodeURIComponent(item.path)}`);
                if (seq !== _loadSeq || childrenContainer.isConnected === false) return;
                await renderTreeNodes(res.items, childrenContainer, depth + 1);
                if (res.truncated) {
                  toast.info(t('explorer_truncated', 'Directory listing was truncated due to item limit'));
                }
                const q = document.getElementById('fileSearchInput')?.value?.trim().toLowerCase();
                if (q) _applyFilter(q);
              } catch (err) {
                if (seq !== _loadSeq || childrenContainer.isConnected === false) return;
                console.error(err);
                node.classList.remove('expanded');
                node.setAttribute('aria-expanded', 'false');
                childrenContainer.classList.remove('is-expanded');
                toggle.classList.remove('expanded');
                toast.error(t('workspace_load_failed', { error: err?.message || 'Error' }));
              } finally {
                isLoadingDir = false;
              }
            }
          } else {
            childrenContainer.classList.remove('is-expanded');
            // Collapsing must actually hide the group, even when a search term
            // revealed it, otherwise aria-expanded="false" and the visible
            // content disagree.
            childrenContainer.classList.remove('is-filter-revealed');
            toggle.classList.remove('expanded');
          }
          invalidateVisibleNodesCache();
        };
      } else {
        node.onclick = (e) => {
          e.stopPropagation();
          openFileCallback(item.path);
        };
      }

      node.onkeydown = async (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          node.click();
        } else if (e.key === 'F2') {
          e.preventDefault();
          await renameItem(item.path);
        } else if (e.key === 'Delete') {
          e.preventDefault();
          await deleteItem(item.path);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          const next = getNextVisibleNode(node);
          if (next) next.focus();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          const prev = getPrevVisibleNode(node);
          if (prev) prev.focus();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          if (item.isDirectory && !node.classList.contains('expanded')) {
            node.click();
          } else if (item.isDirectory) {
            const group = node.nextElementSibling;
            if (group?.classList.contains('tree-children')) {
              const firstChild = group.querySelector('.tree-node');
              if (firstChild) firstChild.focus();
            }
          }
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          if (item.isDirectory && node.classList.contains('expanded')) {
            node.click();
          } else {
            const group = node.parentElement;
            if (group?.classList.contains('tree-children')) {
              const parentNode = group.previousElementSibling;
              if (parentNode?.classList.contains('tree-node')) parentNode.focus();
            }
          }
        }
      };
    }
  }

  function getVisibleNodes() {
    if (_visibleNodesCache) return _visibleNodesCache;
    const tree = dom.fileTree;
    if (!tree) return [];
    _visibleNodesCache = Array.from(tree.querySelectorAll('.tree-node')).filter((n) => {
      if (n.style.display === 'none') return false;
      let parentGroup = n.parentElement;
      while (parentGroup && parentGroup !== tree) {
        if (parentGroup.style.display === 'none') {
          return false;
        }
        if (
          parentGroup.classList.contains('tree-children') &&
          !parentGroup.classList.contains('is-expanded') &&
          !parentGroup.classList.contains('is-filter-revealed')
        ) {
          return false;
        }
        parentGroup = parentGroup.parentElement;
      }
      return true;
    });
    return _visibleNodesCache;
  }

  function getNextVisibleNode(node) {
    const visible = getVisibleNodes();
    const idx = visible.indexOf(node);
    return idx !== -1 && idx < visible.length - 1 ? visible[idx + 1] : null;
  }

  function getPrevVisibleNode(node) {
    const visible = getVisibleNodes();
    const idx = visible.indexOf(node);
    return idx > 0 ? visible[idx - 1] : null;
  }

  // Initialize
  _bindNewButtons();
  _bindFileSearch();

  return { loadWorkspace };
}
