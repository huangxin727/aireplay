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
export async function readQiyuSidebar(frame: Frame, clickKey?: string) {
  return frame.evaluate((wanted) => {
    const w = innerWidth, h = innerHeight;
    const section = /^(?:[>v▼▶\s]*)(会话中|已离线|已结束|排队中)\s*[（(]\s*(\d+)\s*[)）]/;
    const exclude = '.msg,.msg-bubble,[class*="msg-list"],[class*="message-list"]';
    let activeHeaderCount: number | null = null;
    let top = 40;
    const ends: number[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('div,li,span,p,header')) {
      const r = el.getBoundingClientRect();
      if (r.left < w * .025 || r.right > w * .42 || r.height < 14 || r.height > 54 ||
          r.top < 36 || r.top >= h || el.closest(exclude)) continue;
      const label = el.innerText.trim().replace(/\s+/g,' ');
      const match = label.length <= 40 && label.match(section);
      if (!match) continue;
      if (match[1] === '会话中') {
        activeHeaderCount = Number(match[2]);
        top = Math.max(top, r.bottom);
      } else ends.push(r.top);
    }
    const bottom = Math.min(h, ...ends.filter(y => y >= top - 4));
    const idSelector = '[data-session-id],[data-sessionid],[data-conversation-id]';
    const candidates = activeHeaderCount === 0 ? [] : Array.from(document.querySelectorAll<HTMLElement>('li,div,a')).filter(el => {
      const r = el.getBoundingClientRect();
      if (r.left < w*.025 || r.right > w*.4 || r.top < top-4 || r.bottom > bottom+4 ||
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
      return candidates.find(el => el.contains(leaf) && !leaves.some(other => other !== leaf && el.contains(other))) ?? leaf;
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
      return {sessionId, title, key:sessionId || 'title:'+title, snapshot: Number(hasUnread)+'|'+snapshot, isActive, hasUnread};
    });
    for (const row of rows) {
      if (!row.sessionId && rows.filter(r => !r.sessionId && r.title === row.title).length > 1)
        row.key += '\n' + row.snapshot;
    }
    const index = wanted ? rows.findIndex(row => row.key === wanted) : -1;
    const clicked = index >= 0 && rows.filter(row => row.key === wanted).length === 1;
    if (clicked) elements[index].click();
    return {activeHeaderCount, rows, clicked};
  }, clickKey);
}
