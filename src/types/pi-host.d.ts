/**
 * Host-provided Pi SDK type declarations (aligned with Pi 1.10.0 / pi.dev).
 * At runtime inside Pi, @earendil-works/* packages are mapped to Pi's internal copies.
 */

declare module "@earendil-works/pi-agent-core" {
  export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

  export interface AgentMessage {
    role: string;
    content?: unknown;
    timestamp?: number;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    command?: string;
    output?: string;
    summary?: string;
    stopReason?: string;
    errorMessage?: string;
    usage?: UsageLike;
    [key: string]: unknown;
  }

  export interface UsageLike {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
    totalTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  }
}

declare module "@earendil-works/pi-ai" {
  import type { TSchema } from "typebox";

  export type ModelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  export type CacheRetention = "none" | "short" | "long";
  export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

  export interface ThinkingBudgets {
    minimal?: number;
    low?: number;
    medium?: number;
    high?: number;
  }

  export interface Usage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning?: number;
    totalTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
    };
  }

  export interface TextContent {
    type: "text";
    text: string;
  }

  export interface ThinkingContent {
    type: "thinking";
    thinking: string;
  }

  export interface ToolCallContent {
    type: "toolCall";
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }

  export type AssistantContentBlock = TextContent | ThinkingContent | ToolCallContent | { type: string; [key: string]: unknown };

  export interface AssistantMessage {
    role: "assistant";
    content: AssistantContentBlock[];
    stopReason: StopReason;
    errorMessage?: string;
    usage?: Usage;
    timestamp: number;
  }

  export interface AssistantMessageEventStream {
    result(): Promise<AssistantMessage>;
  }

  export interface Model<TApi = string> {
    provider: string;
    id: string;
    name?: string;
    api?: TApi;
    reasoning?: boolean;
    contextWindow?: number;
    maxTokens?: number;
    thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null>>;
    [key: string]: unknown;
  }

  export interface Context {
    systemPrompt?: string;
    messages: Array<{
      role: "user" | "assistant" | "system";
      content: string | Array<{ type: "text"; text: string }>;
      timestamp?: number;
    }>;
  }

  export interface SimpleStreamOptions {
    signal?: AbortSignal;
    apiKey?: string;
    headers?: Record<string, string | null>;
    maxTokens?: number;
    temperature?: number;
    cacheRetention?: CacheRetention;
    sessionId?: string;
    reasoning?: ThinkingLevel;
    thinkingBudgets?: ThinkingBudgets;
  }

  export function StringEnum<const T extends readonly string[]>(
    values: T,
    options?: Record<string, unknown>,
  ): TSchema;
  export function clampThinkingLevel(model: Model<any>, level: ModelThinkingLevel): ModelThinkingLevel;
  export function uuidv7(): string;
}

declare module "@earendil-works/pi-tui" {
  export const Key: {
    escape: string;
    up: string;
    down: string;
    left: string;
    right: string;
    enter: string;
  };
  export function matchesKey(data: string, key: string): boolean;
  export function truncateToWidth(text: string, width: number): string;
  export function visibleWidth(text: string): number;
}

declare module "@earendil-works/pi-coding-agent" {
  import type { Static, TSchema } from "typebox";
  import type { AgentMessage } from "@earendil-works/pi-agent-core";
  import type {
    AssistantMessageEventStream,
    Context,
    Model,
    SimpleStreamOptions,
    Usage,
  } from "@earendil-works/pi-ai";

  export const CONFIG_DIR_NAME: string;
  export function getAgentDir(): string;

  export interface SessionEntry {
    id: string;
    parentId: string | null;
    type: string;
    timestamp?: string;
    message?: AgentMessage;
    summary?: string;
    firstKeptEntryId?: string;
    targetId?: string;
    replacement?: { content: unknown } | null;
    details?: any;
    [key: string]: unknown;
  }

  export interface CutPointResult {
    firstKeptEntryIndex: number;
    turnStartIndex: number;
    isSplitTurn: boolean;
  }

  export function findCutPoint(
    entries: SessionEntry[],
    startIndex: number,
    endIndex: number,
    keepRecentTokens: number,
  ): CutPointResult;

  export interface CompactionSettings {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  }

  export interface CompactionPreparation {
    firstKeptEntryId: string;
    messagesToSummarize: AgentMessage[];
    turnPrefixMessages: AgentMessage[];
    isSplitTurn: boolean;
    tokensBefore: number;
    previousSummary?: string;
    settings?: CompactionSettings;
  }

  export interface CompactionResult<T = unknown> {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    estimatedTokensAfter?: number;
    usage?: Usage;
    details?: T;
  }

  export interface CompactionEntryDraft {
    type: "compaction";
    summary: string;
    firstKeptEntryId: string | null;
    details?: unknown;
    usage?: Usage;
  }

  export type SessionBoundaryDraft =
    | CompactionEntryDraft
    | { type: string; [key: string]: unknown };

  export interface BoundaryResult {
    entries?: SessionBoundaryDraft[];
    continue?: boolean;
  }

  export interface ContextUsage {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  }

  export interface CompactOptions {
    customInstructions?: string;
    onComplete?: (result: CompactionResult) => void;
    onError?: (error: Error) => void;
  }

  export interface ModelRegistry {
    getAll(): Model<any>[];
    getAvailable(): Model<any>[];
    find(provider: string, modelId: string): Model<any> | undefined;
    streamSimple(
      model: Model<any>,
      context: Context,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream;
    getApiKeyAndHeaders?(model: Model<any>): Promise<
      | { ok: true; apiKey?: string; headers?: Record<string, string | null> }
      | { ok: false; error: string }
    >;
  }

  export interface ReadonlySessionManager {
    getSessionId(): string;
    getSessionFile?(): string | undefined;
    getBranch(): SessionEntry[];
    getLeafId(): string | null;
    getEntries(): SessionEntry[];
  }

  export interface ExtensionUIContext {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
    custom<T>(
      factory: (tui: any, theme: any, keybindings: any, done: (result: T) => void) => any,
      options?: Record<string, unknown>,
    ): Promise<T>;
  }

  export interface ExtensionContext {
    ui: ExtensionUIContext;
    mode?: "tui" | "rpc" | "json" | "print";
    hasUI?: boolean;
    cwd: string;
    sessionManager: ReadonlySessionManager;
    modelRegistry: ModelRegistry;
    model: Model<any> | undefined;
    signal?: AbortSignal;
    isIdle(): boolean;
    isProjectTrusted?(): boolean;
    hasPendingMessages?(): boolean;
    getContextUsage(): ContextUsage | undefined;
    compact(options?: CompactOptions): void;
    getSystemPrompt?(): string;
  }

  export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: TParams;
    execute(
      toolCallId: string,
      params: Static<TParams>,
      signal: AbortSignal | undefined,
      onUpdate: any,
      ctx: ExtensionContext,
    ): Promise<{
      content: Array<{ type: "text"; text: string }>;
      isError?: boolean;
      details: TDetails;
    }>;
  }

  export function defineTool<TParams extends TSchema, TDetails = unknown>(
    tool: ToolDefinition<TParams, TDetails>,
  ): ToolDefinition<TParams, TDetails>;

  export interface TurnEndEvent {
    type: "turn_end";
    turnIndex: number;
    message: AgentMessage;
    toolResults: AgentMessage[];
    messageEntryId?: string;
    toolResultEntryIds?: string[];
    outcome?: "completed" | "aborted" | "error";
    entries?: SessionBoundaryDraft[];
    continue?: boolean;
  }

  export interface AgentBeforeSettleEvent {
    type: "agent_before_settle";
    outcome?: "completed" | "aborted" | "error";
    entries?: SessionBoundaryDraft[];
    continue?: boolean;
  }

  export interface SessionBeforeCompactEvent {
    type: "session_before_compact";
    preparation: CompactionPreparation;
    branchEntries: SessionEntry[];
    customInstructions?: string;
    reason?: "manual" | "threshold" | "overflow";
    willRetry?: boolean;
    signal: AbortSignal;
  }

  export interface SessionTreeEvent {
    type: "session_tree";
    newLeafId: string | null;
    oldLeafId: string | null;
    summaryEntry?: SessionEntry;
    fromExtension?: boolean;
  }

  export interface ExtensionAPI {
    on(event: string, handler: (event: any, ctx: ExtensionContext) => any): () => void;
    registerTool(definition: ToolDefinition<any, any>): void;
    registerCommand(
      name: string,
      command: {
        description: string;
        getArgumentCompletions?: (
          argumentPrefix: string,
        ) => Array<{ value: string; label: string; description?: string }> | null;
        handler: (args: string | undefined, ctx: ExtensionContext) => any;
      },
    ): void;
    getSettings?(): Record<string, any>;
  }
}
