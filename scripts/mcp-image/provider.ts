import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type ImageGenerationInput = {
  prompt: string;
  model?: string;
  size?: string;
};

export type ImageGenerationResult = {
  filePath: string;
  imageUrl?: string;
};

type OpenAICompatibleImageResponse = {
  data?: Array<{
    url?: string;
    b64_json?: string;
  }>;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function buildImageGenerationRequest(
  input: ImageGenerationInput,
  defaultModel: string,
): Record<string, string> {
  return {
    model: input.model || defaultModel,
    prompt: input.prompt,
    size: input.size || '1024x1024',
  };
}

export async function generateOpenAICompatibleImage(
  input: ImageGenerationInput,
  options: {
    apiBaseUrl: string;
    apiKey: string;
    defaultModel: string;
    outputDirectory: string;
    fetchImpl?: FetchLike;
  },
): Promise<ImageGenerationResult> {
  const fetchImpl = options.fetchImpl || fetch;
  const endpoint = `${options.apiBaseUrl.replace(/\/$/, '')}/images/generations`;
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildImageGenerationRequest(input, options.defaultModel)),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Image API failed: ${response.status} ${errorText}`);
  }

  const result = await response.json() as OpenAICompatibleImageResponse;
  const firstImage = result.data?.[0];
  if (!firstImage) throw new Error('Image API returned no image');

  await mkdir(options.outputDirectory, { recursive: true });
  const filePath = path.join(options.outputDirectory, `codex-image-${Date.now()}.png`);

  if (firstImage.b64_json) {
    await writeFile(filePath, Buffer.from(firstImage.b64_json, 'base64'));
    return { filePath };
  }

  if (firstImage.url) {
    const imageResponse = await fetchImpl(firstImage.url);
    if (!imageResponse.ok) {
      throw new Error(`Failed to download generated image: ${imageResponse.status}`);
    }
    await writeFile(filePath, Buffer.from(await imageResponse.arrayBuffer()));
    return { filePath, imageUrl: firstImage.url };
  }

  throw new Error('Image API returned neither url nor b64_json');
}
