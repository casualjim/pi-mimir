import { describe, expect, it, vi } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import headroomOmpExtension from '../extensions/headroom-omp.js';

describe('headroom omp entry', () => {
  it('renders the compression card as padded, wrapped rows', () => {
    const registerMessageRenderer = vi.fn();
    const pi = {
      on: vi.fn(),
      zod: {},
      registerMessageRenderer,
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
    } as unknown as ExtensionAPI;
    headroomOmpExtension(pi);

    const [type, renderer] = registerMessageRenderer.mock.calls[0] as [string, (...args: unknown[]) => { render(width: number): string[] }];
    expect(type).toBe('noheadroom.compression');
    const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
    const card = renderer(
      {
        content: 'card',
        details: {
          summary: 'compressed 2 tool results; estimated ~9,000 tokens saved (-50%)',
          tokensBefore: 18000,
          tokensAfter: 9000,
          tokensSaved: 9000,
          compressionRatio: 0.5,
          appliedMessages: 2,
          transformsApplied: ['dedupe'],
          timestamp: 0,
        },
      },
      { expanded: true },
      theme,
    );
    const rows = card.render(46);

    expect(rows[0]).toBe(" ".repeat(46));
    expect(rows[1]).toMatch(/^ 🗜 headroom compressed 2 tool results;\s+$/);
    expect(rows.slice(1, -1).map((row) => row.trim()).join(" ")).toContain(
      'headroom compressed 2 tool results; estimated ~9,000 tokens saved (-50%)',
    );
    expect(rows.at(-1)).toBe(" ".repeat(46));
    expect(rows.every((row) => row.length === 46)).toBe(true);
  });
});
