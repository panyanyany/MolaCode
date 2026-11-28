import test from 'node:test';
import assert from 'node:assert/strict';
import { buildImageGenerationRequest, generateOpenAICompatibleImage } from '../mcp-image/provider';

function response(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

test('生图请求使用默认模型和尺寸', () => {
  assert.deepEqual(buildImageGenerationRequest({ prompt: '一只猫' }, 'image-model'), {
    model: 'image-model',
    prompt: '一只猫',
    size: '1024x1024',
  });
});

test('生图适配器保存 base64 响应', async () => {
  const outputDirectory = `/tmp/codex-image-test-${Date.now()}`;
  const result = await generateOpenAICompatibleImage(
    { prompt: '一只猫' },
    {
      apiBaseUrl: 'https://provider.example/v1/',
      apiKey: 'secret',
      defaultModel: 'image-model',
      outputDirectory,
      fetchImpl: async (input, init) => {
        assert.equal(input, 'https://provider.example/v1/images/generations');
        assert.equal(init?.headers && new Headers(init.headers).get('authorization'), 'Bearer secret');
        return response({ data: [{ b64_json: Buffer.from('image').toString('base64') }] });
      },
    },
  );

  assert.match(result.filePath, /codex-image-\d+\.png$/);
});

test('生图适配器在接口失败时抛出错误', async () => {
  await assert.rejects(
    generateOpenAICompatibleImage(
      { prompt: '一只猫' },
      {
        apiBaseUrl: 'https://provider.example/v1',
        apiKey: 'secret',
        defaultModel: 'image-model',
        outputDirectory: '/tmp/codex-image-test-error',
        fetchImpl: async () => response({ error: 'bad request' }, { status: 400 }),
      },
    ),
    /Image API failed: 400/,
  );
});
