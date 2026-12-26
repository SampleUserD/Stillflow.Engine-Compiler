import { ForFlags, IfFlags } from '../04-lir/types'

/** Генерирует специализированный хелпер __for_${flags} под конкретную комбинацию битов ForFlags */
function emitForHelper(flags: number): string {
  const isSoa = (flags & ForFlags.IS_SOA) !== 0
  const isExclusive = (flags & ForFlags.IS_EXCLUSIVE) !== 0
  const hasUnmount = (flags & ForFlags.HAS_UNMOUNT) !== 0
  const hasPatchAll = (flags & ForFlags.HAS_PATCH_ALL) !== 0

  if (isSoa) {
    const parentExpr = isExclusive ? '$target' : '$anchor.parentNode'
    const clearDom = isExclusive
      ? `${parentExpr}.textContent = '';`
      : `const __r = driver.__roots; for (let i = 0; i < __r.length; i++) __r[i].remove();`
    const mountTarget = isExclusive ? '$target' : 'frag'
    const insertFrag = isExclusive
      ? `if (frag !== $target) $target.appendChild(frag);`
      : `$anchor.parentNode.insertBefore(frag, $anchor);`
    const patchAllTail = hasPatchAll
      ? `\n    driver.patch_all?.(dirty, source);`
      : ''

    return `
export function __for_${flags}(${isExclusive ? '$target' : '$anchor'}, source, driverFactory) {
  let driver = null;

  function _sync(dirty = 0x7fffffff) {
    if (!source) return;
    const isInitial = driver === null;
    if (isInitial) {
      if (source.size === 0) return;
      driver = driverFactory();
    }

    const delta = source.flush();

    if (isInitial || delta.replaces) {
      if (!isInitial) {
        ${clearDom}
        driver.clear();
      }
      const len = source.size;
      if (len === 0) return;

      const frag = ${isExclusive ? 'len > 1 ? document.createDocumentFragment() : $target' : 'document.createDocumentFragment()'};
      driver.mountBatch(${mountTarget}, source, 0, len);
      ${insertFrag}${patchAllTail}
      return;
    }

    if (delta.clears) {
      if (driver.__roots.length > 0) {
        ${clearDom}
        driver.clear();
      }
      return;
    }

    if (delta.removes.size > 0) {
      const roots = driver.__roots;
      if (delta.removes.size === 1) {
        const idx = delta.removes.values().next().value;
        roots[idx].remove();
        driver.remove(idx);
      } else {
        const sorted = Array.from(delta.removes).sort((a, b) => b - a);
        for (let k = 0; k < sorted.length; k++) {
          const idx = sorted[k];
          roots[idx].remove();
          driver.remove(idx);
        }
      }
    }

    if (delta.swaps.size > 0) {
      const $p = ${parentExpr};
      delta.swaps.forEach((j, i) => driver.swap($p, i, j));
    }

    if (delta.insert_ids.length > 0) {
      const $p = ${parentExpr};
      const roots = driver.__roots;
      for (let k = 0; k < delta.insert_ids.length; k++) {
        const idx = delta.insert_ids[k];
        const ref = roots[idx] ?? ${isExclusive ? 'null' : '$anchor'};
        $p.insertBefore(driver.insert(idx, delta.insert_items[k], delta.insert_keys[k]), ref);
      }
    }

    const uLen = delta.update_ids.length;
    if (uLen > 0) {
      const masks = driver.__masks;
      const uIds = delta.update_ids;
      const uKeys = delta.update_keys;
      const uItems = delta.update_items;

      const firstKey = uKeys[0];
      let sameKey = true;
      for (let k = 1; k < uLen; k++) {
        if (uKeys[k] !== firstKey) { sameKey = false; break; }
      }

      if (sameKey) {
        const mask = firstKey ? (masks[firstKey] ?? 0x7fffffff) : 0x7fffffff;
        for (let k = 0; k < uLen; k++) {
          driver.patch(uIds[k], mask, uItems[k]);
        }
      } else {
        for (let k = 0; k < uLen; k++) {
          const key = uKeys[k];
          driver.patch(uIds[k], key ? (masks[key] ?? 0x7fffffff) : 0x7fffffff, uItems[k]);
        }
      }
    }

    if (delta.addes > 0) {
      const len = source.size;
      const start = len - delta.addes;
      const frag = ${isExclusive ? 'delta.addes > 1 ? document.createDocumentFragment() : $target' : 'document.createDocumentFragment()'};
      driver.mountBatch(${mountTarget}, source, start, len);
      ${insertFrag}
    }${patchAllTail}
  }

  _sync.unmount = () => {
    if (!driver) return;
    const $p = ${parentExpr};
    if ($p) {
      ${clearDom}
    }
    driver.clear();
    driver = null;
  };

  return _sync;
}`
  }

  // AoS-ветка (инстансы с индивидуальным жизненным циклом и комментариями-маркерами)
  const unmountItemCode = hasUnmount ? `patches[idx]?.unmount?.();` : ''
  const unmountAllCode = hasUnmount
    ? `for (let i = 0; i < patches.length; i++) patches[i]?.unmount?.();`
    : ''
  const patchAllAosCode = hasPatchAll
    ? `\n    for (let i = 0; i < patches.length; i++) patches[i]?.(dirty, source.at(i), i);`
    : ''

  return `
export function __for_${flags}(${isExclusive ? '$target' : '$anchor'}, source, factory) {
  const patches = [];
  const markers = [];
  const masks = factory.__masks ?? {};
  let startMarker = null;
  let initialized = false;

  const getParent = () => ${isExclusive ? '$target' : '$anchor.parentNode'};
  const getEndBefore = () => ${isExclusive ? 'null' : '$anchor'};
  const leftBound = (idx) => (idx === 0 ? startMarker : markers[idx - 1]);

  function spawn(parent, before, item, index) {
    if (!startMarker) {
      startMarker = document.createComment('');
      parent.insertBefore(startMarker, before);
    }
    const marker = document.createComment('');
    parent.insertBefore(marker, before);
    const patch = factory(parent, marker, item, index);
    return { marker, patch };
  }

  function clearDom(parent) {
    ${unmountAllCode}
    ${isExclusive
      ? `parent.textContent = '';`
      : `if (startMarker && startMarker.parentNode === parent) {
             let cur = startMarker;
             while (cur && cur !== $anchor) { const nxt = cur.nextSibling; parent.removeChild(cur); cur = nxt; }
           }`
    }
    startMarker = null;
    markers.length = 0;
    patches.length = 0;
  }

  function _sync(dirty = 0x7fffffff) {
    if (!source) return;
    const isInitial = !initialized;
    if (isInitial) {
      if (source.size === 0) return;
      initialized = true;
    }

    const delta = source.flush();
    const parent = getParent();
    const endBefore = getEndBefore();

    if (isInitial || delta.replaces) {
      if (!isInitial) clearDom(parent);
      const len = source.size;
      if (len === 0) return;
      const frag = len > 1 ? document.createDocumentFragment() : parent;
      const fragBefore = frag === parent ? endBefore : null;
      source.for_each((item, i) => {
        const { marker, patch } = spawn(frag, fragBefore, item, i);
        markers[i] = marker;
        patches[i] = patch;
      });
      if (frag !== parent) parent.insertBefore(frag, endBefore);
      return;
    }

    if (delta.clears) {
      clearDom(parent);
      return;
    }

    if (delta.removes.size > 0) {
      const sorted = Array.from(delta.removes).sort((a, b) => b - a);
      for (let k = 0; k < sorted.length; k++) {
        const idx = sorted[k];
        const marker = markers[idx];
        if (!marker) continue;
        ${unmountItemCode}
        let cur = leftBound(idx).nextSibling;
        while (cur) {
          const nxt = cur.nextSibling;
          const isEnd = cur === marker;
          if (cur.parentNode === parent) parent.removeChild(cur);
          if (isEnd) break;
          cur = nxt;
        }
        markers.splice(idx, 1);
        patches.splice(idx, 1);
      }
    }

    if (delta.insert_ids.length > 0) {
      for (let k = 0; k < delta.insert_ids.length; k++) {
        const idx = delta.insert_ids[k];
        const ref = markers.length > 0 && idx < markers.length ? leftBound(idx).nextSibling : endBefore;
        const { marker, patch } = spawn(parent, ref, delta.insert_items[k], idx);
        markers.splice(idx, 0, marker);
        patches.splice(idx, 0, patch);
      }
    }

    for (let k = 0; k < delta.update_ids.length; k++) {
      const idx = delta.update_ids[k];
      const key = delta.update_keys[k];
      const mask = key ? (masks[key] ?? 0x7fffffff) : 0x7fffffff;
      patches[idx]?.(mask, delta.update_items[k], idx);
    }

    if (delta.addes > 0) {
      const len = source.size;
      const start = len - delta.addes;
      const frag = delta.addes > 1 ? document.createDocumentFragment() : parent;
      const fragBefore = frag === parent ? endBefore : null;
      for (let i = start; i < len; i++) {
        const { marker, patch } = spawn(frag, fragBefore, source.at(i), i);
        markers.push(marker);
        patches.push(patch);
      }
      if (frag !== parent) parent.insertBefore(frag, endBefore);
    }${patchAllAosCode}
  }

  _sync.unmount = () => {
    const parent = getParent();
    if (parent) clearDom(parent);
  };

  return _sync;
}`
}

/** Генерирует специализированный хелпер __if_${flags} под конкретную комбинацию битов IfFlags */
function emitIfHelper(flags: number): string {
  const isExclusive = (flags & IfFlags.IS_EXCLUSIVE) !== 0
  const hasUnmount = (flags & IfFlags.HAS_UNMOUNT) !== 0

  const cleanupBranch = hasUnmount ? `if (activeUpdate?.unmount) activeUpdate.unmount();` : ''
  const clearNodes = isExclusive
    ? `$target.textContent = '';`
    : `while ($anchor.previousSibling && $anchor.previousSibling !== prevStatic) { $anchor.previousSibling.remove(); }`

  return `
export function __if_${flags}(${isExclusive ? '$target' : '$anchor'}, branches) {
  let activeIdx = -1;
  let activeUpdate = null;
  ${isExclusive ? '' : 'const prevStatic = $anchor.previousSibling;'}

  function _sync(dirty = 0x7fffffff, ...capturedArgs) {
    let nextIdx = -1;
    for (let i = 0; i < branches.length; i++) {
      if (branches[i].cond === null || branches[i].cond()) {
        nextIdx = i;
        break;
      }
    }
    if (nextIdx !== activeIdx) {
      if (activeIdx !== -1) {
        ${cleanupBranch}
        ${clearNodes}
      }
      activeIdx = nextIdx;
      activeUpdate = nextIdx !== -1
        ? branches[nextIdx].mount(${isExclusive ? '$target, null' : '$anchor.parentNode, $anchor'}, ...capturedArgs)
        : null;
    } else if (activeUpdate) {
      activeUpdate(dirty, ...capturedArgs);
    }
  }

  _sync.unmount = () => {
    if (activeIdx !== -1) {
      ${cleanupBranch}
      ${clearNodes}
      activeIdx = -1;
      activeUpdate = null;
    }
  };

  return _sync;
}`
}

/**
 * Генерирует полный код виртуального модуля `stillflow:helpers`
 * ровно для тех флагов, которые запросил компилятор в `GeneratedModuleOutput`.
 */
export function emitSpecializedHelpersModule(
  requiredForHelpers: ReadonlySet<number>,
  requiredIfHelpers: ReadonlySet<number>
): string {
  const chunks: string[] = ['// Auto-generated specialized Stillflow runtime helpers']

  for (const flags of requiredForHelpers) {
    chunks.push(emitForHelper(flags))
  }

  for (const flags of requiredIfHelpers) {
    chunks.push(emitIfHelper(flags))
  }

  return chunks.join('\n')
}
