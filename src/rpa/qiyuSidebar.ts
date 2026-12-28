import type { Frame } from 'playwright';

export interface SidebarRow {
  key: string;
  sessionId: string;
  title: string;
  snapshot: string;
  hasUnread: boolean;
  isActive: boolean;
}

// Both polling and manual actions must use the same live group. Re-resolve and
// click the element in one DOM task, even when the list or its iframe moves.
async function scanVisible(frame: Frame, clickKey?: string) {
  return frame.evaluate((wanted) => {
    const w = innerWidth, h = innerHeight;
    const section = /^(?:[>v▼▶\s]*)(会话中|已离线|已结束|排队中)\s*[（(]\s*(\d+)\s*[)）]/;
    const exclude = '.msg,.msg-bubble,[class*="msg-list"],[class*="message-list"]';
    let activeHeaderCount: number | null = null;
    let seenActiveHeader = false;
    let scrolledIntoNextSection = false;
    let top = 40;
    let scrollGroup: HTMLElement | undefined;
    const ends: number[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('div,li,span,p,header')) {
      const r = el.getBoundingClientRect();
      if (r.left < w * .025 || r.right > w * .42 || r.height < 14 || r.height > 54 ||
          (r.top >= h && !scrollGroup?.contains(el)) || el.closest(exclude)) continue;
      const label = el.innerText.trim().replace(/\s+/g,' ');
      const match = label.length <= 40 && label.match(section);
      if (!match) continue;
      if (match[1] === '会话中') {
        activeHeaderCount = Number(match[2]);
        seenActiveHeader = true;
        // 普通长列表的所有行已经在 DOM，直接读同一个滚动区的完整分组。
        // 复用行的虚拟列表仍在下方按未读全的数量滚动补齐。
        for (let box = el.parentElement; box; box = box.parentElement) {
          if (box.clientWidth > w*.42 || box === document.body) break;
          if (box.scrollHeight > box.clientHeight+2 && /scroll|auto/.test(getComputedStyle(box).overflowY)) {
            scrollGroup = box;
            top = r.bottom;
            break;
          }
        }
        if (!scrollGroup && r.bottom > 36) {
          top = Math.max(top, r.bottom);
        }
      } else if (seenActiveHeader || r.top >= 36) {
        if (scrollGroup) {
          if (scrollGroup.contains(el)) ends.push(r.top);
        } else if (seenActiveHeader && r.top < top - 4) {
          scrolledIntoNextSection = true;
        } else if (r.top >= 36) {
          ends.push(r.top);
        }
      }
    }
    const bottom = scrolledIntoNextSection ? top - 10 : Math.min(scrollGroup ? Infinity : h, ...ends.filter(y => y >= top - 4));
    const idSelector = '[data-session-id],[data-sessionid],[data-conversation-id]';
    const candidates = (activeHeaderCount === 0 || bottom < top) ? [] : Array.from(document.querySelectorAll<HTMLElement>('li,div,a')).filter(el => {
      const r = el.getBoundingClientRect();
      if ((scrollGroup && !scrollGroup.contains(el)) || r.left < w*.025 || r.right > w*.4 || r.top < top-4 || r.bottom > bottom+4 ||
          r.width < 110 || r.width > 360 || r.height < 40 || r.height > 104 || el.closest(exclude)) return false;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.opacity === '0') return false;
      const text = el.innerText.trim();
      return text.length >= 2 && !section.test(text) && !/^全部清除$/.test(text) &&
        (/\d{1,2}:\d{2}|\n/.test(text) || el.matches(idSelector));
    });
    const leaves = candidates.filter(el => !candidates.some(other => el !== other && el.contains(other)));
    const elements = leaves.map(leaf => {
      // A badge is often a sibling of the preview, on the outer clickable row.
      const identified = leaf.closest<HTMLElement>(idSelector);
      if (identified && candidates.includes(identified)) return identified;
      return candidates.find(el => el.contains(leaf)
        && el.scrollHeight <= el.clientHeight + 1 && !leaves.some(other => other !== leaf && el.contains(other))) ?? leaf;
    });
    const rows: SidebarRow[] = elements.map(el => {
      const text = el.innerText.trim();
      const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
      const title = lines.find(l => l.length > 1 && !/^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,3}\+?)$/.test(l)) || lines[0];
      const identity = el.matches(idSelector) ? el : el.querySelector<HTMLElement>(idSelector) ?? el.closest<HTMLElement>(idSelector);
      const link = el.matches('a') ? el : el.querySelector('a[href*="id="]');
      const hrefId = link?.getAttribute('href')?.match(/(?:\/chat\/?|^)\?[^#]*?\bid=(\d+)(?:[&#]|$)/)?.[1];
      const raw = identity?.dataset.sessionId || identity?.dataset.sessionid || identity?.dataset.conversationId || hrefId || '';
      const id = raw.match(/^(?:session-)?(\d+)$/)?.[1];
      const sessionId = id ? 'session-' + id : '';
      const [r,g,b,a] = (getComputedStyle(el).backgroundColor.match(/[\d.]+/g) ?? []).map(Number);
      const isActive = /(?:^|[\s_-])(?:active|selected|current|z-crt)(?:$|[\s_-])/i.test(el.className)
        || el.getAttribute('aria-selected') === 'true' || (a !== 0 && b > r + 12 && b > g + 5);
      let hasUnread = false;
      for (const child of el.querySelectorAll<HTMLElement>('*')) {
        const r = child.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.width > 36 || r.height > 26) continue;
        const label = child.innerText?.trim() ?? '';
        const style = getComputedStyle(child);
        if (label === '0' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const [red,green,blue,alpha] = (style.backgroundColor.match(/[\d.]+/g) ?? []).map(Number);
        const badgeColor = alpha !== 0 && ((red >= 180 && green < 155 && blue < 135) ||
          (green >= 110 && green > red + 30 && green > blue + 15));
        if (/unread|badge-count|red-dot/i.test(String(child.className)) ||
            (badgeColor && /^(?:[1-9]\d{0,2}\+?)?$/.test(label))) {
          hasUnread = true;
          break;
        }
      }
      // Keep absolute HH:mm:ss: two consecutive image previews can both say "[图片]".
      const snapshot = text.replace(/(?<![\d:])\d{1,2}:\d{2}(?![\d:])/g,'')
        .replace(/\d+\s*(?:秒|分钟|小时|min|sec)前?/gi,'').replace(/\s+/g,' ').trim();
      // 无编号行必须在每一屏使用相同的识别规则。同名行可能相隔多屏，
      // 不可只在同屏重名时才带上预览。打开后仍用真实会话编号核对。
      const preview = Number(hasUnread)+'|'+snapshot;
      let key = sessionId || 'title:'+title+'\n'+preview;
      if (!sessionId) {
        // 两个微信用户可能都显示「[图片]」。只在滚动列表中用行在内容区的
        // 位置区分重复预览，点击时仍重新查找 DOM，不能把位置当作会话编号。
        for (let box = el.parentElement; box; box = box.parentElement) {
          if (box.scrollHeight <= box.clientHeight + 2 || !/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
          const offset = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
          key += '\nrow:'+Math.round(offset);
          break;
        }
      }
      return {sessionId, title, key, snapshot:preview, isActive, hasUnread};
    });
    const index = wanted ? rows.findIndex(row => row.key === wanted) : -1;
    const clicked = index >= 0 && rows.filter(row => row.key === wanted).length === 1;
    if (clicked) elements[index].click();
    return {activeHeaderCount, rows, clicked};
  }, clickKey);
}

/** 只在「会话中」数量未读全或列表已发生滚动偏移时检查其滚动区。支持滚动后复用 DOM 的长列表。 */
export async function readQiyuSidebar(frame: Frame, clickKey?: string) {
  const first = await scanVisible(frame, clickKey);
  const total = first.activeHeaderCount;
  if (first.clicked || (total !== null && total <= first.rows.length)) return first;
  const scrollBox = await frame.evaluateHandle(() => {
    for (const el of document.querySelectorAll<HTMLElement>('div,ul,section,aside')) {
      const r = el.getBoundingClientRect();
      if (r.left < innerWidth * .025 || r.right > innerWidth * .42 || r.width < 110 ||
          r.height < 40 || r.top >= innerHeight || r.bottom < 40 ||
          el.closest('.msg,[class*="msg-list"],[class*="message-list"]') ||
          el.scrollHeight <= el.clientHeight + 2 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
      const selfText = el.innerText || '';
      const group = el.closest('aside') ?? el.parentElement;
      const hasActiveHeader = /会话中\s*[(（]\s*\d+/.test(selfText) || Boolean(group && /会话中\s*[(（]\s*\d+/.test(group.innerText));
      if (hasActiveHeader && (/会话中\s*[(（]\s*\d+/.test(selfText) || !/^(已离线|已结束|排队中)/.test(selfText.trim()))) {
        return el;
      }
    }
    return null;
  });
  try {
    const dimensions = await scrollBox.evaluate(el => el && ({
      saved:el.scrollTop, step:Math.max(40, el.clientHeight - 90), end:el.scrollHeight - el.clientHeight,
    }));
    if (!dimensions) return first;
    if (total === null && dimensions.saved <= 0) return first;
    const move = async (top:number) => scrollBox.evaluate(async (el,y) => {
      if (!el?.isConnected) return;
      el.scrollTop = y;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 100);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        }));
      });
    },top);
    let knownTotal = total;
    const rows = new Map(first.rows.map(row => [row.key,row]));
    try {
      // 支持高峰期大批量并发会话（60 页滚动可覆盖 300+ 会话），遇到下一分组（已离线/已结束）提前结束。
      for (let i=0; i<60; i++) {
        const y = Math.min(i * dimensions.step, dimensions.end);
        if (y !== dimensions.saved) {
          await move(y);
          const part = await scanVisible(frame);
          if (knownTotal === null && part.activeHeaderCount !== null) {
            knownTotal = part.activeHeaderCount;
          }
          if (knownTotal === 0) {
            rows.clear();
            break;
          }
          if (part.activeHeaderCount !== null && knownTotal !== null && part.activeHeaderCount !== knownTotal) break;
          if (clickKey && part.rows.some(row => row.key === clickKey)) {
            return await scanVisible(frame, clickKey);
          }
          for (const row of part.rows) rows.set(row.key,row);
          if (y > 0 && part.rows.length === 0 && rows.size > 0) break;
        }
        if (y === dimensions.end || (knownTotal !== null && rows.size >= knownTotal)) break;
      }
    } finally {
      await move(dimensions.saved).catch(() => {});
    }
    return {...first, activeHeaderCount: knownTotal ?? first.activeHeaderCount, rows:[...rows.values()]};
  } finally {
    await scrollBox.dispose().catch(()=>{});
  }
}
