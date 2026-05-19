import { FIGURE_TYPES } from '../core/prompts/figureTypes';
import { ACADEMIC_FIGURE_SYSTEM_PROMPT, TEMPLATE_FIGURE_SYSTEM_PROMPT } from '../core/prompts/systemPrompt';
import { apiFetch } from '../lib/apiFetch';
import { readSseStream } from '../lib/sse';
import type { ColorValues, FigureType, SecureSettings } from '../types/models';

export interface ClaudeFigureDraft {
  figure_number: number;
  title: string;
  suggested_figure_type: FigureType;
  suggested_aspect_ratio: string;
  prompt: string;
  source_section_titles: string[];
  rationale: string;
}

export interface ClaudeResponse {
  figures: ClaudeFigureDraft[];
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
  durationMs: number;
}

export interface ClaudeStreamUpdate {
  event: string;
  rawText: string;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

interface ClaudeRequest {
  secureSettings: SecureSettings;
  sections: Array<{ title: string; content: string; level: number }>;
  colorScheme: ColorValues;
  paperField?: string;
  requestedFigureTypes: FigureType[];
  maxCount: number;
  customRequest?: string;
  templateMode?: boolean;
}

interface ClaudeStreamOptions {
  onUpdate?: (update: ClaudeStreamUpdate) => void;
}

function serializeColorScheme(colorScheme: ColorValues): string {
  return JSON.stringify(
    {
      primary: colorScheme.primary,
      secondary: colorScheme.secondary,
      tertiary: colorScheme.tertiary,
      text: colorScheme.text,
      fill: colorScheme.fill,
      section_bg: colorScheme.sectionBg,
      border: colorScheme.border,
      arrow: colorScheme.arrow,
    },
    null,
    2,
  );
}

function buildUserPrompt(request: ClaudeRequest): string {
  let typeHint = '';
  if (request.requestedFigureTypes.length > 0) {
    const typeDescriptions = request.requestedFigureTypes
      .filter((figureType) => figureType in FIGURE_TYPES)
      .map((figureType) => `- ${figureType}: ${FIGURE_TYPES[figureType].description}`);
    if (typeDescriptions.length > 0) {
      typeHint = `\n\nPreferred figure types for this paper:\n${typeDescriptions.join('\n')}`;
    }
  }

  const sectionText = request.sections
    .map((section, index) => `## Section ${index + 1}: ${section.title || 'Untitled'}\n${section.content}`)
    .join('\n\n');

  let requestBlock = '';
  const userRequest = [request.paperField ? `Academic field: ${request.paperField}` : '', request.customRequest?.trim() ?? '']
    .filter(Boolean)
    .join('\n');
  if (userRequest) {
    requestBlock = `\n\nUser requested figures (highest priority):\n${userRequest}\n`;
  }

  const countHint = request.maxCount > 0 ? `Generate at most ${request.maxCount} figure prompt(s). ` : '';

  return (
    'Color palette to use (map exactly to the roles described in the system prompt):\n' +
    `\`\`\`json\n${serializeColorScheme(request.colorScheme)}\n\`\`\`` +
    `${typeHint}\n\n` +
    `${requestBlock}\n` +
    '--- PAPER SECTIONS ---\n\n' +
    `${sectionText}\n\n` +
    '--- END OF PAPER ---\n\n' +
    `${countHint}` +
    "Generate figure prompts that best match the user's request and the paper. " +
    'If no explicit user request is provided, generate one figure prompt per major section above. ' +
    "Never include rulers, margin guides, or any visible measurement text like '16px', '0.5pt', or '75%'. " +
    'Return ONLY valid JSON array as specified in the system prompt. ' +
    'Each prompt field must be at least 500 words and extremely precise.'
  );
}

function buildTemplateUserPrompt(request: ClaudeRequest): string {
  const colorBlock = serializeColorScheme(request.colorScheme);
  const countHint = request.maxCount > 0 ? `Generate exactly ${request.maxCount} template figure(s). ` : 'Generate 1 template figure. ';

  let typeHint = '';
  if (request.requestedFigureTypes.length > 0) {
    const typeDescriptions = request.requestedFigureTypes
      .filter((figureType) => figureType in FIGURE_TYPES)
      .map((figureType) => `- ${figureType}: ${FIGURE_TYPES[figureType].description}`);
    if (typeDescriptions.length > 0) {
      typeHint = `\n\nUse these figure types:\n${typeDescriptions.join('\n')}`;
    }
  }

  return (
    'Color palette to use (map exactly to the roles described in the system prompt):\n' +
    `\`\`\`json\n${colorBlock}\n\`\`\`` +
    `${typeHint}\n\n` +
    `${countHint}` +
    'Generate purely structural, text-free layout template(s). ' +
    'Do NOT include any text, labels, annotations, numbers, or symbols of any kind. ' +
    'Every element must be a shape, line, or arrow only. ' +
    'Return ONLY valid JSON array as specified in the system prompt.'
  );
}

function parseClaudeContent(rawText: string): ClaudeFigureDraft[] {
  let text = rawText.trim();
  if (text.startsWith('```')) {
    const lines = text.split('\n');
    const innerLines = lines.slice(1);
    if (innerLines.length > 0 && innerLines[innerLines.length - 1].trim() === '```') {
      innerLines.pop();
    }
    text = innerLines.join('\n').trim();
  }

  const direct = tryParseArray(text);
  if (direct) return direct;

  const match = text.match(/\[[\s\S]*\]/);
  return match ? tryParseArray(match[0]) ?? [] : [];
}

function tryParseArray(text: string): ClaudeFigureDraft[] | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return parsed.map((item, index) => normalizeFigure(item, index)).filter((item): item is ClaudeFigureDraft => Boolean(item));
  } catch {
    return undefined;
  }
}

function normalizeFigure(input: unknown, index: number): ClaudeFigureDraft | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input as Record<string, unknown>;
  const prompt = String(candidate.prompt ?? '').trim();
  if (!prompt) return undefined;
  const figureType = String(candidate.suggested_figure_type ?? candidate.figure_type ?? 'overall_framework') as FigureType;
  return {
    figure_number: Number(candidate.figure_number ?? index + 1),
    title: String(candidate.title ?? `Figure ${index + 1}`),
    suggested_figure_type: figureType,
    suggested_aspect_ratio: String(candidate.suggested_aspect_ratio ?? '16:9'),
    prompt,
    source_section_titles: Array.isArray(candidate.source_section_titles) ? candidate.source_section_titles.map((item) => String(item)) : [],
    rationale: String(candidate.rationale ?? ''),
  };
}

type TextApiKind = 'messages' | 'chat_completions' | 'responses';

interface TextApiEndpoint {
  kind: TextApiKind;
  url: string;
}

function joinApiPath(baseUrl: string, path: string): string {
  if (baseUrl.endsWith('/v1') && path.startsWith('/v1/')) {
    return `${baseUrl}${path.slice(3)}`;
  }
  return `${baseUrl}${path}`;
}

function isOpenAiCompatibleTextSettings(settings: SecureSettings): boolean {
  const baseUrl = settings.claudeBaseUrl.toLowerCase();
  const model = settings.claudeModel.toLowerCase();
  return (
    baseUrl.includes('openai.com') ||
    /^(gpt-|chatgpt-|o\d|deepseek-|qwen-|glm-|moonshot-|kimi-)/.test(model)
  );
}

export function resolveClaudeApiEndpoint(settings: SecureSettings): TextApiEndpoint {
  const raw = settings.claudeBaseUrl.trim() || 'https://api.anthropic.com';
  const url = raw.replace(/\/+$/, '');
  const lowerUrl = url.toLowerCase();

  if (lowerUrl.endsWith('/v1/message')) {
    return { kind: 'messages', url: url.replace(/\/v1\/message$/i, '/v1/messages') };
  }
  if (lowerUrl.endsWith('/v1/messages')) {
    return { kind: 'messages', url };
  }
  if (lowerUrl.endsWith('/v1/chat/completions')) {
    return { kind: 'chat_completions', url };
  }
  if (lowerUrl.endsWith('/v1/responses')) {
    return { kind: 'responses', url };
  }

  if (isOpenAiCompatibleTextSettings(settings)) {
    return { kind: 'chat_completions', url: joinApiPath(url, '/v1/chat/completions') };
  }

  return { kind: 'messages', url: joinApiPath(url, '/v1/messages') };
}

function buildTextApiRequest(
  request: ClaudeRequest,
  apiKind: TextApiKind,
): RequestInit {
  const systemPrompt = request.templateMode ? TEMPLATE_FIGURE_SYSTEM_PROMPT : ACADEMIC_FIGURE_SYSTEM_PROMPT;
  const userPrompt = request.templateMode ? buildTemplateUserPrompt(request) : buildUserPrompt(request);

  if (apiKind === 'messages') {
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': request.secureSettings.claudeApiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: request.secureSettings.claudeModel,
        max_tokens: 8192,
        stream: true,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    };
  }

  if (apiKind === 'chat_completions') {
    return {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${request.secureSettings.claudeApiKey}`,
      },
      body: JSON.stringify({
        model: request.secureSettings.claudeModel,
        max_tokens: 8192,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    };
  }

  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${request.secureSettings.claudeApiKey}`,
    },
    body: JSON.stringify({
      model: request.secureSettings.claudeModel,
      instructions: systemPrompt,
      input: userPrompt,
      max_output_tokens: 8192,
    }),
  };
}

function collectText(value: unknown): string {
  const chunks: string[] = [];

  const visit = (node: unknown) => {
    if (typeof node === 'string') {
      chunks.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;

    const record = node as Record<string, unknown>;
    const text = record.text ?? record.output_text;
    if (typeof text === 'string') chunks.push(text);
    if (record.content) visit(record.content);
  };

  visit(value);
  return chunks.join('');
}

function extractTextFromResponse(result: Record<string, unknown>, apiKind: TextApiKind): string {
  if (apiKind === 'messages') {
    return collectText(result.content);
  }

  if (apiKind === 'chat_completions') {
    const choices = result.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const firstChoice = choices[0] as Record<string, unknown>;
      const message = firstChoice.message as Record<string, unknown> | undefined;
      if (message?.content) return collectText(message.content);
      if (firstChoice.text) return collectText(firstChoice.text);
    }
  }

  if (apiKind === 'responses') {
    if (typeof result.output_text === 'string') return result.output_text;
    if (result.output) return collectText(result.output);
  }

  return collectText(result);
}

function extractTokenUsage(
  result: Record<string, unknown>,
): { inputTokens: number; outputTokens: number } {
  const usage = (result.usage ?? {}) as Record<string, unknown>;
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
  return {
    inputTokens: typeof inputTokens === 'number' ? inputTokens : 0,
    outputTokens: typeof outputTokens === 'number' ? outputTokens : 0,
  };
}

function emitUpdate(
  options: ClaudeStreamOptions | undefined,
  update: ClaudeStreamUpdate,
): void {
  options?.onUpdate?.(update);
}

async function readJsonResponse(
  response: Response,
  request: ClaudeRequest,
  startedAt: number,
  apiKind: TextApiKind,
  options?: ClaudeStreamOptions,
): Promise<ClaudeResponse> {
  let result: Record<string, unknown>;
  try {
    result = (await response.json()) as Record<string, unknown>;
  } catch (jsonError) {
    console.error('[claudeClient] JSON parse failed:', jsonError);
    throw new Error('文本模型 API 响应解析失败：返回内容不是有效的 JSON');
  }

  const text = extractTextFromResponse(result, apiKind);
  const usage = extractTokenUsage(result);
  const update = {
    event: 'message_stop',
    rawText: text,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    model: typeof result.model === 'string' ? result.model : request.secureSettings.claudeModel,
  } satisfies ClaudeStreamUpdate;
  emitUpdate(options, update);

  return {
    figures: parseClaudeContent(text).slice(0, request.maxCount),
    rawText: text,
    inputTokens: update.inputTokens,
    outputTokens: update.outputTokens,
    model: update.model,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

export async function generateClaudePrompts(
  request: ClaudeRequest,
  options?: ClaudeStreamOptions,
): Promise<ClaudeResponse> {
  const endpoint = resolveClaudeApiEndpoint(request.secureSettings);
  const startedAt = performance.now();

  let response: Response;
  try {
    response = await apiFetch(endpoint.url, buildTextApiRequest(request, endpoint.kind));
  } catch (fetchError) {
    const msg = fetchError instanceof Error ? fetchError.message : String(fetchError);
    console.error('[claudeClient] fetch failed:', fetchError);
    throw new Error(`文本模型 API 网络请求失败：${msg}`);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '(无法读取响应)');
    throw new Error(`文本模型 API 请求失败 (${response.status})：${detail.slice(0, 300)}`);
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (endpoint.kind !== 'messages' || !contentType.includes('text/event-stream')) {
    return readJsonResponse(response, request, startedAt, endpoint.kind, options);
  }

  if (!response.body) {
    throw new Error('文本模型 API 返回了空响应流');
  }

  const streamState: ClaudeStreamUpdate = {
    event: 'message_start',
    rawText: '',
    inputTokens: 0,
    outputTokens: 0,
    model: request.secureSettings.claudeModel,
  };

  try {
    await readSseStream(response.body, (message) => {
      if (!message.data.trim() || message.event === 'ping') return;

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(message.data) as Record<string, unknown>;
      } catch (parseError) {
        console.error('[claudeClient] SSE payload parse failed:', parseError, message.data);
        throw new Error('文本模型 API 流式响应解析失败：收到无效事件数据');
      }

      if (message.event === 'error') {
        const error = payload.error as { message?: string } | undefined;
        throw new Error(`文本模型 API 流式响应异常：${error?.message ?? message.data}`);
      }

      if (message.event === 'message_start') {
        const messagePayload = payload.message as {
          model?: string;
          usage?: { input_tokens?: number; output_tokens?: number };
        } | undefined;
        streamState.model = messagePayload?.model ?? streamState.model;
        streamState.inputTokens = messagePayload?.usage?.input_tokens ?? streamState.inputTokens;
        streamState.outputTokens = messagePayload?.usage?.output_tokens ?? streamState.outputTokens;
      }

      if (message.event === 'content_block_start') {
        const contentBlock = payload.content_block as { type?: string; text?: string } | undefined;
        if (contentBlock?.type === 'text' && contentBlock.text) {
          streamState.rawText += contentBlock.text;
        }
      }

      if (message.event === 'content_block_delta') {
        const delta = payload.delta as { type?: string; text?: string } | undefined;
        if (delta?.type === 'text_delta' && delta.text) {
          streamState.rawText += delta.text;
        }
      }

      if (message.event === 'message_delta') {
        const usage = payload.usage as { input_tokens?: number; output_tokens?: number } | undefined;
        if (typeof usage?.input_tokens === 'number') streamState.inputTokens = usage.input_tokens;
        if (typeof usage?.output_tokens === 'number') streamState.outputTokens = usage.output_tokens;
      }

      streamState.event = message.event;
      emitUpdate(options, { ...streamState });
    });
  } catch (streamError) {
    const message = streamError instanceof Error ? streamError.message : String(streamError);
    throw new Error(`文本模型 API 流式请求失败：${message}`);
  }

  return {
    figures: parseClaudeContent(streamState.rawText).slice(0, request.maxCount),
    rawText: streamState.rawText,
    inputTokens: streamState.inputTokens,
    outputTokens: streamState.outputTokens,
    model: streamState.model,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
