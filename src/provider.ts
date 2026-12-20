// Optional rewrite of a fixed prompt. The deterministic booking state stays authoritative.
export async function rewrite(prompt: string, signal: AbortSignal): Promise<string> {
  const provider = process.env.LLM_PROVIDER;
  if (!provider || process.env.LLM_ENABLED !== 'true') return prompt;
  const key = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL;
  if (!key || !model) return prompt;
  const instruction = 'Rephrase this question briefly in the same language. Preserve all options. Return only the question: ' + prompt;
  const options = { method: 'POST', signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) };
  try {
    let response: Response;
    if (provider === 'openai') {
      response = await fetch('https://api.openai.com/v1/chat/completions', { ...options, headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: instruction }] }) });
    } else if (provider === 'anthropic') {
      response = await fetch('https://api.anthropic.com/v1/messages', { ...options, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 100, messages: [{ role: 'user', content: instruction }] }) });
    } else if (provider === 'gemini') {
      response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', { ...options, headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: instruction }] }] }) });
    } else return prompt;
    if (!response.ok) return prompt;
    const data = await response.json();
    const result = data.choices?.[0]?.message?.content ?? data.content?.[0]?.text ?? data.candidates?.[0]?.content?.parts?.[0]?.text;
    return typeof result === 'string' && result.length < 500 && result.trim() ? result : prompt;
  } catch { return prompt; }
}
