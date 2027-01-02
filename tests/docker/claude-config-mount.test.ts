import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

type Volume = string | { type: string; source: string; target: string };

// The pipeline scores web content with a model. Mounting the host's own
// ~/.claude would hand it that user's session, transcripts and settings.json
// hooks, which run on the host: it gets a Claude config directory of its own.
const compose = Bun.YAML.parse(readFileSync('docker-compose.yml', 'utf8')) as {
  services: { pipeline: { environment: Record<string, string>; volumes: Volume[] } };
};
const pipeline = compose.services.pipeline;

test('the pipeline mounts no part of the host’s ~/.claude', () => {
  for (const volume of pipeline.volumes) {
    const source = typeof volume === 'string' ? volume.split(':')[0]! : volume.source;
    expect(source).not.toMatch(/(\$\{HOME\}|~)\/\.claude(\.json)?\/?\}?$/);
  }
});

test('its Claude config is one configurable directory holding .claude.json too', () => {
  const mount = pipeline.volumes.find(
    (v): v is Exclude<Volume, string> => typeof v !== 'string' && v.target === '/home/bun/.claude'
  );
  expect(mount?.type).toBe('bind');
  expect(mount?.source).toStartWith('${SKYNET_CLAUDE_DIR:-');
  expect(pipeline.environment.CLAUDE_CONFIG_DIR).toBe('/home/bun/.claude');
});
