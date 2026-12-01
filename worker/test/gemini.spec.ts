import { describe, it, expect, vi, afterEach } from 'vitest';
import { callGeminiVisionAI, extractJson, extractResponseText, MODELS } from '../src/gemini';

// Regression coverage for the 2026-09-02 Covington "Got Talent" production
// failure: `gemini-2.5-flash` returned HTTP 200 with malformed JSON (an
// unescaped quote in a verbatim-copy field on a quote-dense newsletter) and
// BOTH former fallback models had been retired by Google (404). The model loop
// exhausted and returned `{ events: [], summary: 'I hit a snag.' }`, which the
// caller then surfaced to the user as a contentless "Couldn't process".
// See research/2026-09-02-covington-got-talent-processing-failure.md.

describe('extractJson', () => {
	it('parses already-clean JSON', () => {
		expect(extractJson('{"events":[],"summary":"s"}')).toEqual({ events: [], summary: 's' });
	});

	it('strips a ```json fence', () => {
		expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
	});

	it('recovers an object wrapped in stray prose', () => {
		expect(extractJson('Sure! Here is the JSON:\n{"a":1}\nHope that helps.')).toEqual({ a: 1 });
	});

	it('removes a trailing comma before a closing brace / bracket', () => {
		expect(extractJson('{"events":[1,2,],"summary":"s",}')).toEqual({ events: [1, 2], summary: 's' });
	});

	it('throws when there is no JSON object at all', () => {
		expect(() => extractJson('the model refused to answer')).toThrow();
	});
});

describe('callGeminiVisionAI — resilience', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const okResponse = (obj: unknown): Response =>
		new Response(
			JSON.stringify({
				candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }],
				usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
			}),
			{ status: 200 }
		);
	const httpError = (status: number, body = 'err'): Response => new Response(body, { status });
	const modelFromUrl = (url: unknown): string => String(url).match(/models\/([^:]+):/)?.[1] ?? '';
	const goodResult = { is_relevant: true, events: [{ Title: 'Talent Show', Date: 'Sep 24, 2026' }], summary: 'ok' };

	it('drops the deprecated gemini-2.0-flash-* model names', () => {
		expect(MODELS).not.toContain('gemini-2.0-flash-001');
		expect(MODELS).not.toContain('gemini-2.0-flash-lite');
		expect(MODELS[0]).toBe('gemini-3.6-flash');
	});

	it('drops the gemini-2.5-* models (2.5-flash-lite 404s for this key; 2.5-flash is deprecated, see 2026-11-30)', () => {
		expect(MODELS).not.toContain('gemini-2.5-flash');
		expect(MODELS).not.toContain('gemini-2.5-flash-lite');
		expect(MODELS).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
	});

	it('asks Gemini for strictly valid JSON (generationConfig.responseMimeType)', async () => {
		let sentBody: any;
		global.fetch = vi.fn(async (_url: any, init: any) => {
			sentBody = JSON.parse(init.body);
			return okResponse(goodResult);
		}) as any;

		await callGeminiVisionAI('key', 'some text', [], 'Sep 1, 2026', { source: 'test' });

		expect(sentBody.generationConfig.responseMimeType).toBe('application/json');
	});

	it('retries the SAME model once when a 200 response body is not valid JSON, then succeeds', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			calls.push(modelFromUrl(url));
			return calls.length === 1 ? okResponse('{ "events": [ { "Title": "Talent Show" ') : okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Sep 1, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls).toEqual([MODELS[0], MODELS[0]]); // same model, retried once
	});

	it('falls through to the next model when the first model keeps returning bad JSON', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			const model = modelFromUrl(url);
			calls.push(model);
			return model === MODELS[0] ? okResponse('not json at all') : okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Sep 1, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls.filter((m) => m === MODELS[0])).toHaveLength(2); // tried twice
		expect(calls).toContain(MODELS[1]);
	});

	it('does NOT retry a non-200 (a deprecated-model 404) — moves straight to the next model', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			const model = modelFromUrl(url);
			calls.push(model);
			return model === MODELS[0]
				? httpError(404, '{"error":{"message":"This model is no longer available."}}')
				: okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Sep 1, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls.filter((m) => m === MODELS[0])).toHaveLength(1); // 404 not retried
	});

	it('returns an explicit error — not a silent empty result — when every model fails (the Covington failure mode)', async () => {
		global.fetch = vi.fn(async () => httpError(404, '{"error":{"code":404,"message":"no longer available"}}')) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Sep 1, 2026', { source: 'test' });

		expect(res.events).toEqual([]);
		expect(res.error).toMatch(/all Gemini models failed/i);
		expect(res.summary).not.toBe('I hit a snag.');
		expect(res.summary.toLowerCase()).toContain("couldn't read");
	});

	it('still succeeds when Gemini wraps valid JSON in a ```json fence', async () => {
		global.fetch = vi.fn(async () => okResponse('```json\n' + JSON.stringify(goodResult) + '\n```')) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Sep 1, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
	});

	// --- 2026-11-30 "all Gemini models failed: gemini-2.5-flash-lite: no usable
	// response" alert (research/2026-11-30-gemini-all-models-failed-investigation.md).
	// The old loop overwrote its failure note on every attempt, so the alert only
	// named the LAST model, with no status code, finishReason or timing.

	const emptyAnswer = (finishReason: string, extra: Record<string, unknown> = {}): Response =>
		new Response(
			JSON.stringify({
				candidates: [{ content: { role: 'model', parts: [] }, finishReason }],
				usageMetadata: { promptTokenCount: 4000, candidatesTokenCount: 0, thoughtsTokenCount: 8000, totalTokenCount: 12000 },
				...extra,
			}),
			{ status: 200 }
		);

	it('reports EVERY model\'s real failure reason in the error, not just the last model', async () => {
		global.fetch = vi.fn(async (url: any) =>
			modelFromUrl(url) === MODELS[0]
				? emptyAnswer('MAX_TOKENS')
				: httpError(404, '{"error":{"code":404,"status":"NOT_FOUND","message":"model is no longer available"}}')
		) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toEqual([]);
		expect(res.error).toMatch(/^all Gemini models failed: /);
		expect(res.error).toContain(`${MODELS[0]}#1: 200 but no answer text (finishReason=MAX_TOKENS)`);
		expect(res.error).toContain(`${MODELS[0]}#2: 200 but no answer text (finishReason=MAX_TOKENS)`);
		expect(res.error).toContain(`${MODELS[1]}#1: HTTP 404 NOT_FOUND: model is no longer available`);
		expect(res.failures).toHaveLength(3);
	});

	it('treats a 200 with no answer text (e.g. thinking used the whole MAX_TOKENS budget) as retryable, then falls back', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			calls.push(modelFromUrl(url));
			return modelFromUrl(url) === MODELS[0] ? emptyAnswer('MAX_TOKENS') : okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(res.model).toBe(MODELS[1]);
		expect(calls).toEqual([MODELS[0], MODELS[0], MODELS[1]]);
		expect(res.failures?.[0]).toContain('finishReason=MAX_TOKENS');
	});

	it('names a safety block (promptFeedback.blockReason) when there are no candidates', async () => {
		global.fetch = vi.fn(async () =>
			new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), { status: 200 })
		) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.error).toContain('blockReason=SAFETY');
		expect(res.error).toContain('no candidates');
	});

	it('retries a transient 503 once on the same model before moving on', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			calls.push(modelFromUrl(url));
			return calls.length === 1
				? httpError(503, '{"error":{"code":503,"status":"UNAVAILABLE","message":"The model is overloaded."}}')
				: okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls).toEqual([MODELS[0], MODELS[0]]);
		expect(res.failures?.[0]).toContain('HTTP 503 UNAVAILABLE: The model is overloaded.');
	});

	it('retries a dropped connection (fetch throws) once on the same model', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			calls.push(modelFromUrl(url));
			if (calls.length === 1) throw new Error('Network connection lost.');
			return okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls).toEqual([MODELS[0], MODELS[0]]);
		expect(res.failures?.[0]).toContain('request failed: Error: Network connection lost.');
	});

	it('treats a 200 whose body is cut off as retryable (previously reported as a dead model)', async () => {
		const calls: string[] = [];
		global.fetch = vi.fn(async (url: any) => {
			calls.push(modelFromUrl(url));
			return calls.length === 1 ? new Response('{"candidates":[{"content":', { status: 200 }) : okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(calls).toEqual([MODELS[0], MODELS[0]]);
		expect(res.failures?.[0]).toContain('200 but body unreadable');
	});

	it('reads the answer even when a thought part comes first (Gemini 3.x response shape)', async () => {
		global.fetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					modelVersion: 'gemini-3.5-flash-lite',
					candidates: [
						{
							content: {
								parts: [
									{ text: 'Looking for dates...', thought: true },
									{ text: JSON.stringify(goodResult).slice(0, 20), thoughtSignature: 'abc' },
									{ text: JSON.stringify(goodResult).slice(20) },
								],
							},
							finishReason: 'STOP',
						},
					],
				}),
				{ status: 200 }
			)
		) as any;

		const res = await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(res.events).toHaveLength(1);
		expect(res.error).toBeUndefined();
		expect(res.model).toBe(MODELS[0]);
		expect(res.modelVersion).toBe('gemini-3.5-flash-lite');
		expect(res.failures).toEqual([]);
	});

	it('extractResponseText skips thought parts and joins the rest', () => {
		expect(
			extractResponseText({ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: '{"a"' }, { text: ':1}' }] } }] })
		).toBe('{"a":1}');
		expect(extractResponseText({ candidates: [{ content: { parts: [] } }] })).toBe('');
		expect(extractResponseText({})).toBe('');
	});

	it('passes an abort signal so a hung request cannot stall an email forever', async () => {
		let sawSignal = false;
		global.fetch = vi.fn(async (_url: any, init: any) => {
			sawSignal = init?.signal instanceof AbortSignal;
			return okResponse(goodResult);
		}) as any;

		await callGeminiVisionAI('key', 't', [], 'Nov 30, 2026', { source: 'test' });

		expect(sawSignal).toBe(true);
	});

	it('handles a long newsletter-sized input without changing the request shape', async () => {
		// Synthetic stand-in for the real 2026-11-30 PTA newsletter (~5k chars of
		// plain text, bullet list of dated items plus links and a donation blurb).
		// The real text is never committed.
		const lines: string[] = [];
		for (let i = 1; i <= 40; i++) {
			lines.push(`* Dec ${(i % 28) + 1} - ${i % 2 ? '8:30AM' : '5:30 - 7:30 PM'} Sample School Event ${i} ( https://example.org/form/${i} )`);
		}
		const longText = 'Mark your calendars!\n\n' + lines.join('\n') + '\n\n' + 'Donate to the PTA. '.repeat(80);
		let sentBody: any;
		global.fetch = vi.fn(async (_url: any, init: any) => {
			sentBody = JSON.parse(init.body);
			return okResponse(goodResult);
		}) as any;

		const res = await callGeminiVisionAI('key', longText, [], 'Nov 30, 2026', { source: 'test' });

		expect(longText.length).toBeGreaterThan(4000);
		expect(res.events).toHaveLength(1);
		expect(sentBody.generationConfig).toEqual({ responseMimeType: 'application/json' });
		expect(sentBody.contents[0].parts[0].text).toContain('Sample School Event 40');
	});
});
