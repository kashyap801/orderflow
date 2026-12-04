import type { AssistantChatResult } from '../types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface SuccessEnvelope<T> {
  data: T;
  correlationId: string;
}

interface ErrorEnvelope {
  message?: string | string[];
}

let authToken: string | undefined;
let unauthorizedHandler: (() => void) | undefined;

export function setAuthToken(token?: string): void {
  authToken = token;
}

export function setUnauthorizedHandler(handler?: () => void): void {
  unauthorizedHandler = handler;
}

export function assistantChat(message: string): Promise<AssistantChatResult> {
  return api<AssistantChatResult>('/assistant/chat', {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
}

const apiBase = (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (authToken !== undefined) headers.authorization = `Bearer ${authToken}`;

  const response = await fetch(`${apiBase}/api/v1${path}`, {
    ...options,
    headers,
  });

  const text = await response.text();
  const payload = parsePayload(text);

  if (!response.ok) {
    if (response.status === 401) unauthorizedHandler?.();
    throw new ApiError(errorMessage(payload, response.status), response.status);
  }

  if (text.length > 0 && payload === undefined) {
    throw new ApiError('Invalid response from server', response.status);
  }

  const envelope = payload as SuccessEnvelope<T> | undefined;
  return envelope !== undefined && 'data' in envelope ? envelope.data : (payload as T);
}

function parsePayload(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function errorMessage(payload: unknown, status: number): string {
  const error = payload as ErrorEnvelope | undefined;
  if (Array.isArray(error?.message)) return error.message.join(', ');
  return error?.message ?? `Request failed (${status})`;
}
