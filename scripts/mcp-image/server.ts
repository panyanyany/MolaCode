import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { generateOpenAICompatibleImage } from './provider';

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const apiBaseUrl = requiredEnvironment('IMAGE_API_BASE_URL');
const apiKey = requiredEnvironment('IMAGE_API_KEY');
const defaultModel = process.env.IMAGE_MODEL || 'your-image-model';
const outputDirectory = process.env.IMAGE_OUTPUT_DIR || '/tmp/codex-generated-images';

const server = new McpServer({
  name: 'unofficial-image-generator',
  version: '1.0.0',
});

server.registerTool(
  'generate_image',
  {
    title: 'Generate Image',
    description: '使用已配置的第三方生图接口生成图片并保存到本地。',
    inputSchema: {
      prompt: z.string().min(1).describe('图片描述词'),
      model: z.string().optional().describe('图片模型名称'),
      size: z.string().optional().describe('图片尺寸，例如 1024x1024'),
    },
  },
  async ({ prompt, model, size }) => {
    const result = await generateOpenAICompatibleImage(
      { prompt, model, size },
      { apiBaseUrl, apiKey, defaultModel, outputDirectory },
    );

    return {
      content: [{
        type: 'text',
        text: [
          '图片生成成功。',
          `本地文件：${result.filePath}`,
          result.imageUrl ? `远程地址：${result.imageUrl}` : '',
        ].filter(Boolean).join('\n'),
      }],
    };
  },
);

async function main(): Promise<void> {
  await server.connect(new StdioServerTransport());
  console.error('Unofficial image MCP server started');
}

void main();
