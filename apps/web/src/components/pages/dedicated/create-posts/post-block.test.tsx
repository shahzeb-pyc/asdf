/**
 * PostBlock — AI content label toggle (spec 293).
 *
 * Behavioural tests for the per-post toggle: it appears only on a
 * block with media attached (never on a text-only block), starts
 * off, and reports the toggle through the callback the dialogue
 * owns. The queue-body side (toggle on → platformOptions sent,
 * media removed → flag cleared) is covered at the dialogue level
 * in tests/ui/create-posts-dialog.test.tsx.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ComposerDraftBlock, ComposerMedia } from '@fbuploadpro/contracts';
import { PostBlock } from './post-block';

vi.mock('next/image', () => ({
  default: () => null,
}));

const imageMedia: ComposerMedia = {
  id: '11111111-1111-4111-a111-111111111111',
  name: 'photo.jpg',
  mediaType: 'image',
  aspectRatio: 'unknown',
  thumbnailUrl: null,
  url: 'https://media.test/photo.jpg',
  width: null,
  height: null,
  captionText: null,
  durationSeconds: null,
};

function blockWith(overrides: Partial<ComposerDraftBlock>): ComposerDraftBlock {
  return { id: 'block-1', text: 'hello', media: null, ...overrides };
}

function renderBlock(props: Partial<React.ComponentProps<typeof PostBlock>> = {}) {
  const onAiGeneratedChange = vi.fn();
  const utils = render(
    <PostBlock
      block={blockWith({ media: imageMedia })}
      label="Post 1"
      isDraft={false}
      onTextChange={vi.fn()}
      onAttachRequest={vi.fn()}
      onRemoveMedia={vi.fn()}
      onRemove={vi.fn()}
      firstComment=""
      onFirstCommentChange={vi.fn()}
      aiGenerated={false}
      onAiGeneratedChange={onAiGeneratedChange}
      {...props}
    />
  );
  return { ...utils, onAiGeneratedChange };
}

describe('PostBlock AI content label (spec 293)', () => {
  it('shows the toggle, off, below the attached media', () => {
    renderBlock();
    const toggle = screen.getByTestId(
      'create-posts-block-ai-label-switch'
    ) as HTMLButtonElement;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(
      screen.getByText('Label as AI-generated content')
    ).not.toBeNull();
    expect(
      screen.getByText(/Facebook shows an AI content label on this post/)
    ).not.toBeNull();
  });

  it('reports on when the toggle is switched on', () => {
    const { onAiGeneratedChange } = renderBlock();
    fireEvent.click(
      screen.getByTestId('create-posts-block-ai-label-switch')
    );
    expect(onAiGeneratedChange).toHaveBeenCalledWith(true);
  });

  it('renders checked when the dialogue says the flag is on', () => {
    renderBlock({ aiGenerated: true });
    const toggle = screen.getByTestId(
      'create-posts-block-ai-label-switch'
    ) as HTMLButtonElement;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('shows no toggle at all on a text-only block', () => {
    renderBlock({ block: blockWith({ media: null }) });
    expect(
      screen.queryByTestId('create-posts-block-ai-label-switch')
    ).toBeNull();
    expect(screen.queryByText('Label as AI-generated content')).toBeNull();
  });

  it('disables the toggle when the dialogue is queueing', () => {
    renderBlock({ disabled: true });
    const toggle = screen.getByTestId(
      'create-posts-block-ai-label-switch'
    ) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
  });
});
