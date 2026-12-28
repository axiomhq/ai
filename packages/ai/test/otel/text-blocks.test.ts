import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { axiomAIMiddlewareV2, axiomAIMiddlewareV3 } from '../../src/otel/middleware';
import { TextAggregatorV2, TextAggregatorV3 } from '../../src/otel/streaming/aggregators';
import { createOtelTestSetup } from '../helpers/otel-test-setup';

const otelTestSetup = createOtelTestSetup();

beforeAll(() => {
  otelTestSetup.setup();
});

beforeEach(() => {
  otelTestSetup.reset();
});

afterAll(async () => {
  await otelTestSetup.cleanup();
});

const variants = [
  {
    version: 'V2',
    middleware: () => axiomAIMiddlewareV2() as any,
    model: { specificationVersion: 'v2', provider: 'mock', modelId: 'text-blocks-model' },
    finishReason: 'tool-calls',
    stopReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    toolCall: { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: '{}' },
  },
  {
    version: 'V3',
    middleware: () => axiomAIMiddlewareV3() as any,
    model: { specificationVersion: 'v3', provider: 'mock', modelId: 'text-blocks-model' },
    finishReason: { unified: 'tool-calls', raw: undefined },
    stopReason: { unified: 'stop', raw: undefined },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 2 } },
    toolCall: { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: '{}' },
  },
] as const;

const params = { prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };

function textBlock(id: string, ...deltas: string[]) {
  return [
    { type: 'text-start', id },
    ...deltas.map((delta) => ({ type: 'text-delta', id, delta })),
    { type: 'text-end', id },
  ];
}

async function runStream(variant: (typeof variants)[number], chunks: unknown[]) {
  const ret = await variant.middleware().wrapStream({
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    }),
    params,
    model: variant.model,
  });
  const reader = ret.stream.getReader();
  while (!(await reader.read()).done) {
    // drain
  }
  return getParentSpan();
}

async function runGenerate(variant: (typeof variants)[number], content: unknown[]) {
  await variant.middleware().wrapGenerate({
    doGenerate: async () => ({
      content,
      finishReason: variant.finishReason,
      usage: variant.usage,
      warnings: [],
    }),
    params,
    model: variant.model,
  });
  return getParentSpan();
}

function getParentSpan() {
  const span = otelTestSetup.getSpans().find((s) => s.name === 'chat text-blocks-model');
  expect(span).toBeDefined();
  return span!;
}

function lastAssistantMessage(span: ReturnType<typeof getParentSpan>) {
  const messages = JSON.parse(span.attributes['gen_ai.input.messages'] as string);
  return messages.filter((m: { role: string }) => m.role === 'assistant').at(-1);
}

describe.each(variants)('assistant text with several text blocks ($version)', (variant) => {
  it('records every streamed text block, in order, in the output messages', async () => {
    const span = await runStream(variant, [
      ...textBlock('a', 'Hello ', 'there. '),
      ...textBlock('b', 'Second ', 'block.'),
      { type: 'finish', finishReason: variant.stopReason, usage: variant.usage },
    ]);

    expect(JSON.parse(span.attributes['gen_ai.output.messages'] as string)).toEqual([
      { role: 'assistant', content: 'Hello there. Second block.' },
    ]);
  });

  it('records streamed text next to a tool call on the assistant input message', async () => {
    const span = await runStream(variant, [
      ...textBlock('a', 'Let me check. '),
      variant.toolCall,
      ...textBlock('b', 'One moment.'),
      { type: 'finish', finishReason: variant.finishReason, usage: variant.usage },
    ]);

    const assistant = lastAssistantMessage(span);
    expect(assistant.content).toBe('Let me check. One moment.');
    expect(assistant.tool_calls).toHaveLength(1);
  });

  it('records a single streamed text block exactly as before', async () => {
    const span = await runStream(variant, [
      ...textBlock('a', 'Only ', 'one.'),
      { type: 'finish', finishReason: variant.stopReason, usage: variant.usage },
    ]);

    expect(span.attributes['gen_ai.output.messages']).toBe(
      JSON.stringify([{ role: 'assistant', content: 'Only one.' }]),
    );
  });

  it('records a stream with only a tool call exactly as before', async () => {
    const span = await runStream(variant, [
      variant.toolCall,
      { type: 'finish', finishReason: variant.finishReason, usage: variant.usage },
    ]);

    const assistant = lastAssistantMessage(span);
    expect(assistant.content).toBeNull();
    expect(assistant.tool_calls).toHaveLength(1);
    expect(span.attributes['gen_ai.output.messages']).toBeUndefined();
  });

  it('records a stream with no content exactly as before', async () => {
    const span = await runStream(variant, [
      { type: 'finish', finishReason: variant.stopReason, usage: variant.usage },
    ]);

    expect(span.attributes['gen_ai.output.messages']).toBe(
      JSON.stringify([{ role: 'assistant', content: '' }]),
    );
  });

  it('records every text block of a non-streamed response with a tool call', async () => {
    const span = await runGenerate(variant, [
      { type: 'text', text: 'Let me check. ' },
      variant.toolCall,
      { type: 'text', text: 'One moment.' },
    ]);

    const assistant = lastAssistantMessage(span);
    expect(assistant.content).toBe('Let me check. One moment.');
    expect(assistant.tool_calls).toHaveLength(1);
  });

  it('records a non-streamed response with one text block and a tool call as before', async () => {
    const span = await runGenerate(variant, [
      { type: 'text', text: 'Let me check.' },
      variant.toolCall,
    ]);

    expect(lastAssistantMessage(span).content).toBe('Let me check.');
  });

  it('records a non-streamed response with only a tool call as before', async () => {
    const span = await runGenerate(variant, [variant.toolCall]);

    expect(lastAssistantMessage(span).content).toBeNull();
  });
});

describe.each([
  { version: 'V2', Aggregator: TextAggregatorV2 },
  { version: 'V3', Aggregator: TextAggregatorV3 },
])('TextAggregator$version with several text blocks', ({ Aggregator }) => {
  it('joins text blocks in order', () => {
    const aggregator = new Aggregator();
    for (const chunk of [...textBlock('a', 'One. '), ...textBlock('b', 'Two.')]) {
      aggregator.feed(chunk as any);
    }
    expect(aggregator.text).toBe('One. Two.');
  });

  it('groups interleaved deltas of open text blocks by block id', () => {
    const aggregator = new Aggregator();
    const chunks = [
      { type: 'text-start', id: 'a' },
      { type: 'text-start', id: 'b' },
      { type: 'text-delta', id: 'a', delta: 'A1 ' },
      { type: 'text-delta', id: 'b', delta: 'B1 ' },
      { type: 'text-delta', id: 'a', delta: 'A2 ' },
      { type: 'text-delta', id: 'b', delta: 'B2' },
      { type: 'text-end', id: 'a' },
      { type: 'text-end', id: 'b' },
    ];
    for (const chunk of chunks) aggregator.feed(chunk as any);
    expect(aggregator.text).toBe('A1 A2 B1 B2');
  });
});
