import type { SignalLevel } from "../config.ts";
import type {
  AuctionAnchor,
  ExecutionPlaybook,
  ItemKind,
  ReviewAction,
  StockStrategy,
  ViewpointStance,
} from "../db.ts";

export interface ViewpointNotification {
  bloggerName: string;
  bloggerId: string;
  kind: ItemKind;
  signalLevel?: SignalLevel;
  topicTitle: string;
  publishedAt: string;
  url: string;
  summary: string;
  mentionedStocks: string[];
  sectors: string[];
  stance: ViewpointStance;
  logic: string;
  actionTrigger: string;
  cycleStage?: string;
  patternMatch?: string;
  decisionPrediction?: string;
  consistencyCheck?: string;
  sentimentVerification?: string;
  auctionAnchors?: AuctionAnchor[];
  stockStrategies?: StockStrategy[];
  executionPlaybook?: ExecutionPlaybook;
  reviewActions?: ReviewAction[];
  rawContent: string;
}

export type NotificationPayload =
  | { type: "viewpoint"; viewpoint: ViewpointNotification }
  | { type: "digest"; bloggerName: string; dateStr: string; markdown: string; title?: string }
  | { type: "alert"; title: string; message: string };

export interface ChannelDeliveryResult {
  channel: "feishu" | "dingtalk" | "wecom";
  ok: boolean;
  error?: string;
}

export interface Notifier {
  hasChannels(): boolean;
  configuredChannels(): Array<"feishu" | "dingtalk" | "wecom">;
  send(payload: NotificationPayload): Promise<ChannelDeliveryResult[]>;
}
