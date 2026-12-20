// "Session usage" settings: the composer capsule switch and custom model prices.
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";
import type { ModelPrice, PricingInfo } from "../../../../modules/session-usage/shared/types";
import { formatDateTime } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useHost } from "../../lib/rpc";
import { useAsync } from "../../lib/use-async";
import { Button } from "../../ui/button";
import { Card, CardHeader, Skeleton } from "../../ui/card";
import { Switch } from "../../ui/switch";
import { useToast } from "../shared/toast";
import { refreshCapsule } from "./store";
import { PriceEditor } from "./UsagePopover";

type Settings = PricingInfo & { capsule: boolean };

function priceLine(p: ModelPrice): string {
  const parts = [
    `${t("输入", "in")} $${p.input}`,
    `${t("输出", "out")} $${p.output}`,
    p.cacheRead !== undefined ? `${t("缓存读", "cache read")} $${p.cacheRead}` : null,
    p.cacheWrite !== undefined ? `${t("缓存写", "cache write")} $${p.cacheWrite}` : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

export function SessionUsageCard() {
  const { rpc, mode } = useHost();
  const uid = useId();
  const toast = useToast();
  const [nonce, setNonce] = useState(0);
  const [override, setOverride] = useState<Settings | null>(null);
  const [adding, setAdding] = useState(false);
  const loaded = useAsync(() => rpc<Settings>("session-usage:getSettings"), String(nonce));
  const settings = override ?? loaded.data;

  const reload = () => {
    setOverride(null);
    setNonce((n) => n + 1);
  };

  const setCapsule = async (enabled: boolean) => {
    try {
      setOverride(await rpc<Settings>("session-usage:setCapsule", { enabled }));
      refreshCapsule();
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const remove = async (model: string) => {
    try {
      setOverride(await rpc<Settings>("session-usage:setPrice", { model, price: null }));
      refreshCapsule();
    } catch (err) {
      toast.show(String((err as Error).message || err), "error");
    }
  };

  const custom = Object.entries(settings?.custom ?? {});
  const t3Overrides = Object.keys(settings?.t3Overrides ?? {}).length;

  return (
    <Card data-slot="session-usage-settings">
      <CardHeader
        title={t("单会话用量", "Session usage")}
        description={t(
          "在模型选择器左侧显示上下文占比、估算输出速度、费用和缓存命中率。",
          "Shows context use, estimated output speed, cost and cache hit rate beside the model picker.",
        )}
      />
      {loaded.error && !settings ? (
        <div role="alert" className="flex items-center gap-2 px-4 pb-4 text-xs">
          <span className="min-w-0 flex-1 break-words">{loaded.error}</span>
          <Button size="xs" variant="outline" onClick={reload}>
            {t("重试", "Retry")}
          </Button>
        </div>
      ) : !settings ? (
        <div className="px-4 pb-4">
          <Skeleton className="h-16" />
        </div>
      ) : (
        <div className="flex flex-col pb-2">
          <div className="flex items-center justify-between gap-4 px-4 py-1.5 text-sm">
            <span id={`${uid}-capsule`}>
              {t("显示用量胶囊", "Show the usage capsule")}
              {mode === "web" ? (
                <span className="block text-muted-foreground text-xs">
                  {t("对已挂载 T3Host 的 T3 Code 窗口生效。", "Applies to T3 Code windows with T3Host.")}
                </span>
              ) : null}
            </span>
            <Switch
              checked={settings.capsule}
              onCheckedChange={(checked) => void setCapsule(checked)}
              aria-labelledby={`${uid}-capsule`}
              data-t3host-setting="capsule"
            />
          </div>
          <div className="flex items-baseline justify-between gap-4 px-4 py-1.5 text-sm">
            <span className="text-muted-foreground">{t("T3 Code 价格表", "T3 Code price table")}</span>
            <span className="min-w-0 truncate text-end text-xs tabular-nums">
              {settings.t3Rates.available
                ? t(
                    `${settings.t3Rates.models} 个模型 · ${formatDateTime(settings.t3Rates.fetchedAt)}`,
                    `${settings.t3Rates.models} models · ${formatDateTime(settings.t3Rates.fetchedAt)}`,
                  )
                : t("未找到（打开一次 T3 的「用量」页即会生成）", "Not found (open T3's Usage page once)")}
            </span>
          </div>
          {t3Overrides ? (
            <div className="flex items-baseline justify-between gap-4 px-4 py-1.5 text-sm">
              <span className="text-muted-foreground">
                {t("T3 Code 里的自定义单价", "Prices set in T3 Code")}
              </span>
              <span className="text-xs">
                {t(`${t3Overrides} 个（只读沿用）`, `${t3Overrides} (used as is)`)}
              </span>
            </div>
          ) : null}
          <div className="mt-1 flex items-center justify-between gap-2 px-4 py-1">
            <span className="font-medium text-muted-foreground text-xs">
              {t("T3Host 自定义单价（美元 / 每百万 tokens）", "Your prices (USD per million tokens)")}
            </span>
            <Button size="xs" variant="ghost" onClick={() => setAdding((v) => !v)} data-slot="add-price">
              <PlusIcon />
              {t("添加", "Add")}
            </Button>
          </div>
          {adding ? (
            <div className="px-2.5">
              <PriceEditor
                model=""
                editableModel
                onDone={() => {
                  setAdding(false);
                  reload();
                }}
              />
            </div>
          ) : null}
          {custom.length ? (
            <ul data-slot="custom-prices">
              {custom.map(([model, price]) => (
                <li key={model} className="flex items-center gap-2 px-4 py-1 text-sm">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{model}</span>
                  <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                    {priceLine(price)}
                  </span>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t(`删除 ${model} 的单价`, `Remove the price of ${model}`)}
                    onClick={() => void remove(model)}
                  >
                    <Trash2Icon />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-1 text-muted-foreground text-xs">
              {t(
                "还没有。T3 Code 价格表里没有的模型（如 glm-5.4）会显示「未定价」，可在这里或用量浮窗里设置单价。",
                "None yet. Models missing from T3 Code's price table (such as glm-5.4) show as unpriced; set their prices here or in the usage popover.",
              )}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
