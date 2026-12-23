import { setTimeout as delay } from 'node:timers/promises';
import { VerifyError, errorMessage } from '../errors.js';
import type { ModelAdapter, ModelReply, ModelToolCall } from '../agent/model.js';
import { CHATGPT_API_ROOT, MANAGE_USAGE_URL, activeChatGPTAccount, assertChatGPTAllowedHere, chatgptAccessToken, markPlanNoticeShown, type ChatGPTAccount, type ChatGPTAuthEnvironment } from './auth.js';

export interface ChatGPTOptions {
  /** A model slug from your ChatGPT account's model list, such as 'gpt-6.2-sol'. npx @revyl/verify chatgpt status lists them. */
  model: string;
  /** Reasoning effort for models that reason, such as 'low'. Left out, the model's default applies. */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  /** Attempts after a temporary failure (HTTP 503 or a network error). Defaults to 2. A usage limit is never retried. */
  maxRetries?: number;
}

export interface ChatGPTModel {
  slug: string;
  displayName: string;
}

const TOOL_NAMESPACE = 'verify';
const USAGE_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded';
const RETRYABLE_CODES = new Set(['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable']);
const MODEL_LIST_TIMEOUT_MS = 30_000;
const chatgptAdapters = new WeakMap<ModelAdapter, () => Promise<void>>();
let noticeShownThisProcess = false;

/** True for an adapter made by chatgpt(), whose steps run on the signed-in user's ChatGPT plan. */
export function isChatGPTModel(model: ModelAdapter): boolean {
  return chatgptAdapters.has(model);
}

/**
 * Throws unless a chatgpt() adapter has a usable sign-in, refreshed near expiry, and its model is in the account's list.
 * Called before a session starts or a step touches the device. Other adapters pass.
 */
export async function assertChatGPTReady(model: ModelAdapter, signal?: AbortSignal): Promise<void> {
  const check = chatgptAdapters.get(model);
  if (check) await untilAborted(check(), signal);
}

/** Stops waiting when signal aborts but lets the work finish, so a token refresh already sent still saves its rotated token. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * A model on your ChatGPT plan through OpenAI's Responses API, after npx @revyl/verify chatgpt login.
 * It runs on the account that is active when it is first used and stays on that one. Tokens go only to auth.openai.com and
 * api.openai.com, never to Revyl.
 */
export function chatgpt(options: ChatGPTOptions, env: ChatGPTAuthEnvironment = {}): ModelAdapter {
  assertChatGPTAllowedHere();
  const model = typeof options?.model === 'string' ? options.model.trim() : '';
  if (!model || !/^[\w.:-]{1,128}$/.test(model)) throw new VerifyError('INVALID_ARGUMENT', 'chatgpt() model must be a model slug from your ChatGPT account, such as gpt-6.2-sol. npx @revyl/verify chatgpt status lists them.');
  const retries = options.maxRetries ?? 2;
  if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new VerifyError('INVALID_ARGUMENT', 'maxRetries must be an integer from 0 to 5.');
  if (options.reasoningEffort !== undefined && !['minimal', 'low', 'medium', 'high'].includes(options.reasoningEffort)) throw new VerifyError('INVALID_ARGUMENT', "chatgpt() reasoningEffort must be 'minimal', 'low', 'medium' or 'high'.");
  const name = `chatgpt/${model}`;
  let resolved: Promise<ChatGPTAccount> | undefined;
  const account = () => (resolved ??= activeChatGPTAccount(env).catch((error: unknown) => {
    resolved = undefined;
    throw error;
  }));
  let modelChecked: Promise<void> | undefined;
  const checkListed = () => (modelChecked ??= account().then((pinned) => checkModel(model, env, pinned)).catch((error: unknown) => {
    modelChecked = undefined;
    throw error;
  }));
  const adapter: ModelAdapter = {
    name,
    async complete(turn, signal) {
      await showPlanNotice(env, await account());
      await untilAborted(checkListed(), signal);
      const body = {
        model,
        instructions: turn.system,
        input: [{
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: turn.text },
            { type: 'input_image', image_url: `data:image/png;base64,${Buffer.from(turn.image.png).toString('base64')}` },
          ],
        }],
        tools: [{
          type: 'namespace',
          name: TOOL_NAMESPACE,
          description: 'Controls for the device under test.',
          tools: turn.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters })),
        }],
        tool_choice: 'required',
        parallel_tool_calls: false,
        ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
        store: false,
        stream: true,
      };
      return send(name, body, retries, env, await account(), signal);
    },
  };
  chatgptAdapters.set(adapter, async () => {
    await chatgptAccessToken(env, { account: await account() });
    await checkListed();
  });
  return adapter;
}

/** The models a saved ChatGPT account, by default the active one, may use, in the server's order, from GET /v1/models. */
export async function listChatGPTModels(env: ChatGPTAuthEnvironment = {}, account?: ChatGPTAccount): Promise<ChatGPTModel[]> {
  const fetchImpl = env.fetch ?? fetch;
  const pinned = account ?? await activeChatGPTAccount(env);
  for (let refreshed = false; ; refreshed = true) {
    const { token } = await chatgptAccessToken(env, { account: pinned, forceRefresh: refreshed });
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${CHATGPT_API_ROOT}/models`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS) });
      text = await response.text();
    } catch {
      throw new VerifyError('MODEL_ERROR', 'Could not reach api.openai.com to list your ChatGPT models. Check the network and try again.');
    }
    if (response.status === 401 && !refreshed) continue;
    if (!response.ok) throw refusal('chatgpt', response, text, [token]);
    let models: unknown;
    try {
      models = (JSON.parse(text) as { models?: unknown }).models;
    } catch {}
    if (!Array.isArray(models)) throw new VerifyError('MODEL_ERROR', 'api.openai.com returned a model list Verify could not read.');
    return models
      .filter((entry): entry is { slug: string; display_name?: unknown; visibility?: unknown } => Boolean(entry) && typeof entry.slug === 'string' && entry.visibility === 'list')
      .map((entry) => ({ slug: entry.slug, displayName: typeof entry.display_name === 'string' ? entry.display_name : entry.slug }));
  }
}

async function checkModel(model: string, env: ChatGPTAuthEnvironment, account: ChatGPTAccount): Promise<void> {
  const models = await listChatGPTModels(env, account);
  if (models.some((entry) => entry.slug === model)) return;
  const available = models.slice(0, 12).map((entry) => `chatgpt/${entry.slug}`).join(', ');
  throw new VerifyError('INVALID_ARGUMENT', `'${model}' is not in your ChatGPT account's model list${available ? `. Pick one of ${available}` : ''}. npx @revyl/verify chatgpt status lists them.`);
}

async function showPlanNotice(env: ChatGPTAuthEnvironment, account: ChatGPTAccount): Promise<void> {
  if (noticeShownThisProcess) return;
  noticeShownThisProcess = true;
  const { record } = await chatgptAccessToken(env, { account });
  if (record.plan_notice_shown) return;
  process.stderr.write(planNotice());
  await markPlanNoticeShown(env, account.name);
}

export function planNotice(): string {
  return [
    "You're using your ChatGPT plan.",
    "Model calls on chatgpt/ models count toward your ChatGPT plan, and Revyl doesn't charge for them. Revyl's own usage is separate: device time and, by default, finding elements on the screen.",
    `Manage usage: ${MANAGE_USAGE_URL}`,
    '',
  ].join('\n');
}

async function send(name: string, body: unknown, retries: number, env: ChatGPTAuthEnvironment, account: ChatGPTAccount, signal: AbortSignal): Promise<ModelReply> {
  const fetchImpl = env.fetch ?? fetch;
  let refreshed = false;
  for (let attempt = 0; ; attempt += 1) {
    const { token } = await chatgptAccessToken(env, { account, forceRefresh: refreshed });
    let response: Response;
    try {
      response = await fetchImpl(`${CHATGPT_API_ROOT}/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (attempt < retries) {
        await delay(1_000 * 3 ** attempt, undefined, { signal });
        continue;
      }
      throw new VerifyError('MODEL_ERROR', `Could not reach ${name} at api.openai.com: ${scrub(errorMessage(error), [token])}. Check the network and try again.`);
    }
    if (response.ok) return readStream(name, response, [token]);
    const text = await response.text();
    if (response.status === 401 && !refreshed) {
      refreshed = true;
      continue;
    }
    const code = errorCode(text);
    if ((response.status === 503 || RETRYABLE_CODES.has(code ?? '')) && attempt < retries) {
      await delay(1_000 * 3 ** attempt, undefined, { signal });
      continue;
    }
    throw refusal(name, response, text, [token]);
  }
}

async function readStream(name: string, response: Response, secrets: string[]): Promise<ModelReply> {
  const requestId = response.headers.get('x-request-id') ?? undefined;
  let toolCall: ModelToolCall | undefined;
  let text = '';
  let completed: Record<string, unknown> | undefined;
  let truncated = false;
  const handle = (event: Record<string, unknown>) => {
    switch (event.type) {
      case 'response.output_item.done': {
        const item = asRecord(event.item);
        if (item.type === 'function_call' && typeof item.name === 'string' && !toolCall) {
          toolCall = { name: toolName(item.name), arguments: parseArguments(item.arguments) };
        }
        if (item.type === 'message' && Array.isArray(item.content)) {
          text += (item.content as Array<Record<string, unknown>>).filter((part) => part.type === 'output_text').map((part) => String(part.text ?? '')).join('');
        }
        break;
      }
      case 'response.completed':
        completed = asRecord(event.response);
        break;
      case 'response.incomplete': {
        const reason = asRecord(asRecord(event.response).incomplete_details).reason;
        if (reason === 'max_output_tokens') {
          truncated = true;
          completed = asRecord(event.response);
          break;
        }
        throw new VerifyError('MODEL_ERROR', `${name} stopped before finishing (${typeof reason === 'string' ? reason.slice(0, 60) : 'incomplete'})${requestId ? `; request id ${requestId}` : ''}.`);
      }
      case 'response.failed':
      case 'error': {
        const error = event.type === 'error' ? event : asRecord(asRecord(event.response).error);
        const code = typeof error.code === 'string' ? error.code : undefined;
        if (code === USAGE_LIMIT_CODE) throw usageLimit(name, requestId);
        const message = typeof error.message === 'string' ? scrub(error.message, secrets).slice(0, 300) : 'no error message';
        throw new VerifyError('MODEL_ERROR', `${name} failed${code ? ` (${code})` : ''}: ${message}${requestId ? `; request id ${requestId}` : ''}`);
      }
    }
  };
  if (!response.body) throw new VerifyError('MODEL_ERROR', `${name} returned no response stream.`);
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let event: unknown;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      handle(asRecord(event));
    }
  }
  if (!completed) throw new VerifyError('MODEL_ERROR', `${name}'s response stream ended before response.completed${requestId ? `; request id ${requestId}` : ''}. Try again.`);
  const usage = asRecord(completed.usage);
  const trimmed = text.trim();
  return {
    ...(toolCall ? { toolCall } : {}),
    ...(trimmed ? { text: trimmed } : {}),
    usage: { inputTokens: count(usage.input_tokens), outputTokens: count(usage.output_tokens) },
    ...(truncated ? { truncated: true } : {}),
  };
}

function toolName(name: string): string {
  for (const separator of ['.', '__', '/', ':']) {
    if (name.startsWith(`${TOOL_NAMESPACE}${separator}`)) return name.slice(TOOL_NAMESPACE.length + separator.length);
  }
  return name;
}

function usageLimit(name: string, requestId: string | undefined): VerifyError {
  return new VerifyError(
    'CHATGPT_USAGE_LIMIT',
    `Your ChatGPT plan's usage limit for Verify was reached, so ${name} stopped and nothing fell back to Revyl's agent. Manage usage: ${MANAGE_USAGE_URL}. To keep going on Revyl credits, leave model out.${requestId ? ` Request id ${requestId}.` : ''}`,
    { httpStatus: 429 },
  );
}

function refusal(name: string, response: Response, text: string, secrets: string[]): VerifyError {
  const code = errorCode(text);
  const requestId = response.headers.get('x-request-id') ?? undefined;
  if (code === USAGE_LIMIT_CODE) return usageLimit(name, requestId);
  const message = scrub(errorText(text), secrets).slice(0, 300).replace(/[.\s]*$/, '.');
  const next = response.status === 401 ? ' Run npx @revyl/verify chatgpt login again.'
    : code === 'subscription_sharing_user_not_eligible' ? ' ChatGPT plan usage is not available for this account or workspace; use a model with an API key instead.'
    : code === 'subscription_sharing_unsupported_capability' ? ' This model or input is not supported on ChatGPT plan usage; pick another model from npx @revyl/verify chatgpt status.'
    : response.status >= 500 ? ' Try again later.' : '';
  return new VerifyError('MODEL_ERROR', `${name} at api.openai.com refused the request (HTTP ${response.status}${code ? `, ${code}` : ''}): ${message}${next}${requestId ? ` Request id ${requestId}.` : ''}`, { httpStatus: response.status });
}

function errorCode(text: string): string | undefined {
  try {
    const code = asRecord(asRecord(JSON.parse(text)).error).code;
    return typeof code === 'string' ? code.slice(0, 80) : undefined;
  } catch {
    return undefined;
  }
}

function errorText(text: string): string {
  try {
    const body = asRecord(JSON.parse(text));
    const message = asRecord(body.error).message ?? body.detail ?? body.message;
    if (typeof message === 'string') return message;
  } catch {}
  const plain = text.replace(/\s+/g, ' ').trim();
  return plain && !plain.startsWith('<') ? plain : 'no error message';
}

function scrub(text: string, secrets: string[]): string {
  return secrets.reduce((out, secret) => (secret.length >= 4 ? out.split(secret).join('[redacted]') : out), text).replace(/Bearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]');
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return asRecord(value);
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return {};
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}
