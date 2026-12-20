import { type RefObject, use, useEffect, useState } from "react";
import { ViewActiveContext } from "../shell/store";

/**
 * Whether a `position: sticky` element is pinned right now, so it can show a separator only
 * while content scrolls under it. `sentinel` is an empty element placed directly before the
 * sticky one: while the sticky element sits where the flow puts it, the two stay together (give
 * or take its top margin); once it is pinned, it leaves the sentinel behind.
 *
 * Pass `enabled: false` while the elements are not rendered; the hook re-attaches to the new
 * elements when it turns true again.
 */
export function useStuck(
  sentinel: RefObject<HTMLElement | null>,
  target: RefObject<HTMLElement | null>,
  enabled = true,
): boolean {
  const visible = use(ViewActiveContext);
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!visible) return;
    const mark = sentinel.current;
    const el = target.current;
    if (!enabled || !mark || !el) {
      setStuck(false);
      return;
    }
    let frame = 0;
    const check = () => {
      frame = 0;
      const rest = Number.parseFloat(getComputedStyle(el).marginTop) || 0;
      setStuck(el.getBoundingClientRect().top - mark.getBoundingClientRect().top > rest + 1);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    // Scroll events do not bubble, and those of a scroller inside a (closed) shadow root never
    // leave it: listen in the capture phase on our root node, and on the document for the page.
    const root = el.getRootNode();
    const opts = { capture: true, passive: true } as const;
    root.addEventListener("scroll", schedule, opts);
    if (root !== document) document.addEventListener("scroll", schedule, opts);
    window.addEventListener("resize", schedule);
    check();
    return () => {
      cancelAnimationFrame(frame);
      root.removeEventListener("scroll", schedule, opts);
      if (root !== document) document.removeEventListener("scroll", schedule, opts);
      window.removeEventListener("resize", schedule);
    };
  }, [visible, sentinel, target, enabled]);
  return stuck;
}
