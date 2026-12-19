/**
 * MediaLibraryPicker carousel modes (spec 323): the opt-in
 * block-attach mode and the bulk carousel choice. Selection order
 * is publish order in both; videos and photos never mix; the
 * 10-photo cap and every refusal are visible messages, never
 * silent drops. Plain single/multi behaviour is covered by
 * media-library-picker.test.tsx and must stay unchanged.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { MediaLibraryPicker } from '@/components/pages/dedicated/create-posts/media-library-picker';
import type { ComposerMedia } from '@fbuploadpro/contracts';

const apiGet = vi.fn();
const onOpenChange = vi.fn();
const onSingleAttach = vi.fn();
const onMultiAttach = vi.fn();
const onAttach = vi.fn();
const onCarouselAttach = vi.fn();
const toastError = vi.fn();

vi.mock('@/components/shared/ui/toast', () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: vi.fn(),
  },
  buildTenantApiPath: (subdomain: string, path: string) =>
    `/api/tenant/${encodeURIComponent(subdomain)}${path.startsWith('/') ? path : `/${path}`}`,
  isApiError: (err: unknown) =>
    Boolean(err && typeof err === 'object' && 'code' in (err as Record<string, unknown>)),
}));

function stagedMedia(
  id: string,
  name: string,
  mediaType: 'image' | 'video'
): ComposerMedia {
  return {
    id,
    name,
    mediaType,
    aspectRatio: '1:1',
    thumbnailUrl: null,
    url: `https://example.test/${name}`,
    captionText: null,
    source: 'staged',
    storageKey: `post-staging/test/${name}`,
  };
}

const STAGED_PHOTO = stagedMedia(
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'uploaded-photo.jpg',
  'image'
);
const STAGED_VIDEO = stagedMedia(
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'uploaded-video.mp4',
  'video'
);

vi.mock('@/components/pages/dedicated/create-posts/composer-staged-upload', () => ({
  ComposerStagedUpload: ({
    onSuccess,
  }: {
    onSuccess: (media: ComposerMedia) => void;
  }) => (
    <div>
      <button
        type="button"
        data-testid="stub-staged-photo"
        onClick={() => onSuccess(STAGED_PHOTO)}
      >
        succeed photo
      </button>
      <button
        type="button"
        data-testid="stub-staged-video"
        onClick={() => onSuccess(STAGED_VIDEO)}
      >
        succeed video
      </button>
    </div>
  ),
}));

function libraryItem(n: number, mediaType: 'image' | 'video' = 'image') {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    id,
    userId: '99999999-9999-4999-8999-999999999999',
    folderId: null,
    name: mediaType === 'video' ? `clip-${n}.mp4` : `photo-${n}.jpg`,
    fileSize: 1000,
    mimeType: mediaType === 'video' ? 'video/mp4' : 'image/jpeg',
    mediaType,
    storageKey: `media/photo-${n}.jpg`,
    url: `https://example.test/photo-${n}.jpg`,
    thumbnailKey: null,
    thumbnailUrl: `https://example.test/photo-${n}.jpg`,
    durationSeconds: mediaType === 'video' ? 30 : null,
    aspectRatio: '1:1',
    captionText: null,
    width: 1080,
    height: 1080,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

let libraryItems: ReturnType<typeof libraryItem>[] = [];

function renderPicker(props: {
  mode: 'single' | 'multi';
  existingPhotoCount?: number;
  withAttach?: boolean;
  withBulkCarousel?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <MediaLibraryPicker
        open
        onOpenChange={onOpenChange}
        subdomain="testws"
        pageName="Test"
        mode={props.mode}
        deviceUploads="staged"
        confirmSingleStagedUpload
        onSingleAttach={onSingleAttach}
        onMultiAttach={onMultiAttach}
        carouselAttach={
          props.withAttach
            ? {
                targetId: 'block-1',
                existingPhotoCount: props.existingPhotoCount ?? 0,
                onAttach,
              }
            : undefined
        }
        bulkCarousel={
          props.withBulkCarousel ? { onCarouselAttach } : undefined
        }
      />
    </QueryClientProvider>
  );
}

async function tickTile(name: string) {
  const tile = await screen.findByRole('button', { name: `Preview ${name}` });
  fireEvent.click(tile);
}

/** Open the preview overlay for the tile at `index` (library order)
 *  and return its "Attach this file" action. */
async function openPreviewAttach(index: number) {
  const previewButtons = await screen.findAllByRole('button', {
    name: 'Preview asset',
  });
  fireEvent.click(previewButtons[index]);
  return screen.findByRole(
    'button',
    { name: 'Attach this file' },
    { timeout: 5_000 }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  libraryItems = [
    libraryItem(1),
    libraryItem(2),
    libraryItem(3),
    libraryItem(4, 'video'),
  ];
  apiGet.mockImplementation(async (path: string) => {
    if (path.includes('/media/folders'))
      return { folders: [], parentId: null, unorganizedCount: 0 };
    if (path.includes('/media')) {
      return { items: libraryItems, total: libraryItems.length };
    }
    return {};
  });
});

describe('block-attach mode', () => {
  it('attaches ticked photos in click order, with order badges', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('photo-3.jpg');
    await tickTile('photo-1.jpg');

    expect(
      screen.getAllByTestId('media-picker-order-badge').map((el) => el.textContent)
    ).toEqual(['2', '1']);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '2 photos selected'
    );

    fireEvent.click(screen.getByTestId('media-library-picker-attach-btn'));
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(
      (onAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-3.jpg', 'photo-1.jpg']);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('refuses a video once photos are ticked, with a visible message', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('photo-1.jpg');
    await tickTile('clip-4.mp4');

    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/only contain photos/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '1 photo selected'
    );
  });

  it('refuses photos once a video is ticked; the video attaches alone', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('clip-4.mp4');
    await tickTile('photo-1.jpg');

    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/can't also contain photos/);
    expect(screen.getByTestId('media-library-picker-attach-btn')).toHaveTextContent(
      'Attach video'
    );

    fireEvent.click(screen.getByTestId('media-library-picker-attach-btn'));
    expect(
      (onAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['clip-4.mp4']);
  });

  it('appending to a photo block counts existing photos in badges and cap', async () => {
    libraryItems = Array.from({ length: 4 }, (_, i) => libraryItem(i + 1));
    renderPicker({ mode: 'single', withAttach: true, existingPhotoCount: 8 });
    await tickTile('photo-1.jpg');
    await tickTile('photo-2.jpg');
    // Badges are publish positions: existing 8, then 9 and 10.
    expect(
      screen.getAllByTestId('media-picker-order-badge').map((el) => el.textContent)
    ).toEqual(['9', '10']);

    await tickTile('photo-3.jpg');
    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/up to 10 photos in total/);
  });

  it('preview "Attach this file" attaches a single photo and closes', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    fireEvent.click(await openPreviewAttach(0));

    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(
      (onAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-1.jpg']);
    expect(onSingleAttach).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('preview attach appends after the ticked selection, in order', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('photo-2.jpg');
    fireEvent.click(await openPreviewAttach(0));

    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(
      (onAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-2.jpg', 'photo-1.jpg']);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('preview attach refuses a video after ticked photos, loudly', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('photo-1.jpg');
    // Library order: photo-1, photo-2, photo-3, clip-4 (video).
    fireEvent.click(await openPreviewAttach(3));

    expect(onAttach).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(
      expect.stringMatching(/only contain photos/)
    );
    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/only contain photos/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '1 photo selected'
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('device uploads join the ordered selection; a refused upload says why', async () => {
    renderPicker({ mode: 'single', withAttach: true });
    await tickTile('photo-1.jpg');
    fireEvent.click(await screen.findByText('Upload from device'));
    fireEvent.click(await screen.findByTestId('stub-staged-photo'));
    fireEvent.click(screen.getByTestId('stub-staged-video'));

    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/uploaded but not selected/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '2 photos selected'
    );

    fireEvent.click(screen.getByTestId('media-library-picker-attach-btn'));
    expect(
      (onAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-1.jpg', 'uploaded-photo.jpg']);
  });
});

describe('bulk carousel choice', () => {
  it('defaults to each-file mode; carousel mode needs 2+ photos', async () => {
    renderPicker({ mode: 'multi', withBulkCarousel: true });
    const each = await screen.findByLabelText(/Each file becomes its own post/);
    expect((each as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('media-library-picker-add-btn')).not.toBeNull();

    fireEvent.click(
      screen.getByLabelText(/Selected photos become one carousel post/)
    );
    const addCarousel = screen.getByTestId(
      'media-library-picker-add-carousel-btn'
    ) as HTMLButtonElement;
    expect(addCarousel.disabled).toBe(true);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '0 photos selected for one carousel'
    );

    await tickTile('photo-2.jpg');
    expect(addCarousel.disabled).toBe(true);
    await tickTile('photo-1.jpg');
    await waitFor(() => expect(addCarousel.disabled).toBe(false));
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '2 photos selected for one carousel'
    );

    fireEvent.click(addCarousel);
    expect(onCarouselAttach).toHaveBeenCalledTimes(1);
    expect(
      (onCarouselAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-2.jpg', 'photo-1.jpg']);
    expect(onMultiAttach).not.toHaveBeenCalled();
  });

  it('videos are unselectable in carousel mode, with a message', async () => {
    renderPicker({ mode: 'multi', withBulkCarousel: true });
    fireEvent.click(
      await screen.findByLabelText(/Selected photos become one carousel post/)
    );
    await tickTile('clip-4.mp4');
    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/Videos can't be in a carousel/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '0 photos selected for one carousel'
    );
  });

  it('switching to carousel deselects videos loudly, keeps photo order', async () => {
    renderPicker({ mode: 'multi', withBulkCarousel: true });
    await tickTile('photo-1.jpg');
    await tickTile('clip-4.mp4');
    await tickTile('photo-2.jpg');

    fireEvent.click(
      screen.getByLabelText(/Selected photos become one carousel post/)
    );
    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/1 file was deselected/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '2 photos selected for one carousel'
    );
  });

  it('caps carousel selection at 10 photos', async () => {
    libraryItems = Array.from({ length: 12 }, (_, i) => libraryItem(i + 1));
    renderPicker({ mode: 'multi', withBulkCarousel: true });
    fireEvent.click(
      await screen.findByLabelText(/Selected photos become one carousel post/)
    );
    for (let n = 1; n <= 10; n += 1) {
      await tickTile(`photo-${n}.jpg`);
    }
    await tickTile('photo-11.jpg');
    expect(
      await screen.findByTestId('media-picker-selection-message')
    ).toHaveTextContent(/up to 10 photos/);
    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '10 photos selected for one carousel'
    );
  });

  it('device uploads join a bulk carousel selection in order', async () => {
    renderPicker({ mode: 'multi', withBulkCarousel: true });
    fireEvent.click(
      await screen.findByLabelText(/Selected photos become one carousel post/)
    );
    await tickTile('photo-1.jpg');
    fireEvent.click(await screen.findByText('Upload from device'));
    fireEvent.click(await screen.findByTestId('stub-staged-photo'));

    expect(screen.getByTestId('media-picker-selection-count')).toHaveTextContent(
      '2 photos selected for one carousel'
    );
    fireEvent.click(screen.getByTestId('media-library-picker-add-carousel-btn'));
    expect(
      (onCarouselAttach.mock.calls[0][0] as ComposerMedia[]).map((m) => m.name)
    ).toEqual(['photo-1.jpg', 'uploaded-photo.jpg']);
  });

  it('without the opt-in prop there is no radio and multi is unchanged', async () => {
    renderPicker({ mode: 'multi' });
    await tickTile('photo-1.jpg');
    expect(screen.queryByTestId('media-picker-bulk-mode')).toBeNull();
    expect(screen.getByTestId('media-library-picker-add-btn')).toHaveTextContent(
      'Add selected (1)'
    );
  });
});
