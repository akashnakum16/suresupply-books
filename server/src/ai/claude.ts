// One place that talks to the Claude API. Every task asks for JSON in a fixed shape (structured outputs),
// and the answer is checked again here before the app uses it. Nothing Claude returns is posted to the
// books directly: it becomes a suggestion that waits for approval.
import Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import type { KeyStore } from './keystore.js';

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (best, default)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (faster, about half the cost)' },
] as const;
export const DEFAULT_MODEL = MODELS[0].id;

/** The part of the SDK client this app uses, so tests can pass a fake one. */
export interface ClaudeClient {
  beta: { messages: { create(params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> } };
}
export type ClientFactory = (apiKey: string) => ClaudeClient;

export const sdkClient: ClientFactory = (apiKey) => new Anthropic({ apiKey, maxRetries: 2, timeout: 5 * 60_000 });

export interface AiContext {
  db: DB;
  keys: KeyStore;
  client: ClientFactory;
}

export function aiModel(db: DB): string {
  const m = getSettings(db).ai_model;
  return MODELS.some((x) => x.id === m) ? m : DEFAULT_MODEL;
}

export interface AskInput<T> {
  task: 'bank' | 'bill' | 'month_end' | 'test' | 'chat' | 'email' | 'hsn' | 'gst_return';
  system: string;
  content: Anthropic.Beta.BetaContentBlockParam[];
  /** JSON schema for structured outputs. */
  schema: Record<string, unknown>;
  /** The same shape in zod: the answer is checked against it before use. */
  check: z.ZodType<T>;
  effort?: 'low' | 'medium' | 'high';
  maxTokens?: number;
}

export function needKey(ctx: AiContext) {
  if (!ctx.keys.get()) throw new UserError('Add your Claude API key first: Settings › Claude assistant.');
}

/** Runs one request and returns the checked JSON answer. Errors come back as plain-English UserErrors. */
export async function askJson<T>(ctx: AiContext, input: AskInput<T>): Promise<{ data: T; runId: number }> {
  const key = ctx.keys.get();
  if (!key) throw new UserError('Add your Claude API key first: Settings › Claude assistant.');
  const model = aiModel(ctx.db);
  const started = Date.now();
  let msg: Anthropic.Beta.BetaMessage;
  try {
    msg = await ctx.client(key).beta.messages.create({
      model,
      max_tokens: input.maxTokens ?? 16000,
      // If a safety check declines the request, the API retries it on a suitable model instead of stopping.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: input.effort ?? 'medium', format: { type: 'json_schema', schema: input.schema } },
      system: input.system,
      messages: [{ role: 'user', content: input.content }],
    });
  } catch (e) {
    const err = friendlyError(e);
    logRun(ctx.db, input.task, model, null, Date.now() - started, err);
    throw new UserError(err);
  }
  const usage = msg.usage;
  if (msg.stop_reason === 'refusal') {
    logRun(ctx.db, input.task, model, usage, Date.now() - started, 'refused');
    throw new UserError('Claude declined this request. Nothing was changed. Try again with fewer lines, or do these by hand.');
  }
  if (msg.stop_reason === 'max_tokens') {
    logRun(ctx.db, input.task, model, usage, Date.now() - started, 'too long');
    throw new UserError('The answer was too long and got cut off. Nothing was changed. Try fewer lines at a time.');
  }
  const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    logRun(ctx.db, input.task, model, usage, Date.now() - started, 'bad json');
    throw new UserError('Claude sent back an answer the app could not read. Nothing was changed. Try again.');
  }
  const ok = input.check.safeParse(parsed);
  if (!ok.success) {
    logRun(ctx.db, input.task, model, usage, Date.now() - started, 'wrong shape');
    throw new UserError('Claude sent back an answer in the wrong shape. Nothing was changed. Try again.');
  }
  const runId = logRun(ctx.db, input.task, msg.model || model, usage, Date.now() - started, null);
  return { data: ok.data, runId };
}

export function logRun(db: DB, task: string, model: string, usage: Anthropic.Beta.BetaUsage | null, ms: number, error: string | null) {
  return Number(
    db
      .prepare('INSERT INTO ai_runs(task,model,input_tokens,output_tokens,ms,error) VALUES (?,?,?,?,?,?)')
      .run(task, model, usage ? usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : 0, usage?.output_tokens ?? 0, ms, error).lastInsertRowid,
  );
}

/** Maps SDK errors to messages Akash can act on. Never includes the key. */
export function friendlyError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return 'The Claude API key was refused. Check it in Settings › Claude assistant, or make a new one in the Claude Console.';
  if (e instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use that model. Pick another model in Settings › Claude assistant.';
  if (e instanceof Anthropic.RateLimitError) return 'Claude is busy or your account hit its usage limit. Wait a minute and try again, or check your limits in the Claude Console.';
  if (e instanceof Anthropic.BadRequestError) {
    const m = String((e as Error).message);
    if (/credit balance/i.test(m)) return 'Your Claude account has no credit left. Add credit in the Claude Console › Billing.';
    return `Claude could not take this request: ${m.replace(/sk-ant-[\w-]+/g, '[key]').slice(0, 200)}`;
  }
  if (e instanceof Anthropic.APIConnectionError) return 'Could not reach Claude. Check the internet connection and try again.';
  if (e instanceof Anthropic.InternalServerError) return 'Claude had a problem on its side. Try again in a few minutes.';
  if (e instanceof Anthropic.APIError) return `Claude returned an error (${e.status ?? '?'}). Try again.`;
  return `Could not reach Claude: ${String((e as Error)?.message ?? e).replace(/sk-ant-[\w-]+/g, '[key]').slice(0, 200)}`;
}

/** Tokens used and an estimate in dollars, per month, for the Settings card. */
export function usageSummary(db: DB) {
  const PRICE: Record<string, [number, number]> = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10] };
  const rows = db
    .prepare(
      `SELECT substr(created_at,1,7) AS month, model, COUNT(*) AS runs, SUM(input_tokens) AS input, SUM(output_tokens) AS output
         FROM ai_runs GROUP BY month, model ORDER BY month DESC LIMIT 24`,
    )
    .all() as { month: string; model: string; runs: number; input: number; output: number }[];
  return rows.map((r) => {
    const [i, o] = PRICE[r.model] ?? PRICE[DEFAULT_MODEL];
    return { ...r, usd: Math.round(((r.input * i + r.output * o) / 1e6) * 100) / 100 };
  });
}
