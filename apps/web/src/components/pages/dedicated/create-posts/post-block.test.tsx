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
import type { ComposerMedia } from '@fbuploadpro/contracts';
import { PostBlock } from './post-block';
import type { ScheduleComposerBlock } from './create-posts-types';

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

function blockWith(overrides: Partial<ScheduleComposerBlock>): ScheduleComposerBlock {
  return { id: 'block-1', text: 'hello', mediaItems: [], ...overrides };
}

function renderBlock(props: Partial<React.ComponentProps<typeof PostBlock>> = {}) {
  const onAiGeneratedChange = vi.fn();
  const onAttachRequest = vi.fn();
  const onRemoveMediaItem = vi.fn();
  const onReorderMedia = vi.fn();
  const utils = render(
    <PostBlock
      block={blockWith({ mediaItems: [imageMedia] })}
      label="Post 1"
      isDraft={false}
      onTextChange={vi.fn()}
      onAttachRequest={onAttachRequest}
      onRemoveMedia={vi.fn()}
      onRemoveMediaItem={onRemoveMediaItem}
      onReorderMedia={onReorderMedia}
      onRemove={vi.fn()}
      firstComment=""
      onFirstCommentChange={vi.fn()}
      aiGenerated={false}
      onAiGeneratedChange={onAiGeneratedChange}
      {...props}
    />
  );
  return { ...utils, onAiGeneratedChange, onAttachRequest, onRemoveMediaItem, onReorderMedia };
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
    renderBlock({ block: blockWith({ mediaItems: [] }) });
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

describe('PostBlock carousel strip (spec 323)', () => {
  const photos: ComposerMedia[] = [1, 2, 3].map((n) => ({
    ...imageMedia,
    id: `22222222-2222-4222-a222-22222222222${n}`,
    name: `kitchen-${n}.jpg`,
    url: `https://media.test/kitchen-${n}.jpg`,
  }));

  it('shows the strip with order numbers, count, filenames and label', () => {
    renderBlock({ block: blockWith({ mediaItems: photos }) });
    expect(screen.getByTestId('create-posts-block-type').textContent).toBe(
      'Carousel post'
    );
    expect(
      screen.getByTestId('create-posts-block-photo-count').textContent
    ).toContain('3 / 10');
    expect(
      screen
        .getAllByTestId('create-posts-block-photo-order')
        .map((el) => el.textContent)
    ).toEqual(['1', '2', '3']);
    expect(screen.getByText('kitchen-2.jpg')).not.toBeNull();
    expect(
      screen.getByText(/Drag photos to change the order/)
    ).not.toBeNull();
    // AI label + first comment stay available on a carousel.
    expect(
      screen.getByTestId('create-posts-block-ai-label-switch')
    ).not.toBeNull();
  });

  it('removes one photo by index and reorders via the move buttons', () => {
    const { onRemoveMediaItem, onReorderMedia } = renderBlock({
      block: blockWith({ mediaItems: photos }),
    });
    fireEvent.click(screen.getByLabelText('Remove photo 2'));
    expect(onRemoveMediaItem).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByLabelText('Move photo 1 later'));
    expect(onReorderMedia).toHaveBeenCalledWith(0, 1);
    fireEvent.click(screen.getByLabelText('Move photo 3 earlier'));
    expect(onReorderMedia).toHaveBeenCalledWith(2, 1);
    // Ends cannot move further.
    expect(
      (screen.getByLabelText('Move photo 1 earlier') as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(
      (screen.getByLabelText('Move photo 3 later') as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });

  it('reorders by drag: dragging tile 1 over tile 3 moves it there', () => {
    const { onReorderMedia } = renderBlock({
      block: blockWith({ mediaItems: photos }),
    });
    const tiles = screen.getAllByTestId('create-posts-block-photo-tile');
    fireEvent.dragStart(tiles[0], {
      dataTransfer: { setData: vi.fn(), effectAllowed: '' },
    });
    fireEvent.dragOver(tiles[2]);
    expect(onReorderMedia).toHaveBeenCalledWith(0, 2);
  });

  it('hides every Add photos control at 10 photos', () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({
      ...imageMedia,
      id: `33333333-3333-4333-a333-3333333333${String(i).padStart(2, '0')}`,
      name: `photo-${i}.jpg`,
    }));
    renderBlock({ block: blockWith({ mediaItems: ten }) });
    expect(screen.queryByTestId('create-posts-block-add-photos-btn')).toBeNull();
    expect(screen.queryByTestId('create-posts-block-add-photos-tile')).toBeNull();
    expect(
      screen.queryByTestId('create-posts-block-upload-photos-btn')
    ).toBeNull();
  });

  it('opens the picker on the device tab from Upload from device', () => {
    const { onAttachRequest } = renderBlock({
      block: blockWith({ mediaItems: photos }),
    });
    fireEvent.click(screen.getByTestId('create-posts-block-upload-photos-btn'));
    expect(onAttachRequest).toHaveBeenCalledWith('device');
    fireEvent.click(screen.getByTestId('create-posts-block-add-photos-tile'));
    expect(onAttachRequest).toHaveBeenCalledWith('library');
  });

  it('single photo keeps single rendering plus Add photos; label flips', () => {
    const { rerender } = renderBlock({
      block: blockWith({ mediaItems: [photos[0]] }),
    });
    expect(screen.getByTestId('create-posts-block-type').textContent).toBe(
      'Image post with caption'
    );
    expect(screen.queryByTestId('create-posts-block-photo-strip')).toBeNull();
    expect(screen.getByTestId('create-posts-block-add-photos-btn')).not.toBeNull();
    expect(
      screen.getByTestId('create-posts-block-remove-media-btn')
    ).not.toBeNull();

    // Removing down to no media: text post, caption kept, no AI toggle.
    rerender(
      <PostBlock
        block={blockWith({ mediaItems: [] })}
        label="Post 1"
        isDraft={false}
        onTextChange={vi.fn()}
        onAttachRequest={vi.fn()}
        onRemoveMedia={vi.fn()}
        onRemoveMediaItem={vi.fn()}
        onReorderMedia={vi.fn()}
        onRemove={vi.fn()}
        firstComment=""
        onFirstCommentChange={vi.fn()}
        aiGenerated={false}
        onAiGeneratedChange={vi.fn()}
      />
    );
    expect(screen.getByTestId('create-posts-block-type').textContent).toBe(
      'Text post'
    );
    expect(
      (screen.getByTestId('create-posts-block-text') as HTMLTextAreaElement)
        .value
    ).toBe('hello');
    expect(
      screen.queryByTestId('create-posts-block-ai-label-switch')
    ).toBeNull();
  });
});
