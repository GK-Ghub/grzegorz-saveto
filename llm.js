'use strict';

async function chatComplete(settings, messages, maxTokens = 10) {
  const base = (settings.llmBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('LLM base URL is not configured');
  if (!settings.llmApiKey) throw new Error('LLM API key is not configured');

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.llmApiKey}`,
    },
    body: JSON.stringify({
      model: settings.llmModel || 'deepseek-chat',
      messages,
      max_tokens: maxTokens,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function testConnection(settings) {
  const data = await chatComplete(
    settings,
    [{ role: 'user', content: 'Reply with exactly one word: OK' }],
    5
  );
  const text = (data.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Empty response from LLM');
  return text;
}

async function listModels(settings) {
  const base = (settings.llmBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('LLM base URL is not configured');
  if (!settings.llmApiKey) throw new Error('LLM API key is not configured');

  const res = await fetch(`${base}/models`, {
    headers: { Authorization: `Bearer ${settings.llmApiKey}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  const ids = (data.data || []).map((m) => m.id).filter(Boolean).sort();
  if (!ids.length) throw new Error('No models returned');
  return ids;
}

async function classifyMedia(settings, title) {
  const data = await chatComplete(
    settings,
    [
      {
        role: 'system',
        content:
          'You classify media titles. Reply with exactly one word: "movie", "kids", or "series". ' +
          '"kids" means clearly aimed at young children (cartoons, family/children movies). ' +
          '"series" means an episodic TV show (has season/episode). Otherwise "movie".',
      },
      { role: 'user', content: `Title: "${title}"` },
    ],
    10
  );

  const answer = (data.choices?.[0]?.message?.content || '').toLowerCase();
  if (/\bkid/.test(answer)) return 'kids';
  if (/\bseries\b|\bshow\b|\btv\b/.test(answer)) return 'shows';
  return 'movies';
}

module.exports = { chatComplete, testConnection, classifyMedia, listModels };
