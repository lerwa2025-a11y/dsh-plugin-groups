/**
 * Plugin group view — the tab beside the official Installed plugins page.
 *
 * Two data sources, both authoritative:
 *   - Plugin inventory and real enablement come from the official
 *     `pluginManager` Remote, so this view can never disagree with the page.
 *   - Group layout lives in a file served by this bundle's own Host half at
 *     `/plugin-groups/layout`, so it survives restarts and browser storage
 *     clearing.
 *
 * Only `slots` is a hard dependency: every other service is resolved at call
 * time, so a profile missing one degrades the view instead of blanking the tab.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-groups',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback, useRef } = React;

    const LAYOUT_URL = '/plugin-groups/layout';
    const LAYOUT_STORE = 'dsh-plugin-groups.layout.v1';

    const SELF_PACKAGE = 'dsh-plugin-groups';

    /** The live Client context, set once by `apply`. */
    let liveCtx = null;

    /** Group accent colours; decorative only. */
    const ACCENTS = ['#7FB069', '#8AB4F8', '#E59866', '#9a6bd1', '#4aa3c7', '#F28B82', '#A1D489', '#FCD34D'];

    /**
     * Colours a tag can use. Mapped to the refined dark-surface pill palette
     * from the UI design spec while keeping stored keys 100% compatible.
     */
    const TAG_COLORS = [
      { key: 'red', label: '红', color: '#F28B82', bg: '#3B2024' },
      { key: 'orange', label: '橙', color: '#E59866', bg: '#38271B' },
      { key: 'yellow', label: '黄', color: '#FCD34D', bg: '#362B1A' },
      { key: 'green', label: '绿', color: '#81C995', bg: '#1D3324' },
      { key: 'cyan', label: '青', color: '#7DD3FC', bg: '#182F3B' },
      { key: 'blue', label: '蓝', color: '#8AB4F8', bg: '#1E2D42' },
      { key: 'purple', label: '紫', color: '#C4B5FD', bg: '#2B223E' },
      { key: 'pink', label: '粉', color: '#F9A8D4', bg: '#3A1F31' },
      { key: 'gray', label: '灰', color: '#9CA3AF', bg: '#30353C' },
    ];

    const TAG_COLOR_KEYS = TAG_COLORS.map((entry) => entry.key);

    function tagColorEntryOf(key) {
      return TAG_COLORS.find((entry) => entry.key === key) ?? TAG_COLORS[TAG_COLORS.length - 1];
    }

    function tagColorOf(key) {
      return tagColorEntryOf(key).color;
    }

    function tagBgOf(key) {
      return tagColorEntryOf(key).bg;
    }

    const EMPTY = { version: 1, groups: [], order: [], notes: {}, tags: {}, presets: {}, ignores: {} };
    const PRESET_ID_PREFIX = 'p';

    function newPresetId(existing) {
      const taken = new Set(Object.keys(existing && typeof existing === 'object' ? existing : {}));
      let id = '';
      do {
        id = `${PRESET_ID_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      } while (taken.has(id));
      return id;
    }

    // ------------------------------------------------------------ remote/data

    function pluginManagerRemote() {
      try {
        return liveCtx?.remote?.pluginManager ?? null;
      } catch {
        return null;
      }
    }

    /**
     * A batch update belongs to the plugin, not to the panel that started it.
     * Switching pages unmounts this view mid-run, so the queue, the request id
     * and the report all live out here: the run keeps going, and coming back
     * shows the same lines instead of an empty page and a plugin that briefly
     * looks uninstalled while `node_modules` is being rewritten.
     */
    const updateSession = {
      running: false,
      entries: [],
      done: 0,
      total: 0,
      requestId: null,
    };

    const updateWatchers = new Set();

    function updateSnapshot() {
      if (updateSession.entries.length === 0) return null;
      return {
        entries: updateSession.entries.map((row) => ({ ...row })),
        done: updateSession.done,
        total: updateSession.total,
        running: updateSession.running,
      };
    }

    function emitUpdateSession() {
      const snapshot = updateSnapshot();
      for (const watcher of Array.from(updateWatchers)) {
        try {
          watcher(snapshot);
        } catch {
          // A view that is already gone must never stop the queue.
        }
      }
    }

    /** Reopen the report the last run left behind, if there is one. */
    function readUpdateSession() {
      return updateSnapshot();
    }

    /** Drop the finished report for good (its own close button). */
    function dismissUpdateSession() {
      updateSession.entries = [];
      updateSession.done = 0;
      updateSession.total = 0;
      emitUpdateSession();
    }

    function newRequestId() {
      return `pgv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }

    /**
     * One install through the official `pluginManager.updateBundle`, which needs
     * the exact target version and the registry that answered `listVersions`.
     * `requestId` names the run, so a view that returns can ask
     * `waitForInstall` what happened while it was away.
     */
    async function installBundleVersion(bundleName, version, registry, requestId) {
      const remote = pluginManagerRemote();
      if (!remote || typeof remote.updateBundle !== 'function') {
        return { ok: false, reason: '读不到官方更新接口，请到官方插件页手动更新。' };
      }
      try {
        const options = requestId ? { requestId } : {};
        if (registry) options.registry = registry;
        const result = await remote.updateBundle(bundleName, version, options);
        if (result && result.ok === false) {
          return { ok: false, reason: result?.error?.message ?? '官方接口拒绝' };
        }
        const outcome = result?.ok ? result.value?.result : undefined;
        const applied = outcome?.application;
        if (applied === 'failed') {
          return { ok: false, to: version, reason: '安装出错，已退回原版本。' };
        }
        if (applied === 'cancelled') {
          return { ok: false, to: version, reason: '更新被取消，已恢复原版本。' };
        }
        return {
          ok: true,
          to: version,
          note: applied === 'restart-required'
            ? '重启 DSH 后生效'
            : applied === 'overridden'
              ? '版本支持要求被豁免'
              : '',
        };
      } catch (error) {
        return { ok: false, reason: String(error?.message ?? error) };
      }
    }

    /**
     * Run the queue one plugin at a time, outside any view's lifetime.
     *
     * Sequential on purpose: every install rewrites `node_modules`, and two
     * installers writing at once is a good way to leave a half-installed plugin.
     * Nothing here touches React state, so unmounting the panel cannot cancel it.
     */
    async function runUpdateQueue(queue) {
      if (updateSession.running || queue.length === 0) return;
      updateSession.running = true;
      updateSession.done = 0;
      updateSession.total = queue.length;
      updateSession.entries = queue.map((item) => ({
        name: item.name,
        label: item.label,
        from: item.from,
        to: item.to,
        state: '等待',
        note: '',
        ok: false,
      }));
      emitUpdateSession();

      for (const item of queue) {
        const row = updateSession.entries.find((entry) => entry.name === item.name);
        if (row) row.state = '更新中';
        emitUpdateSession();

        updateSession.requestId = newRequestId();
        const result = await installBundleVersion(
          item.name,
          item.to,
          item.registry,
          updateSession.requestId,
        );
        updateSession.requestId = null;

        if (row) {
          row.state = result.ok ? '已更新' : '失败';
          row.note = result.ok ? result.note : result.reason;
          row.ok = Boolean(result.ok);
        }
        updateSession.done += 1;
        emitUpdateSession();
      }

      updateSession.running = false;
      emitUpdateSession();
    }

    /** Best-effort clipboard write: DSH runs in a webview where the async API
     * can be denied, so fall back to the old selection trick. */
    async function copyText(text) {
      const value = String(text ?? '');
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(value);
          return true;
        }
      } catch {
        // fall through
      }
      try {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', 'readonly');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return ok;
      } catch {
        return false;
      }
    }

    let storageMode = null;

    function readLocal() {
      try {
        const raw = window.localStorage.getItem(LAYOUT_STORE);
        if (!raw) return null;
        return normalizeLayout(JSON.parse(raw));
      } catch {
        return null;
      }
    }

    function writeLocal(layout) {
      try {
        window.localStorage.setItem(LAYOUT_STORE, JSON.stringify(layout));
        return true;
      } catch {
        return false;
      }
    }

    function normalizeLayout(value) {
      const source = value && typeof value === 'object' ? value : {};
      const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
      const rawNotes = source.notes && typeof source.notes === 'object' && !Array.isArray(source.notes)
        ? source.notes
        : {};
      const notes = {};
      for (const [name, text] of Object.entries(rawNotes)) {
        if (typeof text === 'string' && text.trim()) notes[name] = text;
      }
      const rawTags = source.tags && typeof source.tags === 'object' && !Array.isArray(source.tags)
        ? source.tags
        : {};
      const tags = {};
      for (const [name, list] of Object.entries(rawTags)) {
        if (!Array.isArray(list)) continue;
        const clean = list
          .filter((tag) => tag && typeof tag === 'object' && typeof tag.text === 'string' && tag.text.trim())
          .map((tag) => ({
            text: tag.text.trim().slice(0, 40),
            color: TAG_COLOR_KEYS.includes(tag.color) ? tag.color : 'gray',
          }));
        if (clean.length) tags[name] = clean;
      }
      const rawPresets = source.presets && typeof source.presets === 'object' && !Array.isArray(source.presets)
        ? source.presets
        : {};
      const presets = {};
      for (const slot of Object.keys(rawPresets)) {
        const raw = rawPresets[slot];
        if (!raw || typeof raw !== 'object') continue;
        const boolMap = (value) => {
          const out = {};
          if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
          for (const [key, on] of Object.entries(value)) {
            if (typeof key === 'string' && typeof on === 'boolean') out[key] = on;
          }
          return out;
        };
        const states = boolMap(raw.states);
        const components = boolMap(raw.components);
        const groups = Array.isArray(raw.groups)
          ? raw.groups
            .filter((group) => group && typeof group === 'object' && typeof group.id === 'string')
            .map((group) => ({
              id: group.id,
              name: typeof group.name === 'string' ? group.name : '未命名分组',
              accent: typeof group.accent === 'string' ? group.accent : '',
              members: Array.isArray(group.members)
                ? group.members.filter((member) => typeof member === 'string')
                : [],
              locked: Boolean(group.locked),
            }))
          : null;
        const order = Array.isArray(raw.order)
          ? raw.order.filter((id) => typeof id === 'string')
          : null;
        const notes = {};
        if (raw.notes && typeof raw.notes === 'object' && !Array.isArray(raw.notes)) {
          for (const [name, text] of Object.entries(raw.notes)) {
            if (typeof text === 'string' && text.trim()) notes[name] = text;
          }
        }
        const tags = {};
        if (raw.tags && typeof raw.tags === 'object' && !Array.isArray(raw.tags)) {
          for (const [name, list] of Object.entries(raw.tags)) {
            if (!Array.isArray(list)) continue;
            const clean = list
              .filter((tag) => tag && typeof tag === 'object' && typeof tag.text === 'string' && tag.text.trim())
              .map((tag) => ({
                text: tag.text.trim().slice(0, 40),
                color: TAG_COLOR_KEYS.includes(tag.color) ? tag.color : 'gray',
              }));
            if (clean.length) tags[name] = clean;
          }
        }
        if (Object.keys(states).length === 0 && !groups && Object.keys(notes).length === 0) continue;
        presets[slot] = {
          name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 20) : '',
          at: typeof raw.at === 'string' ? raw.at : '',
          present: boolMap(raw.present),
          states,
          components,
          groups,
          order,
          notes,
          tags,
        };
      }
      const rawIgnores = source.ignores && typeof source.ignores === 'object' && !Array.isArray(source.ignores)
        ? source.ignores
        : {};
      const ignores = {};
      for (const [name, version] of Object.entries(rawIgnores)) {
        if (typeof name !== 'string' || !name) continue;
        if (typeof version !== 'string' || !version) continue;
        ignores[name] = version;
      }
      return {
        version: 1,
        groups: Array.isArray(source.groups)
          ? source.groups
            .filter((group) => group && typeof group.id === 'string')
            .map((group) => ({
              ...group,
              locked: Boolean(group.locked),
            }))
          : [],
        order: ids(source.order),
        notes,
        tags,
        presets,
        ignores,
      };
    }

    async function fetchLayout() {
      const local = readLocal();
      try {
        const response = await fetch(LAYOUT_URL, { headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(String(response.status));
        const payload = await response.json();
        const stored = normalizeLayout(payload);
        storageMode = 'file';

        const merged = {
          ...stored,
          notes: { ...(local?.notes ?? {}), ...stored.notes },
          tags: { ...(local?.tags ?? {}), ...stored.tags },
          presets: { ...(local?.presets ?? {}), ...stored.presets },
          ignores: { ...(local?.ignores ?? {}), ...stored.ignores },
        };
        writeLocal(merged);
        return merged;
      } catch {
        storageMode = 'local';
        return local ?? EMPTY;
      }
    }

    function rebaseGroup(group, known) {
      const members = [];
      const seen = new Set();
      let dropped = 0;
      for (const name of Array.isArray(group?.members) ? group.members : []) {
        if (typeof name !== 'string' || seen.has(name)) continue;
        seen.add(name);
        if (!known.has(name)) { dropped += 1; continue; }
        members.push(name);
      }
      return {
        group: {
          id: group.id,
          name: typeof group.name === 'string' ? group.name : '未命名分组',
          accent: typeof group.accent === 'string' ? group.accent : '',
          members,
          locked: Boolean(group.locked),
        },
        dropped,
      };
    }

    function presenceOf(preset) {
      if (preset?.present && typeof preset.present === 'object') {
        return new Set(Object.keys(preset.present));
      }
      return new Set(Object.keys(preset?.states ?? {}));
    }

    async function persistLayout(layout) {
      const safe = normalizeLayout(layout);
      writeLocal(safe);
      if (storageMode === 'file') {
        const response = await fetch(LAYOUT_URL, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(safe),
        });
        if (!response.ok) {
          let detail = `HTTP ${response.status}`;
          try {
            const parsed = await response.json();
            if (parsed?.error) detail = parsed.error;
          } catch { /* keep the status text */ }
          throw new Error(`保存到文件失败：${detail}`);
        }
        return;
      }
    }

    // --------------------------------------------------------------- utilities

    function moveItem(list, from, to) {
      if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
      const next = list.slice();
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    }

    function pickLocalized(value) {
      if (typeof value === 'string') return value;
      if (value && typeof value === 'object') {
        return value.zh || value['zh-CN'] || value.en || '';
      }
      return '';
    }

    function labelOf(bundle, fallbackName) {
      const title = pickLocalized(bundle?.meta?.title);
      return title || bundle?.name || fallbackName || '未命名插件';
    }

    function describeOf(bundle) {
      return pickLocalized(bundle?.meta?.description) || bundle?.description || '';
    }

    // ------------------------------------------------------ update detection

    /**
     * Compare two semver-like strings (e.g. "0.4.1" vs "0.4.2").
     * Returns > 0 if a > b, < 0 if a < b, 0 if equal.
     */
    function compareVersions(a, b) {
      const clean = (v) => String(v ?? '').trim().replace(/^v/i, '').split('-')[0].split('.');
      const pa = clean(a);
      const pb = clean(b);
      const len = Math.max(pa.length, pb.length);
      for (let i = 0; i < len; i += 1) {
        const na = parseInt(pa[i] ?? '0', 10);
        const nb = parseInt(pb[i] ?? '0', 10);
        if (Number.isNaN(na) || Number.isNaN(nb)) {
          const sa = pa[i] ?? '';
          const sb = pb[i] ?? '';
          if (sa !== sb) return sa > sb ? 1 : -1;
        } else if (na !== nb) {
          return na - nb;
        }
      }
      return 0;
    }

    /**
     * Extract version & update metadata for one bundle from the probed update map.
     *
     * DSH itself decides what a bundle can do: `listBundles()` sets `update` to
     * `'registry'` for a third-party profile dependency stored as a registry spec,
     * `'git'` for one pinned to a full commit, and leaves it absent otherwise.
     * Only `registry` bundles can be asked for newer versions at all.
     *
     * Returns null when there is nothing to show, or:
     *   { current: string, latest: string, registry: string|null, canDirectUpdate: boolean }
     */
    function extractUpdateInfo(bundle, extraMap) {
      if (!bundle || !bundle.name) return null;
      const extra = extraMap && typeof extraMap === 'object' ? extraMap[bundle.name] : null;
      if (!extra) return null;

      const current = String(extra.current ?? bundle.version ?? bundle.installedVersion ?? '').trim();
      const latest = String(extra.latest ?? '').trim();
      if (!latest) return null;
      if (current && compareVersions(latest, current) <= 0) return null;

      // A plugin must never install itself: `updateBundle` rewrites `node_modules`
      // under the running app, so the panel that started the install is reloaded
      // out from under it and the install never finishes cleanly. The row still
      // shows both versions, but its button opens the official detail page, which
      // is DSH's own page and survives its own update.
      const self = bundle.name === SELF_PACKAGE;

      // `updateBundle` needs the exact target version, a registry spec, and no
      // plugin-management restriction — `listBundles` already answers the first two.
      const canDirectUpdate = !self
        && bundle.update === 'registry'
        && bundle.readOnlyReason === undefined;

      return {
        current: current || '当前版本',
        latest,
        registry: extra.registry ?? null,
        canDirectUpdate,
        self,
      };
    }

    /**
     * The update-available list for one bundle, as `pluginManager.listVersions`
     * reports it: `{ status: 'listed', installed, registry, versions: [...] }`
     * or `{ status: 'refused', problem, reason }`.
     *
     * Picks the same target the official plugins page would: the newest version
     * that is a bundle, compatible with this DSH, not deprecated, not a prerelease.
     */
    function pickTargetVersion(list) {
      if (!list || list.status !== 'listed' || !Array.isArray(list.versions)) return null;
      const usable = (version) => Boolean(version)
        && version.bundle === true
        && version.incompatible === undefined
        && version.deprecated === undefined;
      const stable = list.versions.filter((version) => usable(version) && version.prerelease !== true)[0];
      const fallback = list.versions.filter(usable)[0];
      const target = stable ?? fallback;
      if (!target) return null;
      return {
        latest: target.version,
        // `installed` is what this profile has; leave it undefined when the
        // registry did not echo it so `extractUpdateInfo` can fall back to the row.
        current: list.installed || undefined,
        registry: list.registry ?? null,
        prerelease: target.prerelease === true,
      };
    }

    /**
     * Ask the official pluginManager for the newer published versions of every
     * registry-updatable bundle. Reads only `update === 'registry'` rows — DSH
     * offers no "list everything new" call, and official bundles follow the DSH
     * version so they are never listed.
     *
     * Never throws and never blocks the inventory: a bundle whose lookup fails is
     * simply left out, so a flaky registry degrades to "no update badges".
     *
     * `onSettled(done, total, found)` fires once per answered lookup so the panel
     * can say "checking 3/7" instead of showing a silent gap.
     */
    async function probeRemoteUpdates(remote, bundles, onSettled) {
      if (!remote || typeof remote.listVersions !== 'function' || !Array.isArray(bundles)) {
        return { map: {}, total: 0, answered: 0 };
      }
      const targets = bundles.filter((bundle) => bundle?.name && bundle.update === 'registry');
      if (targets.length === 0) return { map: {}, total: 0, answered: 0 };
      const map = {};
      let answered = 0;
      await Promise.all(targets.map(async (bundle) => {
        try {
          const res = await remote.listVersions(bundle.name, {});
          const list = res?.ok ? res.value : null;
          const target = pickTargetVersion(list);
          if (target) map[bundle.name] = target;
          if (list) answered += 1;
        } catch {
          // A registry that timed out simply leaves this row without a badge.
        }
        if (typeof onSettled === 'function') onSettled(answered, targets.length, Object.keys(map).length);
      }));
      return { map, total: targets.length, answered };
    }

    // --------------------------------------------------------- linear svg icons

    const SVG_PROPS = {
      width: 15, height: 15, viewBox: '0 0 24 24', 'aria-hidden': true,
      fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    };

    const ICONS = {
      add: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'v', d: 'M12 5v14' }),
        h('path', { key: 'h', d: 'M5 12h14' }),
      ]),
      refresh: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'a', d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('path', { key: 'b', d: 'M21 3v6h-6' }),
      ]),
      unfold: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'u', d: 'M7 9l5-5 5 5' }),
        h('path', { key: 'd', d: 'M7 15l5 5 5-5' }),
      ]),
      fold: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'u', d: 'M7 4l5 5 5-5' }),
        h('path', { key: 'd', d: 'M7 20l5-5 5 5' }),
      ]),
      search: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('circle', { key: 'c', cx: 11, cy: 11, r: 7 }),
        h('path', { key: 'l', d: 'M20 20l-3.8-3.8' }),
      ]),
      save: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'b', d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z' }),
        h('path', { key: 'i1', d: 'M17 21v-8H7v8' }),
        h('path', { key: 'i2', d: 'M7 3v5h8' }),
      ]),
      bolt: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'p', d: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z' }),
      ]),
      chevronRight: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'p', d: 'M9 6l6 6-6 6' }),
      ]),
      lock: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('rect', { key: 'r', x: 5, y: 11, width: 14, height: 10, rx: 2 }),
        h('path', { key: 'a', d: 'M8 11V7a4 4 0 0 1 8 0v4' }),
      ]),
      lockOpen: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('rect', { key: 'r', x: 5, y: 11, width: 14, height: 10, rx: 2 }),
        h('path', { key: 'a', d: 'M8 11V7a4 4 0 0 1 7.6-1.6' }),
      ]),
      more: (size = 15) => h('svg', { ...SVG_PROPS, width: size, height: size, fill: 'currentColor', stroke: 'none' }, [
        h('circle', { key: '1', cx: 6, cy: 12, r: 1.6 }),
        h('circle', { key: '2', cx: 12, cy: 12, r: 1.6 }),
        h('circle', { key: '3', cx: 18, cy: 12, r: 1.6 }),
      ]),
      northEast: (size = 13) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'a', d: 'M7 17L17 7' }),
        h('path', { key: 'b', d: 'M9 7h8v8' }),
      ]),
      update: (size = 13) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'a', d: 'M12 19V5' }),
        h('path', { key: 'b', d: 'M6 11l6-6 6 6' }),
      ]),
      tag: (size = 13) => h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }, [
        h('path', { key: 'p', d: 'M3 3.5h4.2l1.6 1.9h4v6.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z' }),
        h('circle', { key: 'c', cx: 6.6, cy: 9.1, r: 1.15 }),
        h('path', { key: 's', d: 'M7.5 9.9l4.1 3' }),
      ]),
      note: (size = 13) => h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }, [
        h('path', { key: 'b', d: 'M2.5 3.5h11v9h-11z' }),
        h('path', { key: 'l1', d: 'M5 6.5h6' }),
        h('path', { key: 'l2', d: 'M5 9h4' }),
      ]),
      remove: (size = 13) => h('svg', { ...SVG_PROPS, width: size, height: size }, [
        h('path', { key: 'a', d: 'M9 14l-5-5 5-5' }),
        h('path', { key: 'b', d: 'M4 9h10.5a4.5 4.5 0 0 1 0 9H11' }),
      ]),
    };

    // -------------------------------------------------------------------- view

    function GroupsView(props) {
      const openPackage = typeof props?.openPackage === 'function' ? props.openPackage : null;

      const [phase, setPhase] = useState('loading');
      const [bundles, setBundles] = useState([]);
      const [pluginRows, setPluginRows] = useState({});
      const [updateMap, setUpdateMap] = useState({});
      /** Where the version probe stands: 'idle' | 'probing' | 'done' | 'none'. */
      const [updatePhase, setUpdatePhase] = useState('idle');
      const [updateProgress, setUpdateProgress] = useState({ done: 0, total: 0, found: 0 });
      const [notice, setNotice] = useState(null);
      const [layout, setLayout] = useState(EMPTY);
      const [busy, setBusy] = useState({});
      const [applying, setApplying] = useState(null);
      const [groupApplying, setGroupApplying] = useState(null);

      /** Which preset menu is open: null | 'save' | 'apply'. */
      const [presetMenu, setPresetMenu] = useState(null);
      /** Which group's "..." overflow menu is open: groupId | null. */
      const [groupMenu, setGroupMenu] = useState(null);

      const [presetEdit, setPresetEdit] = useState(null);
      const [picker, setPicker] = useState(null);
      const [drag, setDrag] = useState(null);
      const [editing, setEditing] = useState(null);
      const [mode, setMode] = useState('');
      const [noting, setNoting] = useState(null);
      const [marking, setMarking] = useState(null);
      const [query, setQuery] = useState('');
      const [tagDraft, setTagDraft] = useState(null);

      useEffect(() => {
        if (!presetMenu && !groupMenu) return undefined;
        const close = (event) => {
          const target = event.target;
          if (target instanceof Element && (target.closest('.pgv-menu-wrap') || target.closest('.pgv-gmenu-wrap'))) return;
          setPresetMenu(null);
          setGroupMenu(null);
        };
        document.addEventListener('mousedown', close);
        return () => document.removeEventListener('mousedown', close);
      }, [presetMenu, groupMenu]);

      const [openGroups, setOpenGroups] = useState({});

      const layoutRef = useRef(EMPTY);
      const saveTimer = useRef(null);

      const scheduleSave = useCallback((next) => {
        layoutRef.current = next;
        if (saveTimer.current) clearTimeout(saveTimer.current);
        saveTimer.current = setTimeout(() => {
          persistLayout(next).catch((error) => {
            setNotice({ kind: 'error', text: String(error?.message ?? error) });
          });
        }, 350);
      }, []);

      const applyLayout = useCallback((updater) => {
        setLayout((prev) => {
          const next = typeof updater === 'function' ? updater(prev) : updater;
          scheduleSave(next);
          return next;
        });
      }, [scheduleSave]);

      const readInventory = useCallback(async () => {
        const remote = pluginManagerRemote();
        if (!remote) {
          setPhase('no-remote');
          return;
        }
        try {
          // The bundle list has to arrive first: only it says which rows DSH can
          // update from a registry, and that is what the version probe asks about.
          const [bundleRes, pluginRes] = await Promise.all([
            remote.listBundles({}), // DSH 0.3 requires an options argument for the full list.
            remote.listPlugins(),
          ]);
          if (!bundleRes?.ok || !pluginRes?.ok) {
            setPhase('error');
            setNotice({ kind: 'error', text: '官方插件清单读取失败。' });
            return;
          }
          const bundleList = Array.isArray(bundleRes.value) ? bundleRes.value : [];
          const rows = Array.isArray(pluginRes.value) ? pluginRes.value : [];
          const byEntryId = {};
          for (const row of rows) {
            if (row?.entryId) byEntryId[row.entryId] = row;
          }
          setBundles(bundleList);
          setPluginRows(byEntryId);
          setPhase('ready');
        } catch (error) {
          setPhase('error');
          setNotice({ kind: 'error', text: String(error?.message ?? error) });
        }
      }, []);

      /**
       * Ask the registry which of the installed plugins have a newer version.
       *
       * Only ever runs when the user asks: every update check is one network round
       * trip per updatable bundle, and running it on page load made a slow registry
       * look like a slow page. The result is kept in `updateMap` until the next
       * explicit check, so badges never shift under the user's hands.
       */
      const probeUpdates = useCallback(async (silent) => {
        const remote = pluginManagerRemote();
        if (!remote) return;
        setUpdatePhase('probing');
        setUpdateProgress({ done: 0, total: 0, found: 0 });
        try {
          const probe = await probeRemoteUpdates(remote, bundles, (done, total, found) => {
            setUpdateProgress({ done, total, found });
          });
          setUpdateMap(probe?.map && typeof probe.map === 'object' ? probe.map : {});
          setUpdatePhase('done');
          if (!silent) {
            const found = Object.keys(probe?.map ?? {}).length;
            setNotice(found > 0
              ? { kind: 'ok', text: `检查完成：${found} 个插件可以更新。` }
              : { kind: 'ok', text: '检查完成：都是最新版。' });
          }
        } catch {
          setUpdateMap({});
          setUpdatePhase('done');
          if (!silent) setNotice({ kind: 'warn', text: '检查更新时没能问通官方仓库，稍后再试。' });
        }
      }, [bundles]);

      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const stored = await fetchLayout();
            if (!alive) return;
            setLayout(stored);
            layoutRef.current = stored;
            setMode(storageMode ?? '');
          } catch (error) {
            if (!alive) return;
            setNotice({ kind: 'error', text: String(error?.message ?? error) });
          }
          await readInventory();
        })();
        return () => {
          alive = false;
          if (saveTimer.current) clearTimeout(saveTimer.current);
        };
      }, [readInventory]);

      // ---------------------------------------------------------- derived data

      const groups = useMemo(() => {
        const list = Array.isArray(layout.groups) ? layout.groups : [];
        const order = Array.isArray(layout.order) ? layout.order : [];
        const byId = new Map(list.map((group) => [group.id, group]));
        const ordered = [];
        for (const id of order) {
          const group = byId.get(id);
          if (group) { ordered.push(group); byId.delete(id); }
        }
        for (const group of byId.values()) ordered.push(group);
        return ordered;
      }, [layout.groups, layout.order]);

      const bundleByName = useMemo(() => {
        const map = new Map();
        for (const bundle of bundles) {
          if (bundle?.name) map.set(bundle.name, bundle);
        }
        return map;
      }, [bundles]);

      const updateInfoOf = useCallback(
        (bundle) => {
          const info = extractUpdateInfo(bundle, updateMap);
          if (!info) return null;
          // "Ignore this update" is stored as package -> the exact version that was
          // skipped, so a later release (a different `latest`) shows up again.
          const ignored = (layout.ignores ?? {})[bundle.name];
          if (ignored && ignored === info.latest) return { ...info, ignored: true };
          return info;
        },
        [updateMap, layout.ignores],
      );

      /** Everything the user can act on: newer version, not swept under the rug. */
      const pendingUpdates = useCallback(
        (list) => list
          .map((bundle) => ({ bundle, info: updateInfoOf(bundle) }))
          .filter((entry) => entry.info && !entry.info.ignored),
        [updateInfoOf],
      );

      // The queue outlives this component (see `updateSession` above), so the
      // report is read back on mount instead of being rebuilt from local state.
      const [batch, setBatch] = useState(() => readUpdateSession());
      const [batchOpen, setBatchOpen] = useState(true);
      const [copied, setCopied] = useState(null);
      const wasRunning = useRef(updateSession.running);

      useEffect(() => {
        const watcher = (snapshot) => {
          setBatch(snapshot);
          // A run that finished while this panel was closed still needs the list
          // refreshed: the versions were installed, but nothing here re-read them.
          const running = Boolean(snapshot?.running);
          if (wasRunning.current && !running) readInventory();
          wasRunning.current = running;
        };
        updateWatchers.add(watcher);
        watcher(readUpdateSession());
        return () => {
          updateWatchers.delete(watcher);
        };
      }, [readInventory]);

      /** Drop one finished entry from the badge list so the count stays honest. */
      const clearFromUpdateMap = useCallback((bundleName) => {
        setUpdateMap((prev) => {
          if (!prev || !(bundleName in prev)) return prev;
          const next = { ...prev };
          delete next[bundleName];
          return next;
        });
      }, []);

      /**
       * Update a single plugin by putting it through the same queue a batch run
       * uses. One install is still a queue of one: it gets the same progress
       * report, the same per-plugin line and the same "copy the error" button,
       * and — because the queue lives outside this component — a single install
       * also survives a page switch. A separate code path for "just this one"
       * used to show nothing but a spinner on the row, which looked like a hang.
       */
      const updateBundle = useCallback(async (bundleName) => {
        if (updateSession.running) {
          // The queue is single-file: say so instead of swallowing the click.
          setBatchOpen(true);
          setNotice({ kind: 'warn', text: '正在更新别的插件，这一轮结束了再点它。' });
          return;
        }
        const info = updateInfoOf(bundleByName.get(bundleName) ?? { name: bundleName });
        if (!info?.latest) {
          setNotice({ kind: 'warn', text: '没查到它该升到哪个版本，请重新检查更新。' });
          return;
        }
        if (!info.canDirectUpdate) {
          if (openPackage) openPackage(bundleName);
          return;
        }
        const bundle = bundleByName.get(bundleName);
        setBatchOpen(true);
        setNotice(null);
        await runUpdateQueue([{
          name: bundleName,
          label: labelOf(bundle, bundleName),
          from: info.current,
          to: info.latest,
          registry: info.registry,
        }]);
        const finished = updateSession.entries.find((row) => row.name === bundleName);
        if (finished?.ok) {
          clearFromUpdateMap(bundleName);
          setBundles((prev) => prev.map((entry) => (
            entry.name === bundleName ? { ...entry, version: finished.to } : entry
          )));
        }
        await readInventory();
      }, [bundleByName, clearFromUpdateMap, openPackage, readInventory, updateInfoOf]);

      const lockReasonOf = useCallback((bundle) => {
        if (!bundle) return null;
        if (bundle.name === SELF_PACKAGE) {
          return {
            code: 'self',
            label: '本体',
            text: '这是插件分组视图自己。它不能在自己的界面里关掉自己，请到官方插件页操作',
          };
        }
        if (bundle.availability === 'missing') {
          return {
            code: 'missing',
            label: '未安装',
            text: '这个插件还没有安装，装好之后才能开关',
          };
        }
        if (bundle.readOnlyReason === 'management-required') {
          return {
            code: 'management-required',
            label: '内核',
            text: '这是 DSH 内核自带的插件，由官方管理，不能在这里单独开关',
          };
        }
        if (bundle.readOnlyReason === 'unaddressable') {
          return {
            code: 'unaddressable',
            label: '受保护',
            text: '这个插件没有可切换的入口，无法在这里开关',
          };
        }
        return null;
      }, []);

      function componentPartsOf(bundle) {
        const all = Array.isArray(bundle?.rows) ? bundle.rows : [];
        const addressable = all.filter((row) => (
          row
          && typeof row.entryId === 'string'
          && row.readOnlyReason !== 'management-required'
          && row.readOnlyReason !== 'unaddressable'
        ));
        if (addressable.length === 0) return null;
        const sleeping = addressable.filter((row) => !pluginRows[row.entryId]?.enabled);
        return {
          total: addressable.length,
          on: addressable.length - sleeping.length,
          sleeping,
        };
      }

      function healthOf(on, total) {
        if (total === 0) return 'empty';
        if (on === total) return 'all';
        if (on === 0) return 'none';
        return 'partial';
      }

      // The saved switch and the Host compatibility verdict are independent.
      function issueOf(bundle) {
        const error = bundle?.error;
        if (!error) return null;
        let label = '插件异常';
        const details = [];
        if (error.code === 'incompatible-version') {
          label = '版本不兼容';
          for (const item of error.incompatible ?? []) {
            const ranges = [...new Set(Object.values(item.requirements ?? {}))];
            if (item.runtimeVersion) details.push(`当前 DSH ${item.runtimeVersion}`);
            if (ranges.length) details.push(`${item.name ?? bundle.name} 要求 ${ranges.join('、')}`);
          }
        } else if (error.code === 'unsupported-platform') {
          label = '平台不支持';
          if (error.platforms?.length) details.push(`支持平台 ${error.platforms.join('、')}`);
        } else if (error.code === 'not-bundle') {
          label = '插件包无效';
        }
        if (error.diagnostic) details.push(error.diagnostic);
        if (!details.length && error.code) details.push(error.code);
        return { key: 'bundle-error', kind: 'broken', label, text: [label, ...details].join('\n') };
      }

      function issueCountBadge(items) {
        const count = items.filter((item) => item?.error).length;
        return count ? h('span', { key: 'issues', className: 'pgv-badge is-broken' }, `异常 ${count}`) : null;
      }

      const badgesOf = useCallback((bundle) => {
        if (!bundle) return [];
        const badges = [];
        const issue = issueOf(bundle);
        if (issue) badges.push(issue);
        const guard = lockReasonOf(bundle);
        if (guard) {
          badges.push({
            key: guard.code,
            label: guard.label,
            text: guard.text,
            kind: guard.code === 'missing' ? 'muted' : 'locked',
          });
        }
        if (bundle.official === true) {
          badges.push({
            key: 'official',
            label: '官方',
            text: 'DSH 官方提供的插件',
            kind: 'official',
          });
        }
        if (bundle.availability === 'installation' && bundle.optional === true) {
          badges.push({
            key: 'experimental',
            label: '实验',
            text: '随 DSH 安装提供的可选实验插件，可以在这里开关',
            kind: 'muted',
          });
        }

        const parts = componentPartsOf(bundle);
        if (parts) {
          const health = healthOf(parts.on, parts.total);
          const sleeping = parts.sleeping
            .map((row) => row.rowId || row.moduleName || row.entryId)
            .join('、');
          const texts = sleeping
            ? `插件开着，${parts.total} 个组件里跑了 ${parts.on} 个，没跑的是：${sleeping}`
            : `插件的 ${parts.total} 个组件全部运行中`;
          const kinds = { all: 'ok-count', partial: 'partial-count', none: 'broken', empty: 'muted' };
          badges.push({
            key: 'components',
            label: `组件 ${parts.on}/${parts.total}`,
            text: texts,
            kind: bundle.enabled === false && parts.on === 0
              ? 'off-count'
              : kinds[health],
            quiet: parts.total === 1 && parts.on === 1,
          });
        }
        return badges;
      }, [lockReasonOf, pluginRows]);

      const OTHER_RUN_SHAPES = new Set([
        '@deepseek-ai/dsh-acp-app',
        '@deepseek-ai/dsh-headless',
        '@deepseek-ai/dsh-sdk-app',
        '@deepseek-ai/dsh-sdk-minimal',
        '@deepseek-ai/dsh-sdk-minimal-sdk',
      ]);

      const listed = useMemo(() => bundles.filter((bundle) => {
        if (!bundle?.name) return false;
        // 官方自带的一律不显示。两条判据都不含包名清单：
        //   official 标记 —— 官方可选/实验包；
        //   @deepseek-ai/ 作用域 —— 兜住 official=false 的运行骨架
        //   （dsh-base / dsh-web-app / dsh-desktop-host / dsh-sdk-preset /
        //    dsh-acp-app / dsh-headless）。DSH 升级增删实验包时这里不用改。
        if (bundle.official === true) return false;
        if (bundle.name.startsWith('@deepseek-ai/')) return false;
        if (bundle.readOnlyReason === 'management-required') return false;
        if (bundle.readOnlyReason === 'unaddressable') return false;
        if (OTHER_RUN_SHAPES.has(bundle.name)) return false;
        return true;
      }), [bundles]);

      const assignable = listed;

      const listedNames = useMemo(() => new Set(listed.map((bundle) => bundle.name)), [listed]);

      const groupedNames = useMemo(() => {
        const set = new Set();
        for (const group of groups) {
          for (const member of group.members ?? []) {
            // 老分组里可能还留着官方包的名字；它们不显示了，也不该再算进组内计数。
            if (listedNames.has(member)) set.add(member);
          }
        }
        return set;
      }, [groups, listedNames]);

      const ungrouped = useMemo(
        () => assignable.filter((bundle) => !groupedNames.has(bundle.name)),
        [assignable, groupedNames],
      );

      const lockedGroupMembers = useMemo(() => {
        const set = new Set();
        for (const group of groups) {
          if (!group.locked) continue;
          for (const member of group.members ?? []) set.add(member);
        }
        return set;
      }, [groups]);

      const isOpen = useCallback((id) => Boolean(openGroups[id]), [openGroups]);

      const thirdPartyCount = useMemo(
        () => listed.filter((bundle) => bundle.official !== true).length,
        [listed],
      );

      const updatableCount = useMemo(
        () => pendingUpdates(listed).length,
        [listed, pendingUpdates],
      );

      /**
       * The subset the toolbar can actually install in one go. A pending update
       * this plugin may not install itself — its own, or one DSH manages — still
       * counts in `updatableCount` (the row keeps its badge) but must not sit
       * behind a primary button that would only produce a warning on click.
       */
      const directCount = useMemo(
        () => pendingUpdates(listed).filter((entry) => entry.info.canDirectUpdate).length,
        [listed, pendingUpdates],
      );

      /** Newer versions that exist but were explicitly skipped by the user. */
      const ignoredCount = useMemo(
        () => listed.filter((bundle) => Boolean(updateInfoOf(bundle)?.ignored)).length,
        [listed, updateInfoOf],
      );

      /** Skip this exact release: a newer one brings the badge back. */
      const ignoreUpdate = useCallback((bundleName, version) => {
        if (!bundleName || !version) return;
        applyLayout((prev) => ({
          ...prev,
          ignores: { ...(prev.ignores ?? {}), [bundleName]: version },
        }));
      }, [applyLayout]);

      const unignoreUpdate = useCallback((bundleName) => {
        if (!bundleName) return;
        applyLayout((prev) => {
          const next = { ...(prev.ignores ?? {}) };
          delete next[bundleName];
          return { ...prev, ignores: next };
        });
      }, [applyLayout]);

      /**
       * Update every plugin with a pending update, one after another.
       *
       * The queue itself runs in `runUpdateQueue`, outside React, so leaving the
       * panel does not kill it: switching tabs used to unmount this view, drop
       * every piece of progress, and make a running install look like it failed.
       * Everything below only decides *what* to enqueue and then records results.
       */
      const updateAll = useCallback(async () => {
        if (updateSession.running) return;
        const pending = pendingUpdates(listed);
        const queue = pending.filter((entry) => entry.info.canDirectUpdate);
        if (queue.length === 0) {
          const selfPending = pending.some((entry) => entry.info.self);
          setNotice({
            kind: 'warn',
            text: pending.length > 0
              ? (selfPending
                ? '要更新的插件得在官方插件页更新，这里只能看。'
                : '有更新的插件都得去官方详情页更新，这里没有能直接更新的。')
              : '没有可更新的插件。',
          });
          return;
        }
        const items = queue.map((entry) => ({
          name: entry.bundle.name,
          label: labelOf(entry.bundle, entry.bundle.name),
          from: entry.info.current,
          to: entry.info.latest,
          registry: entry.info.registry,
        }));
        setBatchOpen(true);
        setNotice(null);

        await runUpdateQueue(items);

        // Pick the fresh versions out of the report and drop their badges; a full
        // re-read follows once, because everything above already came from DSH and
        // re-querying between items would flicker the whole page.
        const installed = new Map(
          updateSession.entries.filter((row) => row.ok).map((row) => [row.name, row.to]),
        );
        for (const name of installed.keys()) clearFromUpdateMap(name);
        if (installed.size > 0) {
          setBundles((prev) => prev.map((bundle) => (
            installed.has(bundle.name) ? { ...bundle, version: installed.get(bundle.name) } : bundle
          )));
        }
        await readInventory();
      }, [clearFromUpdateMap, listed, pendingUpdates, readInventory]);

      function componentTallyOf(memberNames) {
        let on = 0;
        let total = 0;
        const offenders = [];
        for (const name of memberNames) {
          const bundle = bundleByName.get(name);
          if (!bundle) continue;
          const parts = componentPartsOf(bundle);
          if (!parts) continue;
          on += parts.on;
          total += parts.total;
          if (parts.sleeping.length > 0 && bundle.enabled !== false) {
            offenders.push(`${labelOf(bundle, name)}（缺 ${parts.sleeping.length}）`);
          }
        }
        return { on, total, offenders };
      }

      // -------------------------------------------------------------- mutations

      const toggleBundle = useCallback(async (name, enabled) => {
        const remote = pluginManagerRemote();
        if (!remote) {
          setNotice({ kind: 'error', text: '读不到官方插件管理接口，无法切换。' });
          return;
        }
        setBusy((prev) => ({ ...prev, [name]: true }));
        setNotice(null);
        try {
          const result = await remote.setBundleEnabled(name, enabled);
          if (!result?.ok) {
            setNotice({ kind: 'error', text: `切换失败：${result?.error?.message ?? '官方接口拒绝'}` });
            return;
          }
          const application = result.value?.application;
          if (application === 'applied' || application === 'restart-required') {
            setBundles((prev) => prev.map((bundle) => (
              bundle.name === name ? { ...bundle, enabled } : bundle
            )));
            if (application === 'restart-required') {
              setNotice({ kind: 'warn', text: '已保存，但需要重启 DSH 才完全生效。' });
            }
          } else if (application === 'failed') {
            setNotice({ kind: 'error', text: `切换失败：${result.value?.error?.code ?? '未知原因'}` });
          } else if (application === 'overridden') {
            setNotice({ kind: 'warn', text: '已保存，但被更高优先级的配置层覆盖。' });
          }
        } catch (error) {
          setNotice({ kind: 'error', text: String(error?.message ?? error) });
        } finally {
          setBusy((prev) => { const next = { ...prev }; delete next[name]; return next; });
        }
      }, []);

      const batchSetInGroup = useCallback(async (group, enabled) => {
        const remote = pluginManagerRemote();
        if (!remote) {
          setNotice({ kind: 'error', text: '读不到官方插件管理接口，无法切换。' });
          return;
        }
        if (!group || group.locked) return;
        const lockedMembers = new Set();
        for (const other of groups) {
          if (!other.locked) continue;
          for (const member of other.members ?? []) lockedMembers.add(member);
        }
        const plan = [];
        for (const name of group.members ?? []) {
          if (lockedMembers.has(name)) continue;
          const bundle = bundleByName.get(name);
          if (!bundle || bundle.enabled === undefined) continue;
          if (lockReasonOf(bundle)) continue;
          if (bundle.enabled === enabled) continue;
          plan.push(bundle);
        }
        if (plan.length === 0) {
          setNotice({ kind: 'ok', text: `「${group.name}」里的插件都已${enabled ? '启用' : '停用'}，没有需要改动的。` });
          return;
        }
        setGroupApplying({ id: group.id, done: 0, total: plan.length, enabled });
        setNotice(null);
        let changed = 0;
        let failed = 0;
        let restart = false;
        const step = () => setGroupApplying((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
        try {
          for (const bundle of plan) {
            setBusy((prev) => ({ ...prev, [bundle.name]: true }));
            try {
              const result = await remote.setBundleEnabled(bundle.name, enabled);
              const application = result?.ok ? result.value?.application : null;
              if (application === 'applied' || application === 'restart-required') {
                changed += 1;
                if (application === 'restart-required') restart = true;
                setBundles((prev) => prev.map((entry) => (
                  entry.name === bundle.name ? { ...entry, enabled } : entry
                )));
              } else {
                failed += 1;
              }
            } catch {
              failed += 1;
            } finally {
              setBusy((prev) => { const next = { ...prev }; delete next[bundle.name]; return next; });
              step();
            }
          }
        } finally {
          setGroupApplying(null);
        }
        const parts = [`${enabled ? '已启用' : '已停用'}「${group.name}」里的 ${changed} 个插件`];
        if (failed > 0) parts.push(`${failed} 个没改成（可能被更高优先级覆盖，或用不了）`);
        if (restart) parts.push('部分改动要重启 DSH 才完全生效');
        setNotice({ kind: failed > 0 ? 'warn' : 'ok', text: parts.join('，') + '。' });
        await readInventory();
      }, [bundleByName, groups, lockReasonOf, readInventory]);

      // ------------------------------------------------------------- presets

      const presetScope = useCallback(() => listed.filter((bundle) => (
        bundle?.name
        && bundle.enabled !== undefined
        && !lockReasonOf(bundle)
      )), [listed, lockReasonOf]);

      const snapshotOf = useCallback(() => {
        const states = {};
        const components = {};
        for (const bundle of presetScope()) {
          states[bundle.name] = Boolean(bundle.enabled);
          const parts = componentPartsOf(bundle);
          if (!parts) continue;
          for (const row of (bundle.rows ?? [])) {
            if (!row || typeof row.entryId !== 'string') continue;
            const live = pluginRows[row.entryId];
            if (!live) continue;
            components[row.entryId] = Boolean(live.enabled);
          }
        }
        const present = Object.fromEntries(listed.filter((bundle) => bundle?.name).map((bundle) => [bundle.name, true]));
        return {
          present,
          states,
          components,
          groups: (layout.groups ?? []).map((group) => ({
            id: group.id,
            name: group.name,
            accent: group.accent ?? '',
            members: [...(group.members ?? [])],
            locked: Boolean(group.locked),
          })),
          order: [...(layout.order ?? [])],
          notes: { ...(layout.notes ?? {}) },
          tags: JSON.parse(JSON.stringify(layout.tags ?? {})),
        };
      }, [layout.groups, layout.notes, layout.order, layout.tags, pluginRows, presetScope, listed]);

      function presetLabel(preset, slot) {
        if (preset?.name) return `预设「${preset.name}」`;
        const ids = Object.keys(layout.presets ?? {});
        const at = ids.indexOf(slot);
        return `预设 ${at >= 0 ? at + 1 : '?'}`;
      }

      const savePreset = useCallback((slot) => {
        const snap = snapshotOf();
        const count = Object.keys(snap.states).length;
        if (count === 0 && snap.groups.length === 0) {
          setNotice({ kind: 'warn', text: '现在没有可保存的内容，预设没保存。' });
          return false;
        }
        applyLayout((prev) => ({
          ...prev,
          presets: {
            ...(prev.presets ?? {}),
            [slot]: {
              name: (prev.presets ?? {})[slot]?.name ?? '',
              at: new Date().toISOString(),
              ...snap,
            },
          },
        }));
        const onCount = Object.values(snap.states).filter(Boolean).length;
        const kept = (layout.presets ?? {})[slot];
        setNotice({
          kind: 'ok',
          text: `已保存到${presetLabel(kept, slot)}：`
            + `${onCount}/${count} 个插件开着 · ${snap.groups.length} 个分组 · `
            + `${Object.keys(snap.components).length} 个组件 · ${Object.keys(snap.notes).length} 条备注 · `
            + `${Object.keys(snap.tags).length} 组标签。`,
        });
        return true;
      }, [applyLayout, layout.presets, snapshotOf]);

      const applyPreset = useCallback(async (slot) => {
        const preset = (layout.presets ?? {})[slot];
        if (!preset) return;
        const remote = pluginManagerRemote();
        if (!remote) {
          setNotice({ kind: 'error', text: '读不到官方插件管理接口，没法恢复预设。' });
          return;
        }

        const scope = presetScope();
        const switchPlan = [];
        for (const bundle of scope) {
          if (!(bundle.name in preset.states)) continue;
          if (Boolean(bundle.enabled) === preset.states[bundle.name]) continue;
          switchPlan.push(bundle.name);
        }

        const componentPlan = [];
        for (const bundle of scope) {
          if (!(bundle.name in preset.states)) continue;
          if (preset.states[bundle.name] !== true) continue;
          for (const row of (bundle.rows ?? [])) {
            if (!row || typeof row.entryId !== 'string') continue;
            if (row.readOnlyReason === 'management-required' || row.readOnlyReason === 'unaddressable') continue;
            if (!(row.entryId in preset.components)) continue;
            const live = pluginRows[row.entryId];
            if (!live) continue;
            if (Boolean(live.enabled) === preset.components[row.entryId]) continue;
            componentPlan.push({ entryId: row.entryId, bundle: bundle.name, on: preset.components[row.entryId] });
          }
        }

        const snapGroups = Array.isArray(preset.groups) ? preset.groups : null;
        const notes = preset.notes ?? {};
        const tags = preset.tags ?? {};
        const hasAnnotations = Object.keys(notes).length > 0 || Object.keys(tags).length > 0;
        const total = switchPlan.length + componentPlan.length;

        const layoutAlreadyMatches = !snapGroups || (
          (layout.groups ?? []).length === snapGroups.length
          && snapGroups.every((saved, index) => {
            const live = (layout.groups ?? [])[index];
            if (!live || live.id !== saved.id) return false;
            if (live.name !== saved.name) return false;
            if (Boolean(live.locked) !== Boolean(saved.locked)) return false;
            const savedMembers = (saved.members ?? []).join('\u0000');
            const liveMembers = (live.members ?? []).join('\u0000');
            return savedMembers === liveMembers;
          })
          && (layout.order ?? []).join('\u0000') === (preset.order ?? []).join('\u0000')
        );
        const annotationsAlreadyMatch = !hasAnnotations || (
          JSON.stringify(layout.notes ?? {}) === JSON.stringify(notes)
          && JSON.stringify(layout.tags ?? {}) === JSON.stringify(tags)
        );
        if (total === 0 && layoutAlreadyMatches && annotationsAlreadyMatch) {
          setNotice({ kind: 'ok', text: '当前状态和这个预设一致，不需要改动。' });
          return;
        }

        const willTurnOn = switchPlan.filter((name) => preset.states[name] === true).length;
        const willTurnOff = switchPlan.length - willTurnOn;
        if (snapGroups || total > 0) {
          const lines = [
            `恢复${presetLabel(preset, slot)}会做这些事：`,
            `· 改 ${total} 处开关（启用 ${willTurnOn} 个插件、停用 ${willTurnOff} 个，组件 ${componentPlan.length} 个）`,
          ];
          if (snapGroups) {
            lines.push(`· 用预设里的 ${snapGroups.length} 个分组覆盖现在的 ${(layout.groups ?? []).length} 个分组`);
          }
          if (hasAnnotations) lines.push('· 恢复备注和标签');
          lines.push('');
          lines.push('开着的插件会被打开、关着的会被关掉，完全回到存预设那一刻的样子。');
          if (snapGroups) {
            lines.push('现在新建的分组会被替换掉；预设之后新装的插件会留在「未分组」。');
          }
          if (!window.confirm(lines.join('\n'))) return;
        }

        const startedAt = Date.now();
        setApplying({ slot, done: 0, total, label: '', phase: 'switches' });
        setNotice(null);

        const tick = () => new Promise((resolve) => setTimeout(resolve, 16));
        const step = (label) => setApplying((prev) => (prev
          ? { ...prev, done: prev.done + 1, label }
          : prev));

        let changed = 0;
        let failed = 0;
        let restart = false;

        for (const name of switchPlan) {
          const bundle = bundleByName.get(name);
          const shown = bundle ? labelOf(bundle, name) : name;
          const on = preset.states[name];
          setApplying((prev) => (prev ? { ...prev, label: `${on ? '启用' : '停用'}「${shown}」` } : prev));
          setBusy((prev) => ({ ...prev, [name]: true }));
          try {
            const result = await remote.setBundleEnabled(name, on);
            const application = result?.ok ? result.value?.application : null;
            if (application === 'applied' || application === 'restart-required') {
              changed += 1;
              if (application === 'restart-required') restart = true;
              setBundles((prev) => prev.map((entry) => (
                entry.name === name ? { ...entry, enabled: on } : entry
              )));
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          } finally {
            setBusy((prev) => { const next = { ...prev }; delete next[name]; return next; });
            step(`${on ? '启用' : '停用'}「${shown}」`);
            await tick();
          }
        }

        for (const item of componentPlan) {
          setApplying((prev) => (prev
            ? { ...prev, phase: 'components', label: `${item.on ? '启用' : '停用'}「${item.bundle}」的组件` }
            : prev));
          try {
            const result = await remote.setPluginEnabled(item.entryId, item.on);
            const application = result?.ok ? result.value?.application : null;
            if (application === 'applied' || application === 'restart-required') {
              changed += 1;
              if (application === 'restart-required') restart = true;
              setPluginRows((prev) => (
                prev[item.entryId] ? { ...prev, [item.entryId]: { ...prev[item.entryId], enabled: item.on } } : prev
              ));
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          } finally {
            step(`${item.on ? '启用' : '停用'}「${item.bundle}」的组件`);
            await tick();
          }
        }

        const known = presenceOf(preset);
        let keptOut = 0;
        const nextGroups = [];
        for (const group of snapGroups ?? []) {
          const rebased = rebaseGroup(group, known);
          keptOut += rebased.dropped;
          nextGroups.push(rebased.group);
        }

        setApplying((prev) => (prev ? { ...prev, phase: 'layout', label: '分组与备注' } : prev));
        applyLayout((prev) => {
          const next = {
            ...prev,
            notes: { ...notes },
            tags: JSON.parse(JSON.stringify(tags)),
          };
          if (snapGroups) {
            const groupIds = new Set(nextGroups.map((group) => group.id));
            const order = (preset.order ?? []).filter((id) => groupIds.has(id));
            for (const group of nextGroups) {
              if (!order.includes(group.id)) order.push(group.id);
            }
            next.groups = nextGroups;
            next.order = order;
          }
          return next;
        });
        setOpenGroups({});

        const minVisible = total > 0 ? 0 : 520;
        const remaining = minVisible - (Date.now() - startedAt);
        if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
        setApplying(null);

        await readInventory();

        const parts = [`已恢复${presetLabel(preset, slot)}：改了 ${changed} 处开关`];
        if (snapGroups) parts.push(`分组换成预设里的 ${nextGroups.length} 个`);
        if (hasAnnotations) {
          parts.push(`${Object.keys(notes).length} 条备注、${Object.keys(tags).length} 组标签`);
        }
        if (keptOut > 0) parts.push(`${keptOut} 个已不在的插件没有放回分组`);
        if (failed > 0) parts.push(`${failed} 处没改成（可能被更高优先级覆盖，或用不了）`);
        if (restart) parts.push('部分改动要重启 DSH 才完全生效');
        setNotice({ kind: failed > 0 ? 'warn' : 'ok', text: parts.join('，') + '。' });
      }, [
        applyLayout, bundleByName, layout.groups, layout.presets, pluginRows,
        presetScope, readInventory,
      ]);

      const presetImpact = useCallback((preset) => {
        if (!preset) return null;
        const scope = presetScope();
        let switches = 0;
        let components = 0;
        for (const bundle of scope) {
          if (bundle.name in preset.states && Boolean(bundle.enabled) !== preset.states[bundle.name]) switches += 1;
          if (!(bundle.name in preset.states) || preset.states[bundle.name] !== true) continue;
          for (const row of (bundle.rows ?? [])) {
            if (!row || typeof row.entryId !== 'string') continue;
            if (!(row.entryId in preset.components)) continue;
            const live = pluginRows[row.entryId];
            if (live && Boolean(live.enabled) !== preset.components[row.entryId]) components += 1;
          }
        }
        return {
          switches,
          components,
          groups: Array.isArray(preset.groups) ? preset.groups.length : null,
          notes: Object.keys(preset.notes ?? {}).length,
          tags: Object.keys(preset.tags ?? {}).length,
          total: switches + components,
        };
      }, [pluginRows, presetScope]);

      const renamePreset = useCallback((slot, name) => {
        applyLayout((prev) => {
          const current = (prev.presets ?? {})[slot];
          if (!current) return prev;
          return {
            ...prev,
            presets: {
              ...(prev.presets ?? {}),
              [slot]: { ...current, name: String(name ?? '').trim().slice(0, 20) },
            },
          };
        });
      }, [applyLayout]);

      const createPreset = useCallback((name) => {
        const snap = snapshotOf();
        const count = Object.keys(snap.states).length;
        if (count === 0 && snap.groups.length === 0) {
          setNotice({ kind: 'warn', text: '现在没有可保存的内容，预设没创建。' });
          return null;
        }
        const id = newPresetId(layout.presets);
        applyLayout((prev) => ({
          ...prev,
          presets: {
            ...(prev.presets ?? {}),
            [id]: {
              name: String(name ?? '').trim().slice(0, 20),
              at: new Date().toISOString(),
              ...snap,
            },
          },
        }));
        const onCount = Object.values(snap.states).filter(Boolean).length;
        setNotice({
          kind: 'ok',
          text: `已新建预设 ${Object.keys(layout.presets ?? {}).length + 1}：`
            + `${onCount}/${count} 个插件开着 · ${snap.groups.length} 个分组。`,
        });
        return id;
      }, [applyLayout, layout.presets, snapshotOf]);

      const deletePreset = useCallback((slot) => {
        const id = String(slot ?? '');
        if (!id) return;
        applyLayout((prev) => {
          const next = { ...(prev.presets ?? {}) };
          delete next[id];
          return { ...prev, presets: next };
        });
        setNotice({ kind: 'ok', text: '预设已删除。插件开关和分组没有变动。' });
      }, [applyLayout]);

      function presetEditRow() {
        if (!presetEdit) return null;
        const box = presetEdit;
        const commit = () => {
          if (box.mode === 'create') {
            const id = createPreset(box.value);
            setPresetEdit(null);
            if (id) setPresetMenu(null);
            return;
          }
          renamePreset(box.slot, box.value);
          setPresetEdit(null);
          setPresetMenu(null);
        };
        return h('div', { key: 'edit', className: 'pgv-menu-edit' }, [
          h('input', {
            key: 'in',
            className: 'pgv-menu-editinput',
            value: box.value,
            autoFocus: true,
            maxLength: 20,
            placeholder: box.mode === 'create'
              ? '给新预设起个名字（可留空）'
              : '新名字（留空恢复默认）',
            onChange: (event) => setPresetEdit({ ...box, value: event.target.value }),
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); commit(); }
              if (event.key === 'Escape') { event.preventDefault(); setPresetEdit(null); }
            },
          }),
          h('button', { key: 'ok', type: 'button', className: 'pgv-menu-editok', onClick: commit }, '确定'),
          h('button', {
            key: 'no', type: 'button', className: 'pgv-menu-editcancel',
            onClick: () => setPresetEdit(null),
          }, '取消'),
        ]);
      }

      function presetCreateRow() {
        if (presetEdit?.mode === 'create') return presetEditRow();
        return h('button', {
          key: 'new',
          type: 'button',
          className: 'pgv-menu-item pgv-menu-new',
          title: '把现在的开关状态和分组存成一个新预设，可以存任意多个',
          onClick: () => setPresetEdit({ mode: 'create', slot: '', value: '' }),
        }, [
          h('span', { key: 'n', className: 'pgv-menu-label' }, '＋ 新建预设'),
          h('span', { key: 's', className: 'pgv-menu-sub' }, '存当前状态'),
        ]);
      }

      const addGroup = useCallback(() => {
        const id = `g${Date.now().toString(36)}`;
        applyLayout((prev) => {
          const list = Array.isArray(prev.groups) ? prev.groups : [];
          const order = Array.isArray(prev.order) ? prev.order : [];
          const group = {
            id,
            name: `新分组 ${list.length + 1}`,
            accent: ACCENTS[list.length % ACCENTS.length],
            members: [],
          };
          return { ...prev, groups: [...list, group], order: [...order, id] };
        });
        setEditing({ id, value: `新分组 ${(layout.groups?.length ?? 0) + 1}` });
      }, [applyLayout, layout.groups]);

      const renameGroup = useCallback((id, name) => {
        const clean = name.trim();
        if (!clean) return;
        applyLayout((prev) => ({
          ...prev,
          groups: (prev.groups ?? []).map((group) => (group.id === id ? { ...group, name: clean } : group)),
        }));
      }, [applyLayout]);

      const removeGroup = useCallback((id) => {
        applyLayout((prev) => {
          const target = (prev.groups ?? []).find((group) => group.id === id);
          if (!target || target.locked) return prev;
          return {
            ...prev,
            groups: (prev.groups ?? []).filter((group) => group.id !== id),
            order: (prev.order ?? []).filter((x) => x !== id),
          };
        });
        setOpenGroups((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, [applyLayout]);

      const toggleOpen = useCallback((id) => {
        setOpenGroups((prev) => {
          const next = { ...prev };
          if (next[id]) delete next[id];
          else next[id] = true;
          return next;
        });
      }, []);

      const toggleAll = useCallback((collapse) => {
        if (collapse) {
          setOpenGroups({});
          return;
        }
        const all = {};
        for (const group of groups) all[group.id] = true;
        setOpenGroups(all);
      }, [groups]);

      const toggleLock = useCallback((id) => {
        applyLayout((prev) => ({
          ...prev,
          groups: (prev.groups ?? []).map((group) => (
            group.id === id ? { ...group, locked: !group.locked } : group
          )),
        }));
      }, [applyLayout]);

      const setNote = useCallback((bundleName, text) => {
        applyLayout((prev) => {
          const notes = { ...(prev.notes ?? {}) };
          const clean = typeof text === 'string' ? text.trim() : '';
          if (clean) notes[bundleName] = clean;
          else delete notes[bundleName];
          return { ...prev, notes };
        });
      }, [applyLayout]);

      const setTags = useCallback((bundleName, list) => {
        applyLayout((prev) => {
          const tags = { ...(prev.tags ?? {}) };
          const clean = (Array.isArray(list) ? list : [])
            .filter((tag) => tag && typeof tag.text === 'string' && tag.text.trim())
            .map((tag) => ({
              text: tag.text.trim().slice(0, 40),
              color: TAG_COLOR_KEYS.includes(tag.color) ? tag.color : 'gray',
            }));
          if (clean.length) tags[bundleName] = clean;
          else delete tags[bundleName];
          return { ...prev, tags };
        });
      }, [applyLayout]);

      const addTag = useCallback((bundleName, text, color) => {
        const current = (layout.tags ?? {})[bundleName] ?? [];
        const next = current.filter((tag) => tag.text !== text.trim());
        next.push({ text: text.trim(), color });
        setTags(bundleName, next);
      }, [layout.tags, setTags]);

      const removeTag = useCallback((bundleName, text) => {
        const current = (layout.tags ?? {})[bundleName] ?? [];
        setTags(bundleName, current.filter((tag) => tag.text !== text));
      }, [layout.tags, setTags]);

      const tagsOf = useCallback((bundleName) => (layout.tags ?? {})[bundleName] ?? [], [layout.tags]);

      const describeRow = useCallback((bundle, fallbackName) => {
        const note = (layout.notes ?? {})[bundle?.name ?? fallbackName];
        if (note) return note;
        return describeOf(bundle) || fallbackName || '';
      }, [layout.notes]);

      // ------------------------------------------------------------------ search

      const needle = useMemo(() => query.trim().toLowerCase(), [query]);
      const searching = needle.length > 0;

      const haystackOf = useCallback((bundle, fallbackName) => {
        const name = bundle?.name ?? fallbackName ?? '';
        const parts = [
          labelOf(bundle, fallbackName),
          name,
          (layout.notes ?? {})[name] ?? '',
          describeOf(bundle),
          bundle?.error ? `异常 ${issueOf(bundle).label}` : '',
          ...(layout.tags ?? {})[name]?.map((tag) => tag.text) ?? [],
        ];
        return parts.join('\n').toLowerCase();
      }, [layout.notes, layout.tags]);

      const bundleMatches = useCallback(
        (bundle, fallbackName) => !searching || haystackOf(bundle, fallbackName).includes(needle),
        [searching, haystackOf, needle],
      );

      const visibleMembersOf = useCallback((group) => {
        const members = (group.members ?? []).filter((name) => groupedNames.has(name));
        if (!searching) return members;
        if ((group.name ?? '').toLowerCase().includes(needle)) return members;
        return members.filter((name) => {
          const bundle = bundleByName.get(name);
          return bundle ? bundleMatches(bundle, name) : false;
        });
      }, [groupedNames, searching, needle, bundleByName, bundleMatches]);

      const groupVisible = useCallback((group) => {
        if (!searching) return true;
        if ((group.name ?? '').toLowerCase().includes(needle)) return true;
        return visibleMembersOf(group).length > 0;
      }, [searching, needle, visibleMembersOf]);

      const visibleUngrouped = useMemo(
        () => (searching ? ungrouped.filter((bundle) => bundleMatches(bundle, bundle.name)) : ungrouped),
        [searching, ungrouped, bundleMatches],
      );

      const matchCount = useMemo(() => {
        if (!searching) return listed.length;
        let n = visibleUngrouped.length;
        for (const group of groups) {
          const byName = (group.name ?? '').toLowerCase().includes(needle);
          for (const name of group.members ?? []) {
            if (!groupedNames.has(name)) continue;
            const bundle = bundleByName.get(name);
            if (!bundle) continue;
            if (byName || bundleMatches(bundle, name)) n += 1;
          }
        }
        return n;
      }, [searching, listed.length, visibleUngrouped.length, groups, groupedNames,
        bundleByName, bundleMatches, needle]);

      const lockedOwnerOf = useCallback((bundleName) => (
        groups.find((group) => group.locked && (group.members ?? []).includes(bundleName)) ?? null
      ), [groups]);

      const assignTo = useCallback((groupId, bundleName) => {
        const owner = lockedOwnerOf(bundleName);
        if (owner) {
          if (owner.id === groupId) {
            setPicker(null);
            return;
          }
          setNotice({
            kind: 'warn',
            text: `「${bundleName}」在已锁定的分组「${owner.name}」里，锁定期间不能被移到别的分组。要调整请先解锁。`,
          });
          setPicker(null);
          return;
        }
        applyLayout((prev) => {
          const target = (prev.groups ?? []).find((group) => group.id === groupId);
          if (!target || target.locked) return prev;
          return {
            ...prev,
            groups: (prev.groups ?? []).map((group) => {
              const members = (group.members ?? []).filter((member) => member !== bundleName);
              return group.id === groupId
                ? { ...group, members: [...members, bundleName] }
                : { ...group, members };
            }),
          };
        });
        setPicker(null);
      }, [applyLayout, lockedOwnerOf]);

      const removeFrom = useCallback((groupId, bundleName) => {
        const owner = lockedOwnerOf(bundleName);
        if (owner) {
          setNotice({
            kind: 'warn',
            text: `「${bundleName}」在已锁定的分组「${owner.name}」里，不能移出。要调整请先解锁。`,
          });
          return;
        }
        applyLayout((prev) => ({
          ...prev,
          groups: (prev.groups ?? []).map((group) => (
            group.id === groupId
              ? { ...group, members: (group.members ?? []).filter((member) => member !== bundleName) }
              : group
          )),
        }));
      }, [applyLayout, lockedOwnerOf]);

      const dropMemberOn = useCallback((targetGroupId, targetName) => {
        if (!drag || drag.kind !== 'member') return;
        // Dropping a row onto itself must be a no-op: the insert below looks the
        // target up by name, and that name is gone the moment the row is pulled
        // out, which used to fling the plugin to the end of its own group.
        if (drag.name === targetName) return;
        const owner = lockedOwnerOf(drag.name);
        if (owner) {
          setNotice({
            kind: 'warn',
            text: `「${drag.name}」在已锁定的分组「${owner.name}」里，锁定期间不能拖动到别处。要调整请先解锁。`,
          });
          return;
        }
        applyLayout((prev) => {
          const targetLocked = (prev.groups ?? []).find((group) => group.id === targetGroupId)?.locked;
          if (targetLocked) return prev;
          const groupsNext = (prev.groups ?? []).map((group) => ({
            ...group,
            members: (group.members ?? []).filter((member) => member !== drag.name),
          }));
          const target = groupsNext.find((group) => group.id === targetGroupId);
          if (!target) return prev;
          const at = target.members.indexOf(targetName);
          target.members.splice(at < 0 ? target.members.length : at, 0, drag.name);
          return { ...prev, groups: groupsNext };
        });
      }, [applyLayout, drag, lockedOwnerOf]);

      const dropOnGroup = useCallback((groupId) => {
        if (!drag) return;
        const target = groups.find((group) => group.id === groupId);
        if (!target || target.locked) return;
        if (drag.kind === 'group') {
          const source = groups.find((group) => group.id === drag.id);
          if (!source || source.locked) return;
          const ids = groups.map((group) => group.id);
          const from = ids.indexOf(drag.id);
          const to = ids.indexOf(groupId);
          if (from < 0 || to < 0 || from === to) return;
          applyLayout((prev) => ({ ...prev, order: moveItem(ids, from, to) }));
        } else if (drag.kind === 'member' || drag.kind === 'ungrouped') {
          assignTo(groupId, drag.name);
        }
      }, [applyLayout, assignTo, drag, groups]);

      // ---------------------------------------------------------------- render

      const switchFor = (name, enabled, disabled, pending, guard = null) => h('button', {
        type: 'button',
        className: 'pgv-switch' + (guard ? ' is-protected' : '') + (pending ? ' is-busy' : ''),
        role: 'switch',
        'aria-checked': Boolean(enabled),
        'aria-label': guard
          ? `${guard.text}（${enabled ? '当前已启用' : '当前已禁用'}）`
          : enabled ? '已启用，点击禁用' : '已禁用，点击启用',
        'data-on': String(Boolean(enabled)),
        disabled: Boolean(disabled) || Boolean(guard),
        title: guard
          ? `${guard.text}\n当前状态：${enabled ? '已启用' : '已禁用'}`
          : pending ? '处理中…' : enabled ? '已启用，点击禁用' : '已禁用，点击启用',
        onClick: () => { if (!guard) toggleBundle(name, !enabled); },
      }, h('span', { className: 'pgv-switch-thumb' }));

      /**
       * The update badge, straight out of the plugin detail page: the installed
       * version, an arrow, and the newest published one. When DSH can install it
       * from a registry this button updates in place; otherwise it still shows the
       * numbers and jumps to the official detail page, where the same update runs.
       */
      const renderUpdateControl = (bundle, bundleName) => {
        const info = updateInfoOf(bundle);
        if (!info) return null;
        // An ignored release stays visible but quiet: the row says which version it
        // is, and a click puts it back into the pending count.
        if (info.ignored) {
          return h('button', {
            key: 'update',
            type: 'button',
            className: 'pgv-update-pill is-ignored',
            title: `已忽略 ${info.current} → ${info.latest}，等下一个版本再提醒。点击恢复提醒`,
            onClick: (event) => {
              event.stopPropagation();
              unignoreUpdate(bundleName);
            },
          }, [
            h('span', { key: 't', className: 'pgv-update-ver' }, `已忽略 ${info.latest}`),
          ]);
        }
        const inBatch = Boolean(batch?.running)
          && Boolean(batch.entries.find((row) => row.name === bundleName && row.state === '更新中'));
        const isUpdating = inBatch;
        const tip = info.self
          ? `新版 ${info.latest} 已发布（当前 ${info.current}）。插件不能在自己的界面里装自己，点击打开官方详情页更新`
          : `发现新版本：${info.current} → ${info.latest}`
            + (info.prerelease ? '（预发布版）' : '')
            + (info.canDirectUpdate ? '（点击直接更新）' : '（点击前往官方详情页更新）');
        return h('button', {
          key: 'update',
          type: 'button',
          className: 'pgv-update-pill' + (info.canDirectUpdate ? ' is-direct' : ' is-detour'),
          disabled: isUpdating,
          title: tip,
          onClick: (event) => {
            event.stopPropagation();
            if (isUpdating) return;
            if (info.canDirectUpdate) updateBundle(bundleName);
            else if (openPackage) openPackage(bundleName);
          },
        }, [
          ICONS.update(11),
          h('span', { key: 't', className: 'pgv-update-ver' },
            isUpdating ? '更新中…' : `${info.current} → ${info.latest}`),
          isUpdating
            ? null
            : h('span', { key: 'act', className: 'pgv-update-act' },
              info.canDirectUpdate ? '更新' : '去详情'),
        ]);
      };

      const iconButton = (key, glyph, label, options = {}) => h('button', {
        key,
        type: 'button',
        className: 'pgv-act'
          + (options.danger ? ' is-danger' : '')
          + (options.active ? ' is-active' : '')
          + (options.tone ? ` is-${options.tone}` : '')
          + (options.textOnly ? ' is-text' : ''),
        title: options.title ?? label,
        'aria-label': label,
        disabled: Boolean(options.disabled),
        onClick: options.onClick,
      }, options.textOnly
        ? [h('span', { key: 'l', className: 'pgv-act-label' }, label)]
        : options.glyphRight
          ? [
            h('span', { key: 'l', className: 'pgv-act-label' }, label),
            h('span', { key: 'g', className: 'pgv-act-glyph' }, glyph),
          ]
          : [
            h('span', { key: 'g', className: 'pgv-act-glyph' }, glyph),
            h('span', { key: 'l', className: 'pgv-act-label' }, label),
          ]);

      function renderTagEditor(bundleName, tags) {
        const draft = tagDraft?.name === bundleName ? tagDraft : { text: '', color: 'blue' };
        const setDraft = (patch) => setTagDraft({ name: bundleName, ...draft, ...patch });
        const commit = () => {
          const text = draft.text.trim();
          if (!text) return;
          addTag(bundleName, text, draft.color);
          setTagDraft(null);
          setMarking(null);
        };
        return h('div', { key: 'tageditor', className: 'pgv-tageditor' }, [
          h('div', { key: 'current', className: 'pgv-tag-current' }, (
            tags.length === 0
              ? [h('span', { key: 'none', className: 'pgv-hint' }, '还没有标签')]
              : tags.map((tag) => h('span', {
                key: tag.text,
                className: 'pgv-tag',
                style: { '--tag-color': tagColorOf(tag.color), '--tag-bg': tagBgOf(tag.color) },
              }, [
                h('span', { key: 'text' }, tag.text),
                h('button', {
                  key: 'x',
                  type: 'button',
                  className: 'pgv-tag-x',
                  title: `删除标签「${tag.text}」`,
                  onClick: () => removeTag(bundleName, tag.text),
                }, '✕'),
              ]))
          )),
          h('div', { key: 'compose', className: 'pgv-tag-compose' }, [
            h('input', {
              key: 'input',
              className: 'pgv-tag-input',
              value: draft.text,
              autoFocus: tags.length === 0,
              maxLength: 40,
              placeholder: '输入标签文字，例如：工具型 / 界面型 / 桥接型 / 服务型',
              onChange: (event) => setDraft({ text: event.target.value }),
              onKeyDown: (event) => {
                if (event.key === 'Enter') commit();
                if (event.key === 'Escape') setMarking(null);
              },
            }),
            h('div', { key: 'colors', className: 'pgv-tag-colors' }, TAG_COLORS.map((entry) => h('button',
              {
                key: entry.key,
                type: 'button',
                className: 'pgv-swatch' + (draft.color === entry.key ? ' is-selected' : ''),
                style: { '--swatch': entry.color },
                title: entry.label,
                onClick: () => setDraft({ color: entry.key }),
              },
              h('span', { className: 'pgv-swatch-dot' })))),
            h('button', {
              key: 'add',
              type: 'button',
              className: 'pgv-btn pgv-btn-primary pgv-btn-sm',
              disabled: !draft.text.trim(),
              onClick: commit,
            }, '添加标签'),
          ]),
        ]);
      }

      function renderMember(group, bundleName) {
        const bundle = bundleByName.get(bundleName);
        const enabled = Boolean(bundle?.enabled);
        const missing = !bundle;
        const locked = Boolean(group.locked);
        const guard = lockReasonOf(bundle);
        const tags = tagsOf(bundleName);
        const isMarking = marking === bundleName;

        const row = h('div', {
          key: 'row',
          className: 'pgv-row'
            + (drag?.kind === 'member' && drag.name === bundleName ? ' is-dragging' : '')
            + (drag?.kind === 'member' && drag.name !== bundleName && drag.groupId === group.id
              && drag.overName === bundleName ? ' is-drop-target' : '')
            + (locked ? ' is-locked' : ''),
          draggable: !missing && !locked,
          onDragStart: (event) => {
            if (locked) { event.preventDefault(); return; }
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', bundleName);
            }
            setDrag({ kind: 'member', name: bundleName, groupId: group.id });
          },
          onDragEnd: () => setDrag(null),
          onDragOver: (event) => {
            if (locked) return;
            // Only a member being reordered belongs to this row. Anything else
            // (a group, an ungrouped plugin) has to reach the card below, or
            // dropping onto a plugin would do nothing at all.
            if (drag?.kind !== 'member') return;
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            // Highlight the row the drop would land on, so reordering inside a
            // group reads as a move instead of a guess.
            if (drag.name !== bundleName) {
              setDrag((prev) => (prev && prev.overName === bundleName ? prev : { ...prev, overName: bundleName }));
            }
          },
          onDragLeave: () => {
            setDrag((prev) => (prev && prev.overName === bundleName
              ? { ...prev, overName: null }
              : prev));
          },
          onDrop: (event) => {
            if (locked) return;
            if (drag?.kind !== 'member') return;
            event.preventDefault();
            event.stopPropagation();
            dropMemberOn(group.id, bundleName);
            setDrag(null);
          },
        }, [
          h('div', { key: 'info', className: 'pgv-info' }, [
            h('div', { key: 'top', className: 'pgv-titlerow' }, [
              !locked
                ? h('span', { key: 'grip', className: 'pgv-grip', title: '按住拖动可排序' }, '⠿')
                : null,
              h('span', {
                key: 'dot',
                className: 'pgv-dot' + (busy[bundleName] ? ' is-busy' : enabled ? ' is-on' : ' is-off'),
                title: enabled ? '已启用' : '已禁用',
              }),
              h('span', { key: 't', className: 'pgv-title', title: bundleName },
                missing ? `${bundleName}（未安装）` : labelOf(bundle, bundleName)),
              ...badgesOf(bundle).map((badge) => h('span', {
                key: badge.key,
                className: `pgv-badge is-${badge.kind}` + (badge.quiet ? ' is-quiet' : ''),
                title: badge.text,
              }, badge.label)),
              renderUpdateControl(bundle, bundleName),
              tags.length > 0
                ? h('span', { key: 'tags', className: 'pgv-tags' }, tags.map((tag) => h('span', {
                  key: tag.text,
                  className: 'pgv-tag' + (locked ? ' is-locked' : ''),
                  style: { '--tag-color': tagColorOf(tag.color), '--tag-bg': tagBgOf(tag.color) },
                  title: locked ? `标签「${tag.text}」（已锁定，不能删除）` : `点击删除标签「${tag.text}」`,
                  onClick: (event) => {
                    event.stopPropagation();
                    if (locked) return;
                    removeTag(bundleName, tag.text);
                  },
                }, tag.text)))
                : null,
            ]),
            noting?.name === bundleName
              ? h('div', { key: 'noteedit', className: 'pgv-noteedit' }, [
                h('input', {
                  key: 'input',
                  className: 'pgv-note-input',
                  value: noting.text,
                  autoFocus: true,
                  placeholder: '写一条中文备注，留空则恢复原始简介',
                  onChange: (event) => setNoting({ name: bundleName, text: event.target.value }),
                  onBlur: () => { setNote(bundleName, noting.text); setNoting(null); },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') { setNote(bundleName, noting.text); setNoting(null); }
                    if (event.key === 'Escape') setNoting(null);
                  },
                }),
              ])
              : h('p', {
                key: 'desc',
                className: 'pgv-desc' + ((layout.notes ?? {})[bundleName] ? ' is-note' : ''),
              }, describeRow(bundle, bundleName)),
          ]),
          h('div', { key: 'right', className: 'pgv-row-right' }, [
            h('div', { key: 'actions', className: 'pgv-actions' }, [
              ...(locked
                ? []
                : [
                  iconButton('mark', ICONS.tag(14), tags.length ? '改标签' : '标签', {
                    textOnly: true,
                    title: tags.length
                      ? `当前标签：${tags.map((tag) => tag.text).join('、')}（点击修改）`
                      : '给这个插件加一个带颜色的文字标签',
                    onClick: () => {
                      setMarking(marking === bundleName ? null : bundleName);
                      setTagDraft({ name: bundleName, text: '', color: 'blue' });
                    },
                  }),
                  iconButton('note', ICONS.note(14), (layout.notes ?? {})[bundleName] ? '改备注' : '备注', {
                    textOnly: true,
                    title: (layout.notes ?? {})[bundleName]
                      ? '修改这条备注（会覆盖插件原始简介）'
                      : '给这个插件写一条备注，覆盖原始简介',
                    onClick: () => setNoting({ name: bundleName, text: (layout.notes ?? {})[bundleName] ?? '' }),
                  }),
                  iconButton('out', ICONS.remove(14), '移出', {
                    textOnly: true,
                    danger: true,
                    title: '把这个插件移出当前分组（不会禁用它）',
                    onClick: () => removeFrom(group.id, bundleName),
                  }),
                ]),
              openPackage && !missing
                ? iconButton('open', ICONS.northEast(13), '详情', {
                  glyphRight: true,
                  title: '跳到官方「已安装」页并打开这个插件的详情页',
                  onClick: () => openPackage(bundleName),
                })
                : null,
            ]),
            switchFor(bundleName, enabled, locked || missing || busy[bundleName], busy[bundleName], guard),
          ]),
        ]);

        return h('div', { key: `${group.id}:${bundleName}`, className: 'pgv-item' }, [
          row,
          isMarking
            ? h('div', { key: 'tagslot', className: 'pgv-tagslot' }, renderTagEditor(bundleName, tags))
            : null,
        ]);
      }

      function renderGroup(group) {
        const isCollapsed = searching ? false : !isOpen(group.id);
        const members = searching
          ? visibleMembersOf(group)
          : (group.members ?? []).filter((name) => groupedNames.has(name));
        const allMembers = (group.members ?? []).filter((name) => groupedNames.has(name));
        const onCount = allMembers.filter((name) => bundleByName.get(name)?.enabled).length;
        const isEditing = editing?.id === group.id;
        const locked = Boolean(group.locked);

        const enablePending = members.filter((name) => {
          const bundle = bundleByName.get(name);
          if (!bundle || bundle.enabled === undefined) return false;
          if (lockReasonOf(bundle)) return false;
          return bundle.enabled !== true;
        }).length;

        const disablePending = members.filter((name) => {
          const bundle = bundleByName.get(name);
          if (!bundle || bundle.enabled === undefined) return false;
          if (lockReasonOf(bundle)) return false;
          return bundle.enabled === true;
        }).length;

        const health = healthOf(onCount, allMembers.length);
        const tally = componentTallyOf(allMembers);
        const groupOff = allMembers.length > 0 && onCount === 0;
        const dotKind = tally.total > 0
          ? (groupOff ? 'idle' : healthOf(tally.on, tally.total))
          : health;
        const dotTitle = tally.total > 0
          ? (groupOff
            ? `组内插件都已禁用，${tally.total} 个组件都没运行`
            : tally.offenders.length === 0
              ? `组内 ${tally.total} 个组件全部运行中`
              : `组内 ${tally.total} 个组件，跑了 ${tally.on} 个。有零件没跑的插件：${tally.offenders.join('、')}`)
          : (health === 'all' ? '状态正常' : health === 'partial' ? '部分插件未启用' : '未启用');

        const isGroupBusy = groupApplying?.id === group.id;

        // 组里有几个能升：折叠着也看得见，不用展开逐行找胶囊。
        const updatableInGroup = allMembers.filter((name) => {
          const info = updateInfoOf(bundleByName.get(name));
          return Boolean(info) && !info.ignored;
        }).length;

        return h('article', {
          key: group.id,
          className: 'pgv-card'
            + (locked ? ' is-locked' : '')
            + (!isCollapsed ? ' is-open' : '')
            + (drag?.kind === 'group' && drag.id === group.id ? ' is-dragging' : '')
            + (drag && drag.kind !== 'group' && drag.overGroup === group.id ? ' is-drop-target' : ''),
          onDragOver: (event) => {
            if (locked) return;
            if (drag?.kind !== 'group' && drag?.kind !== 'member' && drag?.kind !== 'ungrouped') return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            if (drag?.kind !== 'group' && drag.overGroup !== group.id) {
              setDrag((prev) => (prev ? { ...prev, overGroup: group.id } : prev));
            }
          },
          onDragLeave: () => {
            setDrag((prev) => (prev && prev.overGroup === group.id
              ? { ...prev, overGroup: null }
              : prev));
          },
          onDrop: (event) => {
            if (locked) return;
            event.preventDefault();
            dropOnGroup(group.id);
            setDrag(null);
          },
        }, [
          h('header', {
            key: 'head',
            className: 'pgv-head',
            onClick: () => {
              if (isEditing) return;
              toggleOpen(group.id);
            },
          }, [
            h('span', {
              key: 'grip',
              className: 'pgv-grip pgv-group-grip' + (locked ? ' is-disabled' : ''),
              title: locked ? '这个分组已锁定，不能拖动' : '按住拖动可调整分组顺序',
              draggable: !isEditing && !locked,
              onClick: (event) => event.stopPropagation(),
              onDragStart: (event) => {
                if (isEditing || locked) { event.preventDefault(); return; }
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', group.id);
                }
                setDrag({ kind: 'group', id: group.id });
              },
              onDragEnd: () => setDrag(null),
            }, '⠿'),
            h('div', {
              key: 'left',
              className: 'pgv-head-left',
            }, [
              h('span', {
                key: 'chev',
                className: 'pgv-chev-icon' + (!isCollapsed ? ' is-open' : ''),
              }, ICONS.chevronRight(16)),
              isEditing
                ? h('input', {
                  key: 'input',
                  className: 'pgv-input',
                  value: editing.value,
                  autoFocus: true,
                  onClick: (event) => event.stopPropagation(),
                  onChange: (event) => setEditing({ id: group.id, value: event.target.value }),
                  onBlur: () => { renameGroup(group.id, editing.value); setEditing(null); },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') { renameGroup(group.id, editing.value); setEditing(null); }
                    if (event.key === 'Escape') setEditing(null);
                  },
                })
                : h('h2', {
                  key: 'name',
                  className: 'pgv-grouptitle',
                  title: locked ? group.name : '双击改名',
                  // 单击跟着头部一起开合（双击那两下互相抵消），只把双击留给改名。
                  onDoubleClick: (event) => {
                    if (locked) return;
                    event.stopPropagation();
                    setEditing({ id: group.id, value: group.name });
                  },
                }, group.name),
              h('span', {
                key: 'dot',
                className: `pgv-partdot is-${dotKind}`,
                title: dotTitle,
              }),
              h('span', {
                key: 'count',
                className: 'pgv-count',
                title: `已启用 ${onCount} / 共 ${allMembers.length}`,
              }, `${onCount}/${allMembers.length}`),
              issueCountBadge(members.map((name) => bundleByName.get(name))),
              updatableInGroup > 0
                ? h('span', {
                  key: 'upd',
                  className: 'pgv-group-update',
                  title: `这组里有 ${updatableInGroup} 个插件能升到新版本${isCollapsed ? '，展开后点「更新」' : ''}`,
                  onClick: (event) => event.stopPropagation(),
                }, [
                  h('span', { key: 'd' }),
                  `可更新 ${updatableInGroup}`,
                ])
                : null,
              isGroupBusy
                ? h('span', { key: 'busy', className: 'pgv-badge is-partial-count' },
                  `${groupApplying.enabled ? '启用中' : '停用中'} ${groupApplying.done}/${groupApplying.total}`)
                : null,
            ]),
            h('div', {
              key: 'right',
              className: 'pgv-head-right',
              // 头部整体已经能点开合，右边这些按钮只管自己的事。
              onClick: (event) => event.stopPropagation(),
              onDoubleClick: (event) => event.stopPropagation(),
            }, [
              !locked
                ? h('button', {
                  key: 'add',
                  type: 'button',
                  className: 'pgv-head-add',
                  title: '从这个组里挑选要加入的插件',
                  onClick: () => setPicker(picker === group.id ? null : group.id),
                }, [
                  ICONS.add(14),
                  h('span', { key: 'l' }, '添加插件'),
                ])
                : null,
              h('button', {
                key: 'lock',
                type: 'button',
                className: 'pgv-icon-btn' + (locked ? ' is-locked-btn' : ''),
                title: locked
                  ? '已锁定（点击解锁以编辑或批量操作）'
                  : '未锁定（点击锁定分组）',
                'aria-label': locked ? '已锁定分组，点击解锁' : '未锁定，点击锁定',
                onClick: () => toggleLock(group.id),
              }, locked ? ICONS.lock(15) : ICONS.lockOpen(15)),
              h('div', { key: 'more', className: 'pgv-gmenu-wrap' }, [
                h('button', {
                  key: 'morebtn',
                  type: 'button',
                  className: 'pgv-icon-btn' + (groupMenu === group.id ? ' is-active' : ''),
                  title: '更多操作（全部启用 / 全部停用 / 改名 / 删除）',
                  'aria-label': '更多操作',
                  onClick: () => setGroupMenu(groupMenu === group.id ? null : group.id),
                }, ICONS.more(16)),
                groupMenu === group.id
                  ? h('div', { key: 'menu', className: 'pgv-menu pgv-menu-right' }, [
                    h('button', {
                      key: 'en',
                      type: 'button',
                      className: 'pgv-menu-item',
                      disabled: locked || Boolean(groupApplying) || Boolean(applying) || enablePending === 0,
                      onClick: () => { setGroupMenu(null); batchSetInGroup(group, true); },
                    }, [
                      h('span', { key: 'n', className: 'pgv-menu-label' }, '全部启用'),
                      h('span', { key: 's', className: 'pgv-menu-sub' }, enablePending > 0 ? `${enablePending} 个` : '已全开'),
                    ]),
                    h('button', {
                      key: 'dis',
                      type: 'button',
                      className: 'pgv-menu-item',
                      disabled: locked || Boolean(groupApplying) || Boolean(applying) || disablePending === 0,
                      onClick: () => { setGroupMenu(null); batchSetInGroup(group, false); },
                    }, [
                      h('span', { key: 'n', className: 'pgv-menu-label' }, '全部停用'),
                      h('span', { key: 's', className: 'pgv-menu-sub' }, disablePending > 0 ? `${disablePending} 个` : '已全关'),
                    ]),
                    h('button', {
                      key: 'rn',
                      type: 'button',
                      className: 'pgv-menu-item',
                      disabled: locked,
                      onClick: () => { setGroupMenu(null); setEditing({ id: group.id, value: group.name }); },
                    }, h('span', { className: 'pgv-menu-label' }, '重命名分组')),
                    h('button', {
                      key: 'del',
                      type: 'button',
                      className: 'pgv-menu-item is-danger',
                      disabled: locked,
                      onClick: () => {
                        setGroupMenu(null);
                        if (locked) return;
                        if (window.confirm(`删除分组「${group.name}」？\n组内插件不会被卸载，只会回到「未分组」。`)) {
                          removeGroup(group.id);
                        }
                      },
                    }, h('span', { className: 'pgv-menu-label' }, '删除分组')),
                  ])
                  : null,
              ]),
            ]),
          ]),

          picker === group.id
            ? h('div', { key: 'picker', className: 'pgv-picker' }, (() => {
              const candidates = assignable.filter((bundle) => (
                !(group.members ?? []).includes(bundle.name) && !lockedGroupMembers.has(bundle.name)
              ));
              if (candidates.length === 0) {
                return [h('span', { key: 'none', className: 'pgv-hint' }, '没有可添加的插件了')];
              }
              return candidates.map((bundle) => h('button', {
                key: bundle.name, type: 'button', className: 'pgv-chip', title: bundle.name,
                onClick: () => assignTo(group.id, bundle.name),
              }, labelOf(bundle, bundle.name)));
            })())
            : null,

          isCollapsed
            ? null
            : h('div', { key: 'body', className: 'pgv-body' }, (
              members.length === 0
                ? [h('p', { key: 'empty', className: 'pgv-empty' },
                  '这个分组还是空的 —— 点「添加插件」，或把下面的插件拖进来。')]
                : members.map((name) => renderMember(group, name))
            )),
        ]);
      }

      // ------------------------------------------------------------------ shell

      const hasGroups = groups.length > 0;
      const openCount = groups.filter((group) => isOpen(group.id)).length;
      const allOpen = hasGroups && openCount === groups.length;
      const noneOpen = openCount === 0;

      const toolbar = h('div', { key: 'bar', className: 'pgv-bar' }, [
        h('button', {
          key: 'add', type: 'button', className: 'pgv-btn pgv-btn-primary', onClick: addGroup,
        }, [
          ICONS.add(15),
          h('span', { key: 'l' }, '新建分组'),
        ]),
        h('button', {
          key: 'reload', type: 'button', className: 'pgv-btn pgv-btn-ghost',
          title: '重新读一遍插件清单和开关状态（不查新版本）',
          onClick: () => { readInventory(); },
        }, [
          ICONS.refresh(15),
          h('span', { key: 'l' }, '刷新'),
        ]),
        (() => {
          const probing = updatePhase === 'probing';
          const batchRunning = Boolean(batch?.running);
          // Checking and updating are the same seat on the toolbar: idle it asks for
          // versions, and once versions are known the same click updates all of them.
          if (directCount > 0 && !probing) {
            return h('button', {
              key: 'check',
              type: 'button',
              className: 'pgv-btn pgv-btn-primary',
              title: `一次把 ${directCount} 个插件都升到最新版`,
              disabled: batchRunning,
              onClick: () => { updateAll(); },
            }, [
              ICONS.update(15),
              h('span', { key: 'l' }, batchRunning
                ? `更新中 ${batch?.done ?? 0}/${batch?.total ?? directCount}`
                : `全部更新（${directCount} 个）`),
            ]);
          }
          // Nothing here can be installed from this panel: keep the count visible
          // but send the click to the official page instead of failing silently.
          if (updatableCount > 0 && !probing) {
            return h('button', {
              key: 'check',
              type: 'button',
              className: 'pgv-btn pgv-btn-ghost',
              title: `${updatableCount} 个插件有新版本，但都得在官方插件页更新`,
              onClick: () => { updateAll(); },
            }, [
              ICONS.update(15),
              h('span', { key: 'l' }, `可更新 ${updatableCount} 个`),
            ]);
          }
          return h('button', {
            key: 'check',
            type: 'button',
            className: 'pgv-btn pgv-btn-ghost',
            title: '向官方仓库逐个查询已安装插件有没有新版本',
            disabled: probing || phase !== 'ready',
            onClick: () => { probeUpdates(false); },
          }, [
            ICONS.update(15),
            h('span', { key: 'l' }, probing
              ? (updateProgress.total > 0
                ? `检查中 ${updateProgress.done}/${updateProgress.total}`
                : '检查中…')
              : updatePhase === 'done' ? '再查一次' : '检查更新'),
          ]);
        })(),
        h('button', {
          key: 'ignore',
          type: 'button',
          className: 'pgv-btn pgv-btn-ghost',
          title: updatableCount > 0
            ? '把这次查到的更新先跳过，直到下一个版本才会提醒'
            : '查过之后如果有更新，这里会出现',
          disabled: updatableCount === 0,
          onClick: () => {
            const pending = pendingUpdates(listed);
            if (pending.length === 0) return;
            applyLayout((prev) => {
              const next = { ...(prev.ignores ?? {}) };
              for (const entry of pending) next[entry.bundle.name] = entry.info.latest;
              return { ...prev, ignores: next };
            });
            setNotice({
              kind: 'ok',
              text: `已忽略 ${pending.length} 个更新，等它们出下一个版本再提醒。`,
            });
          },
        }, [
          h('span', { key: 'l' }, '忽略本次更新'),
        ]),
        h('button', {
          key: 'toggleAll', type: 'button', className: 'pgv-btn pgv-btn-ghost',
          title: allOpen ? '把所有分组都收起，只看组名' : '把所有分组都展开，显示组内插件',
          disabled: !hasGroups || (allOpen && noneOpen),
          onClick: () => toggleAll(allOpen),
        }, [
          allOpen ? ICONS.fold(15) : ICONS.unfold(15),
          h('span', { key: 'l' }, allOpen ? '全部收起' : '全部展开'),
        ]),
        h('label', { key: 'searchwrap', className: 'pgv-search' }, [
          h('span', { key: 'icon', className: 'pgv-search-icon' }, ICONS.search(15)),
          h('input', {
            key: 'input',
            type: 'search',
            className: 'pgv-search-input',
            value: query,
            placeholder: '搜插件、分组、标签、备注',
            'aria-label': '搜索插件、分组、标签、备注',
            title: '输入后只看匹配项；分组名匹配时整组显示',
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setQuery('');
              }
            },
          }),
          query
            ? h('button', {
              key: 'clear',
              type: 'button',
              className: 'pgv-search-clear',
              title: '清空搜索',
              onClick: () => setQuery(''),
            }, '×')
            : null,
        ]),
        h('div', { key: 'presets', className: 'pgv-presets-group' }, [
          h('div', { key: 'presetSave', className: 'pgv-menu-wrap' }, [
            h('button', {
              key: 'btn', type: 'button',
              className: 'pgv-btn pgv-btn-secondary' + (presetMenu === 'save' ? ' is-open' : ''),
              title: '把现在的开关状态和分组存成一个快照，之后可以一键恢复',
              disabled: Boolean(applying),
              onClick: () => { setPresetEdit(null); setPresetMenu(presetMenu === 'save' ? null : 'save'); },
            }, [
              h('span', { key: 'g', className: 'pgv-btn-icon-muted' }, ICONS.save(15)),
              h('span', { key: 'l' }, '存为预设'),
            ]),
            presetMenu === 'save'
              ? h('div', { key: 'menu', className: 'pgv-menu pgv-menu-right' }, [
                ...Object.keys(layout.presets ?? {}).map((slot) => {
                  const preset = (layout.presets ?? {})[slot];
                  const savedOn = Object.values(preset?.states ?? {}).filter(Boolean).length;
                  return h('button', {
                    key: slot, type: 'button', className: 'pgv-menu-item',
                    title: `覆盖保存：现在是 ${(layout.groups ?? []).length} 个分组，`
                      + `这份预设里存的是 ${savedOn} 开、${(preset.groups ?? []).length} 个分组`,
                    onClick: () => { savePreset(slot); setPresetMenu(null); },
                  }, [
                    h('span', { key: 'n', className: 'pgv-menu-label' }, presetLabel(preset, slot)),
                    h('span', { key: 's', className: 'pgv-menu-sub' },
                      `${savedOn} 开 · ${(preset.groups ?? []).length} 组`),
                  ]);
                }),
                Object.keys(layout.presets ?? {}).length === 0
                  ? h('div', { key: 'none', className: 'pgv-menu-hint' }, '还没有预设，用下面这行新建一个。')
                  : null,
                presetCreateRow(),
              ])
              : null,
          ]),
          h('div', { key: 'presetApply', className: 'pgv-menu-wrap' }, [
            h('button', {
              key: 'btn', type: 'button',
              className: 'pgv-btn pgv-btn-secondary' + (presetMenu === 'apply' ? ' is-open' : ''),
              title: '把开关和分组恢复成某个预设里存的样子',
              disabled: Boolean(applying),
              onClick: () => { setPresetEdit(null); setPresetMenu(presetMenu === 'apply' ? null : 'apply'); },
            }, [
              h('span', { key: 'g', className: 'pgv-btn-icon-amber' }, ICONS.bolt(15)),
              h('span', { key: 'l' }, applying ? `恢复中 ${applying.done}/${applying.total}` : '恢复预设'),
            ]),
            presetMenu === 'apply'
              ? h('div', { key: 'menu', className: 'pgv-menu pgv-menu-right' }, [
                ...Object.keys(layout.presets ?? {}).map((slot) => {
                  const preset = (layout.presets ?? {})[slot];
                  const impact = presetImpact(preset);
                  const isRenaming = presetEdit?.mode === 'rename' && presetEdit.slot === slot;
                  return h('div', { key: slot, className: 'pgv-menu-rowwrap' }, [
                    isRenaming
                      ? presetEditRow()
                      : h('div', { key: 'row', className: 'pgv-menu-row' }, [
                        h('button', {
                          key: 'go', type: 'button',
                          className: 'pgv-menu-item',
                          title: [
                            `用来恢复：会改 ${impact.switches} 个插件开关、${impact.components} 个组件`,
                            impact.groups === null ? '（这份预设没有存分组）' : `分组换成预设里的 ${impact.groups} 个`,
                            `备注 ${impact.notes} 条 · 标签 ${impact.tags} 组`,
                          ].join('\n'),
                          onClick: () => {
                            setPresetMenu(null);
                            applyPreset(slot);
                          },
                        }, [
                          h('span', { key: 'n', className: 'pgv-menu-label' }, presetLabel(preset, slot)),
                          h('span', { key: 's', className: 'pgv-menu-sub' }, [
                            impact.switches > 0 ? `改${impact.switches}开关` : '开关一致',
                            impact.groups === null ? null : `${impact.groups}组`,
                          ].filter(Boolean).join(' · ')),
                        ]),
                        h('button', {
                          key: 'rn', type: 'button', className: 'pgv-menu-rename',
                          title: '给这个预设起个名字，比如「干活模式」',
                          onClick: () => setPresetEdit({
                            mode: 'rename', slot, value: preset?.name ?? '',
                          }),
                        }, '改名'),
                        h('button', {
                          key: 'del', type: 'button', className: 'pgv-menu-del',
                          title: '删除这个预设（插件开关和分组不会动）',
                          onClick: () => {
                            if (!window.confirm(`删除${presetLabel(preset, slot)}？\n插件开关和分组不会变动。`)) return;
                            deletePreset(slot);
                          },
                        }, '✕'),
                      ]),
                  ]);
                }),
                Object.keys(layout.presets ?? {}).length === 0
                  ? h('div', { key: 'none', className: 'pgv-menu-hint' }, '还没有预设，用下面这行新建一个。')
                  : null,
                presetCreateRow(),
              ])
              : null,
          ]),
        ]),
      ]);

      /**
       * The update status right after "未分组": while the registry lookups are in
       * flight it spins and counts, then it either reports the number of updatable
       * plugins or states plainly that everything is current. Silent only when this
       * profile has nothing DSH could update from a registry.
       */
      const updateBadge = updatePhase === 'probing'
        ? h('span', {
          key: 'upd',
          className: 'pgv-update-stat is-checking',
          title: updateProgress.total > 0
            ? `正在向官方仓库查询 ${updateProgress.done}/${updateProgress.total} 个插件的版本…`
            : '正在向官方仓库查询插件版本…',
        }, [
          h('span', { key: 'spin', className: 'pgv-spinner' }),
          h('span', { key: 't' }, updateProgress.total > 0
            ? `检查更新 ${updateProgress.done}/${updateProgress.total}`
            : '检查更新…'),
          updateProgress.found > 0
            ? h('span', { key: 'f', className: 'pgv-update-stat-found' }, `已发现 ${updateProgress.found}`)
            : null,
        ])
        : updatableCount > 0
          ? h('span', {
            key: 'upd',
            className: 'pgv-update-stat is-found',
            title: `有 ${updatableCount} 个插件能升到新版本，工具栏的「全部更新」可以一次升完`,
          }, [
            h('span', { key: 't' }, `可更新 ${updatableCount}`),
            ignoredCount > 0
              ? h('span', { key: 'i', className: 'pgv-update-stat-found' }, `已忽略 ${ignoredCount}`)
              : null,
          ])
          : updatePhase === 'done'
            ? h('span', {
              key: 'upd',
              className: 'pgv-update-stat is-current',
              title: ignoredCount > 0
                ? '查过了：能查的插件都是最新版，被忽略的那几个等下一个版本再提醒'
                : '已经向官方仓库查过，所有能查的插件都是最新版',
            }, ignoredCount > 0 ? `已是新版 · 忽略 ${ignoredCount}` : '已是新版')
            : h('span', {
              key: 'upd',
              className: 'pgv-update-stat is-idle',
              title: '不会自动联网检查，点工具栏的「检查更新」才去问官方仓库',
            }, '未检查更新');

      const statsRow = h('div', { key: 'stats', className: 'pgv-stats' }, [
        h('p', { key: 'sum', className: 'pgv-stats-text' },
          phase === 'loading'
            ? '正在读取插件状态…'
            : [
              h('span', { key: 'total' }, `插件 ${listed.length}`),
              h('span', { key: 'd1', className: 'pgv-sum-sep' }, '·'),
              h('span', {
                key: 'third',
                title: '不是 DSH 官方自带的插件：本地插件和你自己装的都算',
              }, `第三方 ${thirdPartyCount}`),
              h('span', { key: 'd2', className: 'pgv-sum-sep' }, '·'),
              h('span', { key: 'groups' }, `分组 ${groups.length}`),
              h('span', { key: 'd3', className: 'pgv-sum-sep' }, '·'),
              h('span', {
                key: 'ungrouped',
                className: ungrouped.length > 0 ? 'is-warn' : '',
                title: '还没被分进任何组的插件',
              }, `未分组 ${ungrouped.length}`),
              updateBadge,
            ]),
        mode === 'local'
          ? h('span', {
            key: 'mode',
            className: 'pgv-hint',
            title: '后端存档接口要重启 DSH 才生效，现在暂存在浏览器里',
          }, '暂存浏览器')
          : null,
      ]);

      const progressEl = applying
        ? h('div', {
          key: 'progress',
          className: 'pgv-progress',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': applying.total,
          'aria-valuenow': applying.done,
          'aria-label': '恢复预设进度',
        }, [
          h('div', { key: 'line', className: 'pgv-progress-line' }, [
            h('span', { key: 'text', className: 'pgv-progress-text' },
              `正在恢复${presetLabel((layout.presets ?? {})[applying.slot], applying.slot)}`
              + (applying.label ? `：${applying.label}` : '…')),
            h('span', { key: 'pct', className: 'pgv-progress-pct' },
              `${applying.total === 0 ? 100 : Math.round((applying.done / applying.total) * 100)}%`),
          ]),
          h('div', { key: 'track', className: 'pgv-progress-track' },
            h('span', {
              key: 'fill',
              className: 'pgv-progress-fill',
              style: {
                width: `${applying.total === 0 ? 100 : Math.round((applying.done / applying.total) * 100)}%`,
              },
            })),
        ])
        : null;

      /**
       * Batch update report: one line per plugin, collapsible, and a plain statement
       * that the list only settles after the whole run — a per-plugin refresh would
       * fire a registry lookup (and a full re-render) between every install.
       */
      const batchEl = batch
        ? h('div', {
          key: 'batch',
          className: 'pgv-progress pgv-batch' + (batch.running ? '' : ' is-done'),
        }, [
          h('div', { key: 'head', className: 'pgv-progress-line' }, [
            h('button', {
              key: 'toggle',
              type: 'button',
              className: 'pgv-batch-toggle',
              title: batchOpen ? '收起更新明细' : '展开更新明细',
              onClick: () => setBatchOpen((prev) => !prev),
            }, [
              h('span', { key: 'chev', className: 'pgv-batch-chev' + (batchOpen ? ' is-open' : '') }, '›'),
              h('span', { key: 't', className: 'pgv-progress-text' },
                batch.running
                  ? `正在更新插件 ${batch.done}/${batch.total}`
                  : `更新完成：${batch.entries.filter((row) => row.state === '已更新').length} 个成功`
                    + `${batch.entries.some((row) => row.state === '失败') ? `，${batch.entries.filter((row) => row.state === '失败').length} 个失败` : ''}`),
            ]),
            h('span', { key: 'right', className: 'pgv-batch-right' }, [
              h('span', { key: 'pct', className: 'pgv-progress-pct' },
                `${batch.total === 0 ? 100 : Math.round((batch.done / batch.total) * 100)}%`),
              batch.running
                ? null
                : h('button', {
                  key: 'close',
                  type: 'button',
                  className: 'pgv-batch-close',
                  title: '关掉这张更新报告',
                  onClick: () => {
                    setBatch(null);
                    dismissUpdateSession();
                  },
                }, '收起报告'),
            ]),
          ]),
          h('div', { key: 'track', className: 'pgv-progress-track' },
            h('span', {
              key: 'fill',
              className: 'pgv-progress-fill',
              style: {
                width: `${batch.total === 0 ? 100 : Math.round((batch.done / batch.total) * 100)}%`,
              },
            })),
          batchOpen
            ? h('div', { key: 'list', className: 'pgv-batch-list' }, [
              ...batch.entries.map((row) => h('div', {
                key: row.name,
                className: 'pgv-batch-row is-' + (row.state === '已更新' ? 'ok' : row.state === '失败' ? 'err' : 'wait'),
                title: row.name,
              }, [
                h('span', { key: 'n', className: 'pgv-batch-name' }, row.label),
                h('span', { key: 'v', className: 'pgv-batch-ver' }, `${row.from} → ${row.to}`),
                h('span', { key: 's', className: 'pgv-batch-state' }, row.state),
                row.note
                  ? h('span', { key: 'note', className: 'pgv-batch-note' }, row.note)
                  : null,
                row.ok || !row.note
                  ? null
                  : h('button', {
                    key: 'copy',
                    type: 'button',
                    className: 'pgv-batch-copy',
                    title: '复制这条报错',
                    onClick: async () => {
                      const text = `更新「${row.label}」失败：${row.from} → ${row.to}\n${row.note}`;
                      const ok = await copyText(text);
                      setCopied(ok ? row.name : `fail-${row.name}`);
                      setTimeout(() => setCopied(null), 1600);
                    },
                  }, copied === row.name ? '已复制' : '复制'),
              ])),
              batch.entries.some((row) => row.state === '失败')
                ? h('button', {
                  key: 'copyfail',
                  type: 'button',
                  className: 'pgv-batch-copyall',
                  title: '把所有失败的原因一起复制',
                  onClick: async () => {
                    const lines = batch.entries
                      .filter((row) => !row.ok && row.note)
                      .map((row) => `· ${row.label}（${row.from} → ${row.to}）：${row.note}`);
                    const ok = await copyText(`插件更新失败：\n${lines.join('\n')}`);
                    setCopied(ok ? '__all__' : '__all_fail__');
                    setTimeout(() => setCopied(null), 1600);
                  },
                }, copied === '__all__' ? '已复制全部' : '复制全部失败原因')
                : null,
              h('p', { key: 'hint', className: 'pgv-batch-hint' },
                batch.running
                  ? '要等这一批全部更新完，清单和更新状态才会一起刷新。'
                  : '清单已按更新后的版本重新读取。'),
            ])
            : null,
        ])
        : null;

      const noticeEl = notice
        ? h('div', {
          key: 'notice',
          className: 'pgv-notice'
            + (notice.kind === 'error' ? ' is-error' : notice.kind === 'ok' ? ' is-ok' : ' is-warn'),
        }, [
          h('span', { key: 'text', className: 'pgv-notice-text' }, notice.text),
          notice.kind === 'error'
            ? h('button', {
              key: 'copy',
              type: 'button',
              className: 'pgv-act',
              title: '复制这条报错，方便贴给别人看',
              onClick: async () => {
                const ok = await copyText(notice.text);
                setCopied(ok ? '__notice__' : '__notice_fail__');
                setTimeout(() => setCopied(null), 1600);
              },
            }, copied === '__notice__' ? '已复制' : '复制报错')
            : null,
          h('button', {
            key: 'x',
            type: 'button',
            className: 'pgv-act',
            title: '关闭这条提示',
            onClick: () => setNotice(null),
          }, '知道了'),
        ])
        : null;

      const blocked = phase === 'no-remote' || phase === 'error'
        ? h('div', { key: 'blocked', className: 'pgv-notice is-error' },
          phase === 'no-remote'
            ? '读不到官方插件管理接口（remote.pluginManager）。分组仍可编辑，但看不到真实开关状态。'
            : '插件清单读取失败。分组仍可编辑，但看不到真实开关状态。')
        : null;

      const visibleGroups = searching ? groups.filter((group) => groupVisible(group)) : groups;
      const noMatches = searching && matchCount === 0;

      return h('div', { className: 'pgv-root' }, [
        h('style', { key: 'css' }, CSS),
        toolbar,
        statsRow,
        progressEl,
        batchEl,
        noticeEl,
        blocked,
        h('div', { key: 'cards', className: 'pgv-cards' }, [
          groups.length === 0
            ? h('p', { key: 'nogroups', className: 'pgv-empty pgv-card' },
              '还没有分组。点「新建分组」开始，然后把下面的插件拖进去。')
            : noMatches
              ? h('p', { key: 'nomatch', className: 'pgv-empty pgv-card' },
                `没有匹配「${query.trim()}」的插件或分组。`)
              : visibleGroups.map((group) => renderGroup(group)),
          visibleUngrouped.length > 0
            ? h('article', { key: 'ungrouped', className: 'pgv-card is-ungrouped is-open' }, [
              h('header', { key: 'head', className: 'pgv-head' }, [
                h('div', { key: 'left', className: 'pgv-head-left is-static' }, [
                  h('h2', { key: 'title', className: 'pgv-grouptitle' }, '未分组'),
                  h('span', { key: 'count', className: 'pgv-count' }, String(ungrouped.length)),
                  issueCountBadge(visibleUngrouped),
                ]),
                h('span', { key: 'hint', className: 'pgv-hint' },
                  groups.length === 0
                    ? '先新建一个分组，才能把插件分配进去'
                    : '用「分配到」选组，或直接把插件拖进上面的分组'),
              ]),
              h('div', { key: 'body', className: 'pgv-body' }, visibleUngrouped.map((bundle) => {
                const tags = tagsOf(bundle.name);
                const row = h('div', {
                  key: 'row',
                  className: 'pgv-row',
                  draggable: true,
                  onDragStart: (event) => {
                    if (event.dataTransfer) {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', bundle.name);
                    }
                    setDrag({ kind: 'ungrouped', name: bundle.name });
                  },
                  onDragEnd: () => setDrag(null),
                }, [
                  h('div', { key: 'info', className: 'pgv-info' }, [
                    h('div', { key: 'top', className: 'pgv-titlerow' }, [
                      h('span', { key: 'grip', className: 'pgv-grip', title: '按住拖动可直接拖进分组' }, '⠿'),
                      h('span', {
                        key: 'dot',
                        className: 'pgv-dot' + (busy[bundle.name] ? ' is-busy' : bundle.enabled ? ' is-on' : ' is-off'),
                        title: bundle.enabled ? '已启用' : '已禁用',
                      }),
                      h('span', { key: 't', className: 'pgv-title', title: bundle.name }, labelOf(bundle, bundle.name)),
                      ...badgesOf(bundle).map((badge) => h('span', {
                        key: badge.key,
                        className: `pgv-badge is-${badge.kind}` + (badge.quiet ? ' is-quiet' : ''),
                        title: badge.text,
                      }, badge.label)),
                      renderUpdateControl(bundle, bundle.name),
                      tags.length > 0
                        ? h('span', { key: 'tags', className: 'pgv-tags' }, tags.map((tag) => h('span', {
                          key: tag.text,
                          className: 'pgv-tag',
                          style: { '--tag-color': tagColorOf(tag.color), '--tag-bg': tagBgOf(tag.color) },
                          title: `点击删除标签「${tag.text}」`,
                          onClick: (event) => {
                            event.stopPropagation();
                            removeTag(bundle.name, tag.text);
                          },
                        }, tag.text)))
                        : null,
                    ]),
                    noting?.name === bundle.name
                      ? h('div', { key: 'noteedit', className: 'pgv-noteedit' }, [
                        h('input', {
                          key: 'input',
                          className: 'pgv-note-input',
                          value: noting.text,
                          autoFocus: true,
                          placeholder: '写一条中文备注，留空则恢复原始简介',
                          onChange: (event) => setNoting({ name: bundle.name, text: event.target.value }),
                          onBlur: () => { setNote(bundle.name, noting.text); setNoting(null); },
                          onKeyDown: (event) => {
                            if (event.key === 'Enter') { setNote(bundle.name, noting.text); setNoting(null); }
                            if (event.key === 'Escape') setNoting(null);
                          },
                        }),
                      ])
                      : h('p', {
                        key: 'desc',
                        className: 'pgv-desc' + ((layout.notes ?? {})[bundle.name] ? ' is-note' : ''),
                      }, describeRow(bundle, bundle.name)),
                  ]),
                  h('div', { key: 'right', className: 'pgv-row-right' }, [
                    h('select', {
                      key: 'select',
                      className: 'pgv-select',
                      value: '',
                      disabled: groups.filter((group) => !group.locked).length === 0,
                      title: groups.length === 0
                        ? '还没有分组，先在顶部新建一个'
                        : groups.filter((group) => !group.locked).length === 0
                          ? '现有分组都已锁定，解锁后才能加入插件'
                          : '选择要把这个插件放进哪个分组',
                      onChange: (event) => {
                        const groupId = event.target.value;
                        if (groupId) assignTo(groupId, bundle.name);
                        event.target.value = '';
                      },
                    }, [
                      h('option', { key: '', value: '', disabled: true },
                        groups.length === 0
                          ? '暂无分组'
                          : groups.filter((group) => !group.locked).length === 0
                            ? '分组都已锁定'
                            : '分配到…'),
                      ...groups.map((group) => h('option', {
                        key: group.id,
                        value: group.id,
                        disabled: Boolean(group.locked),
                      }, group.locked ? `${group.name}（已锁定）` : group.name)),
                    ]),
                    h('div', { key: 'actions', className: 'pgv-actions' }, [
                      iconButton('mark', ICONS.tag(14), tags.length ? '改标签' : '标签', {
                        textOnly: true,
                        title: tags.length
                          ? `当前标签：${tags.map((tag) => tag.text).join('、')}（点击修改）`
                          : '给这个插件加一个带颜色的文字标签',
                        onClick: () => {
                          setMarking(marking === bundle.name ? null : bundle.name);
                          setTagDraft({ name: bundle.name, text: '', color: 'blue' });
                        },
                      }),
                      iconButton('note', ICONS.note(14), (layout.notes ?? {})[bundle.name] ? '改备注' : '备注', {
                        textOnly: true,
                        title: (layout.notes ?? {})[bundle.name]
                          ? '修改这条备注（会覆盖插件原始简介）'
                          : '给这个插件写一条备注，覆盖原始简介',
                        onClick: () => setNoting({ name: bundle.name, text: (layout.notes ?? {})[bundle.name] ?? '' }),
                      }),
                      openPackage
                        ? iconButton('open', ICONS.northEast(13), '详情', {
                          glyphRight: true,
                          title: '跳到官方「已安装」页并打开这个插件的详情页',
                          onClick: () => openPackage(bundle.name),
                        })
                        : null,
                    ]),
                    switchFor(bundle.name, Boolean(bundle.enabled), busy[bundle.name], busy[bundle.name], lockReasonOf(bundle)),
                  ]),
                ]);

                return h('div', { key: bundle.name, className: 'pgv-item' }, [
                  row,
                  marking === bundle.name
                    ? h('div', { key: 'tagslot', className: 'pgv-tagslot' }, renderTagEditor(bundle.name, tags))
                    : null,
                ]);
              })),
            ])
            : null,
        ]),
      ]);
    }

    // --------------------------------------------------------------------- css

    const CSS = `
.pgv-root {
  --pgv-primary: #A1D489;
  --pgv-on-primary: #0D3900;
  --pgv-primary-hover: #7FB069;
  --pgv-surface: #1B1E22;
  --pgv-surface-low: #22262B;
  --pgv-surface-mid: #282C32;
  --pgv-surface-high: #30353C;
  --pgv-surface-highest: #3A4048;
  --pgv-text: #E2E4E8;
  --pgv-text-muted: #9CA3AF;
  --pgv-border: #373D45;
  --pgv-ok: #7FB069;
  --pgv-warn: #E59866;
  --pgv-err: #E06C75;
  --pgv-amber-bg: #362B1A;
  --pgv-amber-fg: #FCD34D;
  --pgv-blue-bg: #1E2D42;
  --pgv-blue-fg: #8AB4F8;
  --pgv-green-bg: #1D3324;
  --pgv-green-fg: #81C995;
  --pgv-red-bg: #3B2024;
  --pgv-red-fg: #F28B82;

  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 6px 0 28px;
  color: var(--pgv-text);
  font-size: 13px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

/* Toolbar */
.pgv-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.pgv-presets-group {
  display: flex;
  align-items: center;
  gap: 6px;
}
.pgv-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 18px;
  padding: 7px 12px;
  border-radius: 6px;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background 120ms ease-out, color 120ms ease-out, border-color 120ms ease-out;
}
.pgv-btn:disabled { opacity: .4; cursor: not-allowed; }
.pgv-btn-sm { padding: 5px 10px; font-size: 12px; }
.pgv-btn-primary {
  background: var(--pgv-primary);
  color: var(--pgv-on-primary);
}
.pgv-btn-primary:hover:not(:disabled) {
  background: var(--pgv-primary-hover);
}
.pgv-btn-ghost {
  background: transparent;
  color: var(--pgv-text-muted);
  padding: 7px 10px;
}
.pgv-btn-ghost:hover:not(:disabled) {
  background: var(--pgv-surface-mid);
  color: var(--pgv-text);
}
.pgv-btn-secondary {
  background: var(--pgv-surface-mid);
  color: var(--pgv-text);
  border-color: var(--pgv-border);
}
.pgv-btn-secondary:hover:not(:disabled),
.pgv-btn-secondary.is-open {
  background: var(--pgv-surface-high);
}
.pgv-btn-icon-muted { display: inline-flex; color: var(--pgv-text-muted); }
.pgv-btn-icon-amber { display: inline-flex; color: var(--pgv-amber-fg); }

/* Search box */
.pgv-search {
  position: relative;
  flex: 1 1 220px;
  min-width: 200px;
  display: flex;
  align-items: center;
}
.pgv-search-icon {
  position: absolute;
  left: 11px;
  display: inline-flex;
  color: var(--pgv-text-muted);
  pointer-events: none;
}
.pgv-search-input {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  padding: 6px 28px 6px 34px;
  border-radius: 6px;
  background: var(--pgv-surface-low);
  border: 1px solid var(--pgv-border);
  color: var(--pgv-text);
  outline: none;
  transition: border-color 120ms ease-out, background 120ms ease-out;
}
.pgv-search-input::placeholder { color: var(--pgv-text-muted); }
.pgv-search-input:focus { border-color: var(--pgv-primary); }
.pgv-search-input::-webkit-search-cancel-button { display: none; }
.pgv-search-clear {
  position: absolute;
  right: 8px;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--pgv-surface-highest);
  color: var(--pgv-text);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}

/* Stats row */
.pgv-stats {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 4px;
}
.pgv-stats-text {
  margin: 0;
  font-size: 12px;
  color: var(--pgv-text-muted);
  font-variant-numeric: tabular-nums;
}
.pgv-sum-sep { margin: 0 6px; opacity: .5; }
.pgv-stats-text .is-warn { color: var(--pgv-warn); }
.pgv-update-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-left: 6px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.pgv-update-stat.is-checking {
  background: var(--pgv-surface-high);
  color: var(--pgv-text-muted);
}
.pgv-update-stat.is-found {
  background: var(--pgv-green-bg);
  color: var(--pgv-green-fg);
}
.pgv-update-stat.is-current {
  background: transparent;
  color: var(--pgv-text-muted);
  opacity: .8;
}
/* Before the first check: say so plainly rather than leaving a silent gap. */
.pgv-update-stat.is-idle {
  background: transparent;
  color: var(--pgv-text-muted);
  opacity: .65;
}
.pgv-update-stat-found { color: var(--pgv-primary); opacity: .9; }
.pgv-spinner {
  width: 10px;
  height: 10px;
  border-radius: 999px;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  animation: pgv-spin 720ms linear infinite;
}
@keyframes pgv-spin { to { transform: rotate(360deg); } }
.pgv-hint { font-size: 12px; color: var(--pgv-text-muted); }

/* Cards */
.pgv-cards {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.pgv-card {
  border-radius: 10px;
  background: var(--pgv-surface-low);
  border: 1px solid var(--pgv-border);
  overflow: visible;
}
.pgv-card.is-ungrouped { border-style: dashed; }

.pgv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 10px;
  cursor: pointer;
  transition: background 120ms ease-out;
}
.pgv-card.is-open > .pgv-head {
  background: var(--pgv-surface-mid);
  border-bottom: 1px solid var(--pgv-border);
  border-bottom-left-radius: 0;
  border-bottom-right-radius: 0;
}
.pgv-head:hover { background: var(--pgv-surface-mid); }
/* 锁定的组拖不动，但照样能点开合，所以指针还是手型。 */
.pgv-card.is-locked > .pgv-head { cursor: pointer; }
/* 「未分组」那张卡没有开合，别摆出可点的样子。 */
.pgv-card.is-ungrouped > .pgv-head { cursor: default; }

.pgv-head-left {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  /* 整个标题栏都是开合热区（onClick 挂在 .pgv-head 上），这里只把箭头
     和组名自己撑开，不再单独圈一块点击区。 */
  align-self: stretch;
  cursor: pointer;
}
.pgv-card.is-locked > .pgv-head-left { cursor: default; }
.pgv-head-left.is-static { cursor: default; }
.pgv-chev-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin-left: -3px;
  border-radius: 6px;
  color: var(--pgv-text-muted);
  transition: transform 120ms ease-out, background 120ms ease-out;
}
.pgv-head-left:hover .pgv-chev-icon { background: var(--pgv-surface-high); }
.pgv-chev-icon.is-open { transform: rotate(90deg); }

.pgv-grouptitle {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 22px;
  color: var(--pgv-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pgv-input {
  font: inherit;
  font-size: 14px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 6px;
  color: var(--pgv-text);
  background: var(--pgv-surface);
  border: 1px solid var(--pgv-primary);
  outline: none;
  min-width: 140px;
}

.pgv-partdot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}
.pgv-partdot.is-all { background: var(--pgv-ok); }
.pgv-partdot.is-partial { background: var(--pgv-warn); }
.pgv-partdot.is-none { background: var(--pgv-err); }
.pgv-partdot.is-idle,
.pgv-partdot.is-empty { background: var(--pgv-surface-highest); }

.pgv-count {
  font-size: 12px;
  font-weight: 500;
  color: var(--pgv-text-muted);
  font-variant-numeric: tabular-nums;
}

/* 组头那份「可更新 N」：只亮一颗绿胶囊，不抢组名和操作区的位置。 */
.pgv-group-update {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--pgv-green-bg);
  color: var(--pgv-green-fg);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: default;
}
.pgv-group-update > span {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: currentColor;
}

.pgv-head-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.pgv-head-add {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 0;
  background: transparent;
  color: var(--pgv-primary);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease-out;
}
.pgv-head-add:hover { background: var(--pgv-surface-high); }

.pgv-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--pgv-text-muted);
  cursor: pointer;
  transition: background 120ms ease-out, color 120ms ease-out, opacity 120ms ease-out;
}
.pgv-icon-btn:hover,
.pgv-icon-btn.is-active {
  background: var(--pgv-surface-high);
  color: var(--pgv-text);
}
.pgv-icon-btn.is-locked-btn {
  background: var(--pgv-amber-bg);
  color: var(--pgv-amber-fg);
}
.pgv-icon-btn.is-locked-btn:hover { opacity: .88; }

/* Group body & rows */
.pgv-body {
  display: flex;
  flex-direction: column;
}
.pgv-item + .pgv-item {
  border-top: 1px solid var(--pgv-border);
}
.pgv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
  transition: background 120ms ease-out;
}
.pgv-row:hover { background: var(--pgv-surface-mid); }
.pgv-row.is-dragging { opacity: .4; }
/* 拖到这一行上：一条主线贴顶，表示会插到它前面。 */
.pgv-row.is-drop-target {
  background: var(--pgv-surface-high);
  box-shadow: inset 0 2px 0 0 var(--pgv-primary);
}
.pgv-row.is-locked { cursor: default; }

.pgv-info {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pgv-titlerow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.pgv-grip {
  font-size: 12px;
  color: var(--pgv-text-muted);
  opacity: .55;
  cursor: grab;
  user-select: none;
}
/* 分组标题上的把手：单独一块可拖区，点头部其余地方只开合，不会误拖。 */
.pgv-group-grip {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 22px;
  margin-left: 4px;
  margin-right: -4px;
  padding: 0 2px;
  border-radius: 5px;
  font-size: 13px;
  line-height: 1;
  transition: background 120ms ease-out, opacity 120ms ease-out;
}
.pgv-group-grip:hover { opacity: 1; background: var(--pgv-surface-high); }
.pgv-group-grip:active { cursor: grabbing; }
.pgv-group-grip.is-disabled { opacity: .3; cursor: default; }
.pgv-card.is-dragging { opacity: .45; }
/* 拖到哪张卡上，哪张卡描边：不然只能靠鼠标位置猜。 */
.pgv-card.is-drop-target {
  outline: 1px dashed var(--pgv-primary);
  outline-offset: -1px;
}
.pgv-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}
.pgv-dot.is-on { background: var(--pgv-ok); }
.pgv-dot.is-off { background: var(--pgv-surface-highest); }
.pgv-dot.is-busy { background: var(--pgv-warn); }

.pgv-title {
  font-size: 14.5px;
  font-weight: 600;
  line-height: 22px;
  color: var(--pgv-text);
}

.pgv-desc {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 18px;
  color: var(--pgv-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pgv-desc.is-note { color: var(--pgv-primary); }

/* Badges & Tags */
.pgv-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  background: var(--pgv-surface-high);
  color: var(--pgv-text-muted);
  white-space: nowrap;
}
.pgv-badge.is-official { background: var(--pgv-blue-bg); color: var(--pgv-blue-fg); }
.pgv-badge.is-ok-count { background: var(--pgv-surface-high); color: var(--pgv-text-muted); }
.pgv-badge.is-partial-count { background: var(--pgv-amber-bg); color: var(--pgv-amber-fg); }
.pgv-badge.is-broken { background: var(--pgv-red-bg); color: var(--pgv-red-fg); }
.pgv-badge.is-off-count { background: var(--pgv-surface-high); color: var(--pgv-text-muted); opacity: .7; }
.pgv-badge.is-locked { border: 1px dashed var(--pgv-border); background: transparent; }
.pgv-badge.is-quiet { opacity: .6; }
.pgv-badge.is-quiet:hover { opacity: 1; }

.pgv-update-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(161, 212, 137, .35);
  background: var(--pgv-green-bg);
  color: var(--pgv-green-fg);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: opacity 120ms ease-out;
}
.pgv-update-pill:hover:not(:disabled) { opacity: .88; }
.pgv-update-pill:disabled { opacity: .5; cursor: wait; }
.pgv-update-ver { white-space: nowrap; }
.pgv-update-act {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(129, 201, 149, .18);
  font-size: 11px;
  white-space: nowrap;
}
.pgv-update-pill.is-detour {
  border-color: var(--pgv-border);
  background: var(--pgv-surface-high);
  color: var(--pgv-text-muted);
}
.pgv-update-pill.is-detour .pgv-update-act { background: rgba(255, 255, 255, .06); }
/* Skipped on purpose: readable, but deliberately quieter than a pending update. */
.pgv-update-pill.is-ignored {
  border-color: var(--pgv-border);
  background: transparent;
  color: var(--pgv-text-muted);
  opacity: .75;
}
.pgv-update-pill.is-ignored:hover { opacity: 1; }

.pgv-tags { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pgv-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 16px;
  color: var(--tag-color);
  background: var(--tag-bg);
  cursor: pointer;
  white-space: nowrap;
}
.pgv-tag.is-locked { cursor: default; }
.pgv-tag-x {
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 10px;
  padding: 0 0 0 2px;
  cursor: pointer;
  opacity: .75;
}
.pgv-tag-x:hover { opacity: 1; }

/* Row right controls */
.pgv-row-right {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 0 0 auto;
}
.pgv-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
.pgv-act {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 0;
  background: transparent;
  color: var(--pgv-text-muted);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease-out, color 120ms ease-out;
}
.pgv-act:hover:not(:disabled) {
  background: var(--pgv-surface-high);
  color: var(--pgv-text);
}
.pgv-act.is-danger:hover:not(:disabled) { color: var(--pgv-err); }
.pgv-act.is-text {
  /* 标签 / 改标签 只差一个字，宽度却差一截；给个定宽的方框、文字居中，
     这样每行的标签、备注、移出都竖着对齐，挤的是简介那一栏的宽度。 */
  width: 64px;
  padding: 5px 0;
  white-space: nowrap;
  justify-content: center;
  flex: 0 0 auto;
}
.pgv-act-glyph { display: inline-flex; align-items: center; }

/* Minimal toggle switch */
.pgv-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 36px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--pgv-surface-highest);
  cursor: pointer;
  flex: 0 0 auto;
  transition: background 120ms ease-out, opacity 120ms ease-out;
}
.pgv-switch[data-on="true"] { background: var(--pgv-primary); }
.pgv-switch:disabled { opacity: .4; cursor: not-allowed; }
.pgv-switch.is-protected { opacity: .5; cursor: not-allowed; }
.pgv-switch-thumb {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: var(--pgv-text-muted);
  transform: translateX(3px);
  transition: transform 120ms ease-out, background 120ms ease-out;
}
.pgv-switch[data-on="true"] .pgv-switch-thumb {
  transform: translateX(19px);
  background: var(--pgv-on-primary);
}

/* Menus */
.pgv-menu-wrap,
.pgv-gmenu-wrap {
  position: relative;
  display: inline-flex;
}
.pgv-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 30;
  min-width: 210px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border-radius: 10px;
  background: var(--pgv-surface-high);
  border: 1px solid var(--pgv-border);
  box-shadow: 0 12px 28px rgba(0, 0, 0, .42);
}
.pgv-menu-right { left: auto; right: 0; }
.pgv-menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  padding: 7px 10px;
  border-radius: 6px;
  border: 0;
  background: transparent;
  color: var(--pgv-text);
  cursor: pointer;
}
.pgv-menu-item:hover:not(:disabled) { background: var(--pgv-surface-highest); }
.pgv-menu-item:disabled { opacity: .4; cursor: not-allowed; }
.pgv-menu-item.is-danger { color: var(--pgv-err); }
.pgv-menu-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pgv-menu-sub { flex: 0 0 auto; font-size: 11px; color: var(--pgv-text-muted); }
.pgv-menu-rowwrap { display: block; }
.pgv-menu-row { display: flex; align-items: center; gap: 4px; }
.pgv-menu-row .pgv-menu-item { flex: 1 1 auto; min-width: 0; }
.pgv-menu-rename,
.pgv-menu-del {
  flex: 0 0 auto;
  font: inherit;
  font-size: 11px;
  padding: 5px 7px;
  border-radius: 6px;
  border: 1px solid var(--pgv-border);
  background: transparent;
  color: var(--pgv-text-muted);
  cursor: pointer;
}
.pgv-menu-rename:hover { color: var(--pgv-text); background: var(--pgv-surface-highest); }
.pgv-menu-del:hover { color: var(--pgv-err); border-color: var(--pgv-err); }
.pgv-menu-new {
  border-top: 1px solid var(--pgv-border);
  margin-top: 4px;
  padding-top: 9px;
  border-radius: 0 0 6px 6px;
}
.pgv-menu-hint { padding: 6px 10px 2px; font-size: 11.5px; color: var(--pgv-text-muted); }
.pgv-menu-edit { display: flex; align-items: center; gap: 4px; padding: 2px; }
.pgv-menu-editinput {
  flex: 1 1 auto;
  min-width: 0;
  font: inherit;
  font-size: 12.5px;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--pgv-text);
  background: var(--pgv-surface-low);
  border: 1px solid var(--pgv-primary);
  outline: none;
}
.pgv-menu-editok,
.pgv-menu-editcancel {
  flex: 0 0 auto;
  font: inherit;
  font-size: 11.5px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--pgv-border);
  background: transparent;
  color: var(--pgv-text-muted);
  cursor: pointer;
}
.pgv-menu-editok { color: var(--pgv-primary); border-color: var(--pgv-primary); }

/* Tag & note inline editors */
.pgv-noteedit { padding-left: 16px; }
.pgv-note-input {
  width: 100%;
  font: inherit;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: 6px;
  color: var(--pgv-text);
  background: var(--pgv-surface);
  border: 1px solid var(--pgv-primary);
  outline: none;
}
.pgv-tagslot {
  padding: 10px 16px 12px 32px;
  background: var(--pgv-surface-mid);
  border-top: 1px dashed var(--pgv-border);
}
.pgv-tageditor { display: flex; flex-direction: column; gap: 8px; }
.pgv-tag-current { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-height: 20px; }
.pgv-tag-compose { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pgv-tag-input {
  flex: 1 1 220px;
  min-width: 160px;
  font: inherit;
  font-size: 12.5px;
  padding: 6px 10px;
  border-radius: 6px;
  color: var(--pgv-text);
  background: var(--pgv-surface);
  border: 1px solid var(--pgv-border);
  outline: none;
}
.pgv-tag-input:focus { border-color: var(--pgv-primary); }
.pgv-tag-colors { display: inline-flex; gap: 4px; flex-wrap: wrap; }
.pgv-swatch {
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: 5px;
  border: 1px solid var(--pgv-border);
  background: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.pgv-swatch.is-selected { box-shadow: 0 0 0 2px var(--pgv-primary); }
.pgv-swatch-dot { width: 12px; height: 12px; border-radius: 3px; background: var(--swatch); }

/* Picker & select */
.pgv-picker {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 16px;
  border-top: 1px solid var(--pgv-border);
  background: var(--pgv-surface-mid);
  max-height: 220px;
  overflow-y: auto;
}
.pgv-chip {
  font: inherit;
  font-size: 12px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--pgv-border);
  background: var(--pgv-surface-low);
  color: var(--pgv-text);
  cursor: pointer;
}
.pgv-chip:hover { border-color: var(--pgv-primary); color: var(--pgv-primary); }

.pgv-select {
  font: inherit;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--pgv-border);
  background: var(--pgv-surface);
  color: var(--pgv-text);
  max-width: 148px;
  cursor: pointer;
}
.pgv-select:disabled { opacity: .45; cursor: not-allowed; }

/* Notices, progress, empty */
.pgv-empty {
  margin: 0;
  padding: 16px;
  font-size: 12.5px;
  color: var(--pgv-text-muted);
}
.pgv-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  background: var(--pgv-surface-mid);
  border: 1px solid var(--pgv-border);
}
.pgv-notice.is-error { border-color: var(--pgv-err); }
.pgv-notice.is-warn { border-color: var(--pgv-warn); }
.pgv-notice.is-ok { border-color: var(--pgv-ok); }
.pgv-notice-text { flex: 1 1 auto; }

.pgv-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--pgv-primary);
  background: var(--pgv-surface-mid);
}
.pgv-progress-line { display: flex; align-items: baseline; gap: 10px; font-size: 12.5px; }
.pgv-progress-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pgv-progress-pct { flex: 0 0 auto; font-variant-numeric: tabular-nums; color: var(--pgv-text-muted); }
.pgv-progress-track { height: 6px; border-radius: 999px; overflow: hidden; background: var(--pgv-surface-highest); }
.pgv-progress-fill { display: block; height: 100%; border-radius: 999px; background: var(--pgv-primary); transition: width 180ms ease; }

/* Batch update report: same shell as the preset progress bar, plus a per-plugin list */
.pgv-batch.is-done { border-color: var(--pgv-border); }
.pgv-batch-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.pgv-batch-chev {
  display: inline-block;
  flex: 0 0 auto;
  font-size: 13px;
  line-height: 1;
  color: var(--pgv-text-muted);
  transition: transform 140ms ease-out;
}
.pgv-batch-chev.is-open { transform: rotate(90deg); }
.pgv-batch-right { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.pgv-batch-close {
  flex: 0 0 auto;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--pgv-border);
  background: transparent;
  color: var(--pgv-text-muted);
  font: inherit;
  font-size: 11.5px;
  line-height: 18px;
  cursor: pointer;
}
.pgv-batch-close:hover { color: var(--pgv-text); border-color: var(--pgv-text-muted); }
.pgv-batch-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
  max-height: 240px;
  overflow: auto;
}
.pgv-batch-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 3px 6px;
  border-radius: 6px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.pgv-batch-row.is-wait { color: var(--pgv-text-muted); opacity: .7; }
.pgv-batch-row.is-ok { color: var(--pgv-text); }
.pgv-batch-row.is-err { color: var(--pgv-red-fg); background: var(--pgv-red-bg); }
.pgv-batch-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pgv-batch-ver { flex: 0 0 auto; color: var(--pgv-text-muted); }
.pgv-batch-state { flex: 0 0 auto; font-weight: 600; }
.pgv-batch-row.is-ok .pgv-batch-state { color: var(--pgv-green-fg); }
.pgv-batch-note { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .85; }
/* 报错要能带走：单独一颗小按钮，复制的是原文，不是截断后的显示。 */
.pgv-batch-copy,
.pgv-batch-copyall {
  flex: 0 0 auto;
  padding: 2px 8px;
  border: 1px solid var(--pgv-border);
  border-radius: 6px;
  background: transparent;
  color: var(--pgv-text-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background 120ms ease-out, color 120ms ease-out;
}
.pgv-batch-copy:hover,
.pgv-batch-copyall:hover {
  background: var(--pgv-surface-high);
  color: var(--pgv-text);
}
.pgv-batch-copyall {
  align-self: flex-start;
  margin-top: 6px;
}
.pgv-batch-hint { margin: 4px 0 0; font-size: 12px; color: var(--pgv-text-muted); }

.pgv-crash {
  padding: 16px;
  border-radius: 10px;
  font-size: 13px;
  line-height: 1.7;
  border: 1px solid var(--pgv-err);
  background: var(--pgv-surface-low);
}
.pgv-crash-title { font-weight: 600; margin-bottom: 8px; }
.pgv-crash-body {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--pgv-text-muted);
  max-height: 220px;
  overflow: auto;
}
.pgv-crash-actions { margin-top: 12px; display: flex; gap: 8px; }
`;

    function GuardedGroupsView(props) {
      const [failure, setFailure] = useState(null);
      if (failure) {
        const message = String(failure.stack ?? failure.message ?? failure);
        return h('div', { className: 'pgv-crash' }, [
          h('div', { key: 't', className: 'pgv-crash-title' }, '这个标签页渲染出错了'),
          h('div', { key: 'b', className: 'pgv-crash-body' }, message),
          h('div', { key: 'a', className: 'pgv-crash-actions' }, [
            h('button', {
              key: 'retry',
              type: 'button',
              className: 'pgv-btn pgv-btn-secondary',
              onClick: () => setFailure(null),
            }, '重试渲染'),
            h('button', {
              key: 'reload',
              type: 'button',
              className: 'pgv-btn pgv-btn-secondary',
              onClick: () => window.location.reload(),
            }, '刷新页面'),
          ]),
        ]);
      }
      try {
        return h(GroupsView, props);
      } catch (error) {
        setTimeout(() => setFailure(error), 0);
        return h('div', { className: 'pgv-crash' }, '正在收集错误信息…');
      }
    }

    return {
      inject: ['slots', 'remote', 'remote.pluginManager'],
      apply(ctx) {
        liveCtx = ctx;
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab',
          id: 'dsh-plugin-groups',
          order: 10,
          label: '我的分组',
        }, GuardedGroupsView));
      },
    };
  },
});
