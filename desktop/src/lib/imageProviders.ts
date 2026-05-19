import type { ImageApiProvider } from '../types/models';

export const IMAGE_PROVIDER_PRESETS: Record<ImageApiProvider, { label: string; baseUrl: string; model: string }> = {
  nanobanana: {
    label: 'NanoBanana / Gemini',
    baseUrl: 'https://api.keepgo.icu',
    model: 'gemini-2.0-flash-exp-image-generation',
  },
  openai: {
    label: 'OpenAI Images',
    baseUrl: 'https://api.openai.com',
    model: 'gpt-image-1',
  },
};
