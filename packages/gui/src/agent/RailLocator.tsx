import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";

/** 对话定位条：只给用户提问打点；当前滚动位置所在的那条加粗。 */
export interface LocatorPoint {
  id: string;
  text: string;
}

/** 刻度前 20 字：悬停与无障碍标签共用同一份摘要。 */
function previewOf(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 20 ? `${oneLine.slice(0, 20)}…` : oneLine;
}

/** 节点在滚动内容里的纵向位置；用 rect 差算，不依赖 offsetParent。 */
function topOf(container: HTMLElement, node: HTMLElement): number {
  return node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
}

export function RailLocator({ points, scrollRef }: { points: LocatorPoint[]; scrollRef: RefObject<HTMLDivElement | null> }): ReactElement | null {
  const [active, setActive] = useState(0);
  const offsets = useRef<{ id: string; top: number }[]>([]);
  const show = points.length >= 2;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !show) return;
    let raf = 0;
    // 顶边越过 40px 线前的最后一条，就是"当前在读的那条提问"
    const measure = (): void => {
      offsets.current = points.map((point) => {
        const node = el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(point.id)}"]`);
        return { id: point.id, top: node ? topOf(el, node) : Number.POSITIVE_INFINITY };
      });
      // 贴顶 16px：点击某条后它自己就该是当前条，不能顺带把下一条也圈进来
      const line = el.scrollTop + 16;
      let next = 0;
      offsets.current.forEach((entry, index) => { if (entry.top <= line) next = index; });
      setActive(next);
    };
    const onScroll = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [points, scrollRef, show]);

  const gap = useMemo(() => (points.length > 30 ? 1 : points.length > 18 ? 3 : 5), [points.length]);
  if (!show) return null;

  const jump = (id: string): void => {
    const el = scrollRef.current;
    const node = el?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
    if (!el || !node) return;
    el.scrollTo({ top: Math.max(0, topOf(el, node) - 12), behavior: "smooth" });
  };

  return (
    <nav className="rail-locator" aria-label="对话定位" style={{ gap }}>
      {points.map((point, index) => (
        <button
          key={point.id}
          type="button"
          className={index === active ? "active" : ""}
          aria-label={previewOf(point.text)}
          aria-current={index === active ? "true" : undefined}
          onClick={() => jump(point.id)}
        >
          <span className="rail-locator-tip" role="tooltip">{previewOf(point.text)}</span>
        </button>
      ))}
    </nav>
  );
}
