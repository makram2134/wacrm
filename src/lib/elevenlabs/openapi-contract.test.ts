import { describe, it, expect } from 'vitest';
import openapi from './__fixtures__/openapi.json';

/**
 * Contract test: every upstream path/method this integration uses
 * must exist in the PINNED OpenAPI fixture (copied from
 * `workspace/goals/elevenlabs-tts-integration-for-voice-replies/
 * hidden_files/elevenlabs-openapi.json`, fetched 2026-12-09).
 * No network in CI — if ElevenLabs removes or renames a path, this
 * test fails first, before any client code ships against it.
 */
const USED: { method: string; path: string }[] = [
  { method: 'get', path: '/v1/me' },
  { method: 'post', path: '/v1/tts' },
  { method: 'get', path: '/v1/tts/result/{task_id}' },
  { method: 'get', path: '/v1/library' },
  { method: 'get', path: '/v1/voices' },
];

describe('elevenlabs openapi contract (pinned fixture)', () => {
  it('pins the ElevenLabsOfficial server', () => {
    const doc = openapi as unknown as {
      servers: { url: string }[];
      openapi: string;
    };
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.servers[0].url).toBe('https://elevenlabsofficial.com');
  });

  it.each(USED)('has $method $path', ({ method, path }) => {
    const doc = openapi as unknown as {
      paths: Record<string, Record<string, unknown>>;
    };
    const entry = doc.paths[path];
    expect(entry).toBeDefined();
    expect(entry?.[method]).toBeDefined();
  });

  it('documents the TTS request/response fields the client relies on', () => {
    const doc = openapi as unknown as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    const ttsPost = doc.paths['/v1/tts'].post as unknown as {
      requestBody: {
        content: {
          'application/json': {
            schema: {
              properties: Record<string, unknown>;
              required: string[];
            };
          };
        };
      };
      responses: Record<
        string,
        {
          content: {
            'application/json': {
              schema: {
                properties: Record<string, unknown>;
              };
            };
          };
        }
      >;
    };
    const props =
      ttsPost.requestBody.content['application/json'].schema.properties;
    for (const field of ['input', 'voice_id', 'engine', 'speed', 'async']) {
      expect(props[field]).toBeDefined();
    }
    expect(
      ttsPost.requestBody.content['application/json'].schema.required
    ).toContain('voice_id');
    const okProps =
      ttsPost.responses['200'].content['application/json'].schema.properties;
    for (const field of ['task_id', 'direct_url', 'queued']) {
      expect(okProps[field]).toBeDefined();
    }
    const resultGet = doc.paths['/v1/tts/result/{task_id}'].get as unknown as {
      responses: Record<
        string,
        {
          content: {
            'application/json': {
              schema: {
                properties: Record<string, unknown>;
              };
            };
          };
        }
      >;
    };
    const resultProps =
      resultGet.responses['200'].content['application/json'].schema.properties;
    for (const field of ['status', 'audio_url', 'error']) {
      expect(resultProps[field]).toBeDefined();
    }
  });
});
