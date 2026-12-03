/**
 * Tunnel protocol between the gateway and an app (WebSocket, text frames, JSON).
 *
 * The app is the MCP *server*. Each AI-agent session on the gateway becomes a logical
 * "session" inside the tunnel, so one WebSocket carries many independent MCP sessions.
 * JSON-RPC messages are passed through unchanged inside `message` frames.
 *
 * gateway → app
 *   { type: "welcome", protocol: 1, connectionId, server: { id, slug, name }, heartbeatSec }
 *   { type: "open",    session, agent: { label } }
 *   { type: "message", session, message }
 *   { type: "close",   session, reason }
 *   { type: "error",   code, message }
 *
 * app → gateway
 *   { type: "hello",   app?: { name, version, bundleId }, device?: { model, system } }   (optional, informative)
 *   { type: "message", session, message, relatedRequestId? }
 *   { type: "close",   session }
 *   { type: "rpc", id, method, params }            gateway control calls (e.g. files.create) → rpc_result / rpc_error
 */
import { z } from 'zod';

export const TUNNEL_PROTOCOL_VERSION = 1;
export const TUNNEL_SUBPROTOCOL = 'mcp-gateway.v1';

export type RpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: RpcId;
  method: string;
  params?: Record<string, unknown>;
}
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}
export interface JsonRpcResult {
  jsonrpc: '2.0';
  id: RpcId;
  result: Record<string, unknown>;
}
export interface JsonRpcError {
  jsonrpc: '2.0';
  id: RpcId | null;
  error: { code: number; message: string; data?: unknown };
}
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResult | JsonRpcError;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is RpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

export function isRequest(m: unknown): m is JsonRpcRequest {
  return isObj(m) && m.jsonrpc === '2.0' && typeof m.method === 'string' && isId(m.id);
}
export function isNotification(m: unknown): m is JsonRpcNotification {
  return isObj(m) && m.jsonrpc === '2.0' && typeof m.method === 'string' && !('id' in m);
}
export function isResponse(m: unknown): m is JsonRpcResult | JsonRpcError {
  return isObj(m) && m.jsonrpc === '2.0' && ('result' in m || 'error' in m) && (isId(m.id) || m.id === null);
}
export function isErrorResponse(m: unknown): m is JsonRpcError {
  return isResponse(m) && 'error' in m && isObj((m as JsonRpcError).error);
}
export function isJsonRpcMessage(m: unknown): m is JsonRpcMessage {
  return isRequest(m) || isNotification(m) || isResponse(m);
}

/** Stable map key for a JSON-RPC id (1 and "1" are different ids). */
export const idKey = (id: RpcId | null): string => (typeof id === 'number' ? `n:${id}` : `s:${id}`);

/** Gateway-defined JSON-RPC error codes (implementation-defined server error range). */
export const GatewayErrors = {
  APP_OFFLINE: { code: -32010, message: 'The app serving this MCP server is not connected to the gateway' },
  TIMEOUT: { code: -32011, message: 'Timed out waiting for the app to respond' },
  APP_DISCONNECTED: { code: -32012, message: 'The app disconnected before responding' },
  SESSION_CLOSED: { code: -32013, message: 'The session was closed by the gateway' },
  RESUME_FAILED: { code: -32014, message: 'Failed to re-initialize the session on the reconnected app' },
} as const;

/** Shown to agents (and relayed to users) when the app is not connected. */
export const APP_OFFLINE_HINT = {
  en: 'Open the app on your phone and keep the screen on. Turn on the connection in Settings > AI agent connection.',
  ko: '휴대폰에서 앱을 열어 화면을 켜 두세요. 설정 > AI 에이전트 연결에서 연결을 켜세요.',
} as const;

/** List methods the gateway answers from its cache while the app is offline. */
export const CACHED_LIST_METHODS = {
  'tools/list': { list: 'tools', key: 'tools' },
  'prompts/list': { list: 'prompts', key: 'prompts' },
  'resources/list': { list: 'resources', key: 'resources' },
  'resources/templates/list': { list: 'resourceTemplates', key: 'resourceTemplates' },
} as const;
export type CachedListMethod = keyof typeof CACHED_LIST_METHODS;
export const isCachedListMethod = (m: string): m is CachedListMethod => Object.hasOwn(CACHED_LIST_METHODS, m);

const sessionId = z.string().min(1).max(128);

export const AppFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    app: z
      .object({ name: z.string().max(200).optional(), version: z.string().max(100).optional(), bundleId: z.string().max(200).optional() })
      .optional(),
    device: z.object({ model: z.string().max(200).optional(), system: z.string().max(200).optional() }).optional(),
  }),
  z.object({
    type: z.literal('message'),
    session: sessionId,
    message: z.unknown(),
    relatedRequestId: z.union([z.string(), z.number()]).optional(),
  }),
  z.object({ type: z.literal('close'), session: sessionId }),
  z.object({
    type: z.literal('rpc'),
    id: z.union([z.string().min(1).max(64), z.number()]),
    method: z.string().min(1).max(100),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
]);
export type AppFrame = z.infer<typeof AppFrameSchema>;

export type GatewayFrame =
  | {
      type: 'welcome';
      protocol: number;
      connectionId: string;
      server: { id: string; slug: string; name: string };
      heartbeatSec: number;
      features: string[];
      files?: { maxBytes: number; maxTtlSec: number; defaultTtlSec: number };
    }
  | { type: 'rpc_result'; id: string | number; result: unknown }
  | { type: 'rpc_error'; id: string | number; error: { code: string; message: string } }
  | { type: 'open'; session: string; agent: { label: string } }
  | { type: 'message'; session: string; message: JsonRpcMessage }
  | { type: 'close'; session: string; reason: string }
  | { type: 'error'; code: string; message: string };
