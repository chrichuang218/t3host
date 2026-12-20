import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { createContext, type ReactNode, use, useCallback, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";

interface ToastItem {
  id: number;
  text: string;
  tone: "info" | "error";
}

interface ToastApi {
  show: (text: string, tone?: "info" | "error") => void;
}

const ToastContext = createContext<ToastApi>({ show: () => {} });

export function useToast(): ToastApi {
  return use(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const show = useCallback((text: string, tone: "info" | "error" = "info") => {
    const id = ++seq.current;
    setItems((prev) => [...prev.slice(-2), { id, text, tone }]);
    setTimeout(() => setItems((prev) => prev.filter((i) => i.id !== id)), tone === "error" ? 6000 : 3500);
  }, []);
  const api = useMemo(() => ({ show }), [show]);
  return (
    <ToastContext value={api}>
      {children}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-4 z-[200] flex flex-col items-center gap-2"
        aria-live="polite"
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              "surface-glass pointer-events-auto flex max-w-md items-start gap-2 rounded-xl border px-3 py-2 text-sm shadow-lg",
              item.tone === "error" && "border-destructive/32",
            )}
          >
            {item.tone === "error" ? (
              <CircleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive-foreground" />
            ) : (
              <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success-foreground" />
            )}
            <span>{item.text}</span>
          </div>
        ))}
      </div>
    </ToastContext>
  );
}
