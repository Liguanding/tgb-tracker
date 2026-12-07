import type { WebhookConfig } from "../config.ts";
import { sendDingTalkWebhook } from "./dingtalk.ts";
import { sendFeishuWebhook } from "./feishu.ts";
import type { ChannelDeliveryResult, NotificationPayload, Notifier } from "./types.ts";
import { sendWeComWebhook } from "./wecom.ts";

export type { ChannelDeliveryResult, NotificationPayload, Notifier, ViewpointNotification } from "./types.ts";

export function createWebhookNotifier(webhooks: WebhookConfig, fetchFn: typeof fetch = fetch): Notifier {
  const configured: Array<"feishu" | "dingtalk" | "wecom"> = [];
  if (webhooks.feishu) configured.push("feishu");
  if (webhooks.dingtalk) configured.push("dingtalk");
  if (webhooks.wecom) configured.push("wecom");

  return {
    hasChannels: () => configured.length > 0,
    configuredChannels: () => [...configured],
    async send(payload: NotificationPayload): Promise<ChannelDeliveryResult[]> {
      const tasks: Array<Promise<ChannelDeliveryResult>> = [];

      if (webhooks.feishu) {
        const cfg = webhooks.feishu;
        tasks.push(
          sendFeishuWebhook(cfg, payload, fetchFn)
            .then((): ChannelDeliveryResult => ({ channel: "feishu", ok: true }))
            .catch((err): ChannelDeliveryResult => ({
              channel: "feishu",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })),
        );
      }

      if (webhooks.dingtalk) {
        const cfg = webhooks.dingtalk;
        tasks.push(
          sendDingTalkWebhook(cfg, payload, fetchFn)
            .then((): ChannelDeliveryResult => ({ channel: "dingtalk", ok: true }))
            .catch((err): ChannelDeliveryResult => ({
              channel: "dingtalk",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })),
        );
      }

      if (webhooks.wecom) {
        const cfg = webhooks.wecom;
        tasks.push(
          sendWeComWebhook(cfg, payload, fetchFn)
            .then((): ChannelDeliveryResult => ({ channel: "wecom", ok: true }))
            .catch((err): ChannelDeliveryResult => ({
              channel: "wecom",
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })),
        );
      }

      return Promise.all(tasks);
    },
  };
}
