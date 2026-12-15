/**
 * @file create-posts-dialog.test.tsx
 * @description Behavioural tests for the Create Posts dialogue on a
 * dedicated Page. These exist because the dialogue is the part of
 * the Create Posts work that previously had no component coverage
 * at all (only the header button was tested): a queueing bug, a
 * stuck dialogue, or a draft-loss regression in this file could
 * not have been caught by any test. The tests cover the behaviour
 * a user sees — blocks, queueing, progress, Stop, timeout, draft
 * confirmation, page-status gating — not markup.
 *
 * Seams: the app API (`@/lib/api`) and toast are mocked at the
 * module seam, exactly as in posting-times-shell.test.tsx. The
 * media picker is never opened here (its own handlers are covered
 * by picker tests / the API tests); Bulk Text is exercised for
 * real because it is part of this dialogue. Fake timers are used
 * only for the timeout test.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, screen, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { CreatePostsDialog } from '@/components/pages/dedicated/create-posts/create-posts-dialog';
import type { FacebookPageItem } from '@/components/pages/page-card';

const apiGet = vi.fn();
const apiPost = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const toastInfo = vi.fn();
const mockPush = vi.fn();

vi.mock('@/components/shared/ui/toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
  Toast: () => null,
  Toaster: () => null,
}));

vi.mock('@/lib/api', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    post: (...args: unknown[]) => apiPost(...args),
  },
  buildTenantApiPath: (subdomain: string, path: string) =>
    `/api/tenant/${encodeURIComponent(subdomain)}${path.startsWith('/') ? path : `/${path}`}`,
  isApiError: (err: unknown) =>
    Boolean(err && typeof err === 'object' && 'code' in (err as Record<string, unknown>)),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: vi.fn() }),
  useSearchParams: () => ({ get: () => null, toString: () => '' }),
}));

// Spec 293: the media picker is stubbed to a single button that
// attaches a fake image to the block that opened it. The real
// picker is covered by its own suite; here only the dialogue's
// reaction to an attached image matters (toggle appears, flag
// travels to the enqueue body, media removal clears it).
const mockPhoto = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `11111111-1111-4111-a111-11111111111${n}`,
  name: `photo-${n}.jpg`,
  mediaType: 'image',
  aspectRatio: 'unknown',
  thumbnailUrl: null,
  url: `https://media.test/photo-${n}.jpg`,
  width: null,
  height: null,
  captionText: null,
  durationSeconds: null,
  ...extra,
});

vi.mock('@/components/pages/dedicated/create-posts/media-library-picker', () => ({
  MediaLibraryPicker: ({
    open,
    onSingleAttach,
    carouselAttach,
    bulkCarousel,
  }: {
    open: boolean;
    onSingleAttach: (media: Record<string, unknown>) => void;
    carouselAttach?: {
      onAttach: (media: Record<string, unknown>[]) => void;
    };
    bulkCarousel?: {
      onCarouselAttach: (media: Record<string, unknown>[]) => void;
    };
  }) =>
    open ? (
      <div>
        <button
          type="button"
          data-testid="mock-picker-attach-image"
          onClick={() => onSingleAttach(mockPhoto(1, { name: 'photo.jpg' }))}
        >
          Attach image
        </button>
        {/* Spec 323: ordered attach of three photos, mixed sources. */}
        <button
          type="button"
          data-testid="mock-picker-attach-carousel"
          onClick={() =>
            carouselAttach?.onAttach([
              mockPhoto(1, { captionText: 'Saved caption' }),
              mockPhoto(2, {
                source: 'staged',
                storageKey: 'post-staging/test/photo-2.jpg',
                fileSize: 4321,
              }),
              mockPhoto(3),
            ])
          }
        >
          Attach carousel
        </button>
        <button
          type="button"
          data-testid="mock-picker-bulk-carousel"
          onClick={() =>
            bulkCarousel?.onCarouselAttach([
              mockPhoto(1, { captionText: 'Bulk caption' }),
              mockPhoto(2),
            ])
          }
        >
          Bulk carousel
        </button>
      </div>
    ) : null,
}));

const PAGE_ID = '66666666-6666-4666-a666-666666666666';

function makePage(overrides: Partial<FacebookPageItem> = {}): FacebookPageItem {
  return {
    id: PAGE_ID,
    facebookAccountId: '11111111-1111-4111-a111-111111111111',
    fbPageId: '123456',
    pageName: 'Happycatclub',
    profilePictureUrl: null,
    startingFollowers: 0,
    currentFollowers: 10,
    followersGained: 10,
    status: 'active',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function renderDialog(page: FacebookPageItem = makePage(), onOpenChange = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <CreatePostsDialog open subdomain="acme" page={page} onOpenChange={onOpenChange} />
    </QueryClientProvider>
  );
  return { ...utils, onOpenChange, queryClient };
}

function textareas() {
  return screen.getAllByTestId('create-posts-block-text') as HTMLTextAreaElement[];
}

function queueButton() {
  return screen.getByTestId('create-posts-queue-btn') as HTMLButtonElement;
}

function typePost(text: string, index = 0) {
  fireEvent.change(textareas()[index], { target: { value: text } });
}

beforeEach(() => {
  vi.clearAllMocks();
  apiGet.mockResolvedValue({ slots: [{ id: 'slot-1', isActive: true }] });
  apiPost.mockResolvedValue({ id: 'queued-1' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('CreatePostsDialog rendering and blocks', () => {
  it('renders the identity, bulk actions, trailing New post, and a disabled queue button when empty', () => {
    renderDialog();
    expect(screen.getByText('Happycatclub')).not.toBeNull();
    expect(screen.getByText('Posting as this Page')).not.toBeNull();
    expect(screen.getByTestId('create-posts-bulk-post-btn')).not.toBeNull();
    expect(screen.getByTestId('create-posts-bulk-text-btn')).not.toBeNull();
    expect(screen.getByText('New post')).not.toBeNull();
    expect(queueButton().disabled).toBe(true);
    expect(queueButton().textContent).toBe('Add all to Queue');
  });

  it('post textareas render as input boxes matching the first-comment field (no flat overrides)', () => {
    renderDialog();
    const post = textareas()[0];
    const firstComment = screen.getByTestId(
      'create-posts-composer-first-comment'
    ) as HTMLTextAreaElement;
    // The shared Textarea primitive's input-box styling, which the
    // first-comment field carries unmodified: the post field must
    // carry the same set, not the old borderless flat overrides.
    const inputBox = ['bg-canvas', 'border', 'border-line', 'rounded-sm', 'px-3', 'py-2'];
    for (const cls of inputBox) {
      expect(post.classList.contains(cls)).toBe(true);
      expect(firstComment.classList.contains(cls)).toBe(true);
    }
    expect(post.classList.contains('border-0')).toBe(false);
    expect(post.classList.contains('bg-transparent')).toBe(false);
    expect(post.classList.contains('px-0')).toBe(false);
    expect(post.classList.contains('py-0')).toBe(false);
  });

  it('typing in the trailing block turns it into Post 1 and appends a fresh New post block', () => {
    renderDialog();
    typePost('hello world');
    expect(screen.getByText('Post 1')).not.toBeNull();
    expect(screen.getByText('New post')).not.toBeNull();
    expect(textareas()).toHaveLength(2);
    expect(queueButton().disabled).toBe(false);
    expect(queueButton().textContent).toBe('Add all to Queue (1 post)');
    expect(screen.getAllByTestId('create-posts-block-char-count')[0].textContent).toContain(
      '11 / 63,206'
    );
  });

  it('removing a real block drops it and leaves the trailing draft', () => {
    renderDialog();
    typePost('first post');
    typePost('second post', 1);
    expect(screen.getByText('Post 2')).not.toBeNull();
    const removeButtons = screen.getAllByLabelText(/Remove Post/);
    fireEvent.click(removeButtons[0]);
    expect(screen.queryByText('Post 2')).toBeNull();
    expect(screen.getByText('New post')).not.toBeNull();
  });

  it('bulk text adds one block per line', async () => {
    renderDialog();
    fireEvent.click(screen.getByTestId('create-posts-bulk-text-btn'));
    const input = screen.getByTestId('bulk-text-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'one\ntwo\n\nthree' } });
    fireEvent.click(screen.getByTestId('bulk-text-add-btn'));
    await waitFor(() => {
      expect(screen.getByText('Post 3')).not.toBeNull();
    });
    expect(queueButton().textContent).toBe('Add all to Queue (3 posts)');
  });

  it('blocks queueing on a paused page', () => {
    renderDialog(makePage({ status: 'paused' }));
    expect(screen.getByText(/queueing is turned off for this Page/)).not.toBeNull();
    typePost('hello');
    expect(queueButton().disabled).toBe(true);
  });

  it('blocks queueing on a disconnected page', () => {
    renderDialog(makePage({ status: 'disconnected' }));
    expect(screen.getByText(/queueing is turned off for this Page/)).not.toBeNull();
    typePost('hello');
    expect(queueButton().disabled).toBe(true);
  });

  it('blocks queueing on an expired-connection page and offers Reconnect (BG1)', () => {
    renderDialog(makePage({ status: 'invalid_token' }));
    expect(screen.getByText(/queueing is turned off for this Page/)).not.toBeNull();
    const reconnect = screen.getByTestId(
      'composer-reconnect-account-btn'
    ) as HTMLAnchorElement;
    expect(reconnect.textContent).toBe('Reconnect account');
    expect(reconnect.getAttribute('href')).toBe('/tenant/acme/accounts');
    typePost('hello');
    expect(queueButton().disabled).toBe(true);
  });
});

describe('CreatePostsDialog queueing', () => {
  it('queues posts, shows success, and closes on full success', async () => {
    const { onOpenChange } = renderDialog();
    typePost('first');
    typePost('second', 1);
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(toastSuccess).toHaveBeenCalledWith('2 posts added to queue.');
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('refuses over-limit blocks without calling the API', async () => {
    renderDialog();
    typePost('a'.repeat(63207));
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('over the 63,206-character');
  });

  it('sends nothing and shows the posting-times message when no active times exist', async () => {
    renderDialog();
    apiGet.mockResolvedValue({ slots: [{ id: 'slot-1', isActive: false }] });
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('No posting times set yet');
  });

  it('K5: stops with a clear error when the slots check fails (no blind fall-through)', async () => {
    renderDialog();
    apiGet.mockRejectedValue(new Error('slots down'));
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain("Couldn't check posting times");
  });

  it('K5: refuses a text post when the only active time allows images', async () => {
    renderDialog();
    apiGet.mockResolvedValue({
      slots: [{ id: 'slot-1', isActive: true, allowedFormats: ['image'] }],
    });
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('will wait for a matching posting time');
  });

  it('K5: queues a text post when an active time allows text', async () => {
    renderDialog();
    apiGet.mockResolvedValue({
      slots: [{ id: 'slot-1', isActive: true, allowedFormats: ['text'] }],
    });
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(1);
    });
  });

  it('on partial failure drops queued blocks, keeps the failed one, and re-enables the button', async () => {
    renderDialog();
    apiPost.mockResolvedValueOnce({ id: 'queued-1' }).mockRejectedValueOnce(new Error('boom'));
    typePost('first');
    typePost('second', 1);
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(toastError.mock.calls[0][0]).toContain('1 of 2 posts queued');
    expect(screen.getByDisplayValue('second')).not.toBeNull();
    expect(screen.queryByDisplayValue('first')).toBeNull();
    expect(queueButton().disabled).toBe(false);
    expect(queueButton().textContent).toBe('Add all to Queue (1 post)');
  });

  it('reuses the same key for a pure retry and rotates it after an edit', async () => {
    renderDialog();
    apiPost.mockRejectedValueOnce(new Error('boom'));
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(1);
    });
    const firstKey = (apiPost.mock.calls[0][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    expect(firstKey).toMatch(/^[0-9a-f-]{36}$/);
    // Pure retry: same key.
    apiPost.mockResolvedValueOnce({ id: 'queued-1' });
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(2);
    });
    const secondKey = (apiPost.mock.calls[1][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    expect(secondKey).toBe(firstKey);
    // Edit after a failed attempt, then retry: key must rotate.
    // (The previous run closed the dialog on success, so re-render
    // a fresh dialogue for the edit case.)
  });

  it('rotates the key when a block is edited after a failed attempt', async () => {
    renderDialog();
    apiPost.mockRejectedValueOnce(new Error('boom'));
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(1);
    });
    const firstKey = (apiPost.mock.calls[0][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    fireEvent.change(textareas()[0], { target: { value: 'hello edited' } });
    apiPost.mockResolvedValueOnce({ id: 'queued-1' });
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledTimes(2);
    });
    const secondKey = (apiPost.mock.calls[1][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    expect(secondKey).not.toBe(firstKey);
  });

  it('Stop ends a run after the current post, keeps queued posts queued, and leaves the rest', async () => {
    renderDialog();
    let call = 0;
    apiPost.mockImplementation((_path: unknown, _body: unknown, opts: { signal?: AbortSignal }) => {
      call += 1;
      if (call === 1) return Promise.resolve({ id: 'queued-1' });
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        );
      });
    });
    typePost('first');
    typePost('second', 1);
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(screen.getByTestId('create-posts-stop-queue-btn')).not.toBeNull();
    });
    fireEvent.click(screen.getByTestId('create-posts-stop-queue-btn'));
    await waitFor(() => {
      expect(toastInfo).toHaveBeenCalled();
    });
    expect(toastInfo.mock.calls[0][0]).toContain('Stopped — 1 post added to queue');
    expect(screen.getByDisplayValue('second')).not.toBeNull();
    expect(queueButton().disabled).toBe(false);
  });

  it('a hung request times out after 30 seconds and the timed-out post can be retried', async () => {
    vi.useFakeTimers();
    renderDialog();
    apiPost.mockImplementation((_path: unknown, _body: unknown, opts: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        );
      });
    });
    typePost('hello');
    fireEvent.click(queueButton());
    // Poll synchronously: waitFor's own polling timers are fake
    // here, so it cannot be used inside this test.
    for (let i = 0; i < 20 && !queueButton().textContent?.includes('Adding 1 of 1'); i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(queueButton().textContent).toContain('Adding 1 of 1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(toastError).toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('timed out after 30 seconds');
    expect(queueButton().disabled).toBe(false);
  });
});

describe('CreatePostsDialog draft confirmation', () => {
  it('asks before discarding drafts, and discarding closes the dialogue', async () => {
    const { onOpenChange } = renderDialog();
    typePost('unsaved draft');
    fireEvent.click(screen.getByTestId('create-posts-cancel-btn'));
    expect(screen.getByText('Discard these posts?')).not.toBeNull();
    fireEvent.click(screen.getByText('Discard posts'));
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('keeping editing leaves the dialogue open', () => {
    const { onOpenChange } = renderDialog();
    typePost('unsaved draft');
    fireEvent.click(screen.getByTestId('create-posts-cancel-btn'));
    fireEvent.click(screen.getByText('Keep editing'));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByDisplayValue('unsaved draft')).not.toBeNull();
  });
});

describe('CreatePostsDialog K8 pages-cache invalidation', () => {
  it('invalidates tenant.pages.list + tenant.pages.detail as well as tenant.queue.all on queue success', async () => {
    const { onOpenChange, queryClient } = renderDialog();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    const keys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: unknown }).queryKey
    );
    // Queue cache (existing behaviour) plus the pages caches whose
    // list counters / unmatched flags a new queued post moves.
    expect(keys).toContainEqual(['tenant', 'acme', 'queue']);
    expect(keys).toContainEqual(['tenant', 'acme', 'pages', 'list']);
    expect(keys).toContainEqual(['tenant', 'acme', 'pages', PAGE_ID]);
  });
});

describe('CreatePostsDialog first comments', () => {
  function composerFirstCommentBox() {
    return screen.getByTestId(
      'create-posts-composer-first-comment'
    ) as HTMLTextAreaElement;
  }

  function blockAddButtons() {
    return screen.getAllByTestId('create-posts-block-add-first-comment-btn');
  }

  function blockFirstCommentBoxes() {
    return screen.getAllByTestId(
      'create-posts-block-first-comment'
    ) as HTMLTextAreaElement[];
  }

  function enqueueBodies() {
    return apiPost.mock.calls.map(
      (call) => call[1] as Record<string, unknown>
    );
  }

  async function queueOnce() {
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalled();
    });
  }

  it('sends a block’s own first comment with its enqueue', async () => {
    renderDialog();
    typePost('hello');
    fireEvent.click(blockAddButtons()[0]);
    fireEvent.change(blockFirstCommentBoxes()[0], {
      target: { value: 'my first comment' },
    });
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(enqueueBodies()[0]).toMatchObject({
      caption: 'hello',
      firstComment: 'my first comment',
    });
  });

  it('composer-wide value fills blocks without their own comment, including bulk text blocks', async () => {
    renderDialog();
    fireEvent.change(composerFirstCommentBox(), {
      target: { value: 'applies to all' },
    });
    fireEvent.click(screen.getByTestId('create-posts-bulk-text-btn'));
    const input = screen.getByTestId('bulk-text-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'one\ntwo' } });
    fireEvent.click(screen.getByTestId('bulk-text-add-btn'));
    await waitFor(() => {
      expect(screen.getByText('Post 2')).not.toBeNull();
    });
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(2);
    expect(enqueueBodies()[0].firstComment).toBe('applies to all');
    expect(enqueueBodies()[1].firstComment).toBe('applies to all');
  });

  it('a block’s own comment overrides the composer-wide value for that block only', async () => {
    renderDialog();
    fireEvent.change(composerFirstCommentBox(), {
      target: { value: 'wide comment' },
    });
    typePost('first');
    typePost('second', 1);
    fireEvent.click(blockAddButtons()[0]);
    fireEvent.change(blockFirstCommentBoxes()[0], {
      target: { value: 'own comment' },
    });
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(2);
    expect(enqueueBodies()[0].firstComment).toBe('own comment');
    expect(enqueueBodies()[1].firstComment).toBe('wide comment');
  });

  it('sends no firstComment key when both values are empty', async () => {
    renderDialog();
    typePost('hello');
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect('firstComment' in enqueueBodies()[0]).toBe(false);
  });

  it('refuses an over-8,000 composer-wide first comment without calling the API', async () => {
    renderDialog();
    fireEvent.change(composerFirstCommentBox(), {
      target: { value: 'x'.repeat(8001) },
    });
    typePost('hello');
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('first comment for all posts');
    expect(toastError.mock.calls[0][0]).toContain('8,000-character');
  });

  it('refuses an over-8,000 per-block first comment without calling the API', async () => {
    renderDialog();
    typePost('hello');
    fireEvent.click(blockAddButtons()[0]);
    fireEvent.change(blockFirstCommentBoxes()[0], {
      target: { value: 'y'.repeat(8001) },
    });
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(toastError.mock.calls[0][0]).toContain('Post 1');
    expect(toastError.mock.calls[0][0]).toContain('first comment');
  });
});

describe('CreatePostsDialog AI content label (spec 293)', () => {
  // The slots pre-check is format-aware: an image post only queues
  // when an active slot covers the image format. The file-wide slot
  // mock has no allowedFormats, so these tests use slots that cover
  // every format instead.
  beforeEach(() => {
    apiGet.mockResolvedValue({
      slots: [
        {
          id: 'slot-1',
          isActive: true,
          allowedFormats: ['text', 'image', 'video', 'reel'],
        },
      ],
    });
  });

  function attachImage() {
    // Two Attach buttons exist (the post block and the trailing
    // empty "New post" block) — the first is the typed post's.
    fireEvent.click(
      screen.getAllByTestId('create-posts-block-attach-btn')[0]
    );
    fireEvent.click(screen.getByTestId('mock-picker-attach-image'));
  }

  function aiLabelSwitch() {
    return screen.getByTestId(
      'create-posts-block-ai-label-switch'
    ) as HTMLButtonElement;
  }

  function enqueueBodies() {
    return apiPost.mock.calls.map(
      (call) => call[1] as Record<string, unknown>
    );
  }

  async function queueOnce() {
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalled();
    });
  }

  it('shows no toggle on a text-only block', () => {
    renderDialog();
    typePost('hello');
    expect(
      screen.queryByTestId('create-posts-block-ai-label-switch')
    ).toBeNull();
  });

  it('shows the toggle, off, once an image is attached', () => {
    renderDialog();
    typePost('hello');
    attachImage();
    expect(aiLabelSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('sends platformOptions.isAiGenerated when the toggle is on', async () => {
    renderDialog();
    typePost('hello');
    attachImage();
    fireEvent.click(aiLabelSwitch());
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(enqueueBodies()[0]).toMatchObject({
      kind: 'image',
      platformOptions: { isAiGenerated: true },
    });
  });

  it('sends no platformOptions key when the toggle is left off', async () => {
    renderDialog();
    typePost('hello');
    attachImage();
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect('platformOptions' in enqueueBodies()[0]).toBe(false);
  });

  it('clears the flag when the media is removed, so the post queues unlabeled', async () => {
    renderDialog();
    typePost('hello');
    attachImage();
    fireEvent.click(aiLabelSwitch());
    fireEvent.click(
      screen.getByTestId('create-posts-block-remove-media-btn')
    );
    expect(
      screen.queryByTestId('create-posts-block-ai-label-switch')
    ).toBeNull();
    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(enqueueBodies()[0].kind).toBe('text');
    expect('platformOptions' in enqueueBodies()[0]).toBe(false);
  });
});

describe('CreatePostsDialog carousel posts (spec 323)', () => {
  function enqueueBodies() {
    return apiPost.mock.calls.map(
      (call) => call[1] as Record<string, unknown>
    );
  }

  async function queueOnce() {
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalled();
    });
  }

  function attachCarousel() {
    fireEvent.click(
      screen.getAllByTestId('create-posts-block-attach-btn')[0]
    );
    fireEvent.click(screen.getByTestId('mock-picker-attach-carousel'));
  }

  it('queues a carousel with ordered carouselMedia and no single-media fields', async () => {
    renderDialog();
    attachCarousel();

    // One block, carousel label, strip count, caption prefilled
    // from the first photo's saved caption.
    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Carousel post'
    );
    expect(
      screen.getByTestId('create-posts-block-photo-count').textContent
    ).toContain('3 / 10');
    expect(textareas()[0].value).toBe('Saved caption');
    expect(queueButton().textContent).toBe('Add all to Queue (1 post)');

    // AI label + first comment ride along exactly like image posts.
    fireEvent.click(screen.getByTestId('create-posts-block-ai-label-switch'));
    fireEvent.change(
      screen.getByTestId('create-posts-composer-first-comment'),
      { target: { value: 'First!' } }
    );

    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    const body = enqueueBodies()[0];
    expect(body.kind).toBe('carousel');
    expect(body.caption).toBe('Saved caption');
    expect(body.firstComment).toBe('First!');
    expect(body.platformOptions).toEqual({ isAiGenerated: true });
    expect(body.carouselMedia).toEqual([
      {
        source: 'library',
        mediaItemId: '11111111-1111-4111-a111-111111111111',
      },
      {
        source: 'staged',
        storageKey: 'post-staging/test/photo-2.jpg',
        fileSize: 4321,
        aspectRatio: 'unknown',
      },
      {
        source: 'library',
        mediaItemId: '11111111-1111-4111-a111-111111111113',
      },
    ]);
    expect('mediaItemIds' in body).toBe(false);
    expect('stagedMedia' in body).toBe(false);
  });

  it('appending photos to a single-photo block makes it a carousel', () => {
    renderDialog();
    typePost('hello');
    fireEvent.click(
      screen.getAllByTestId('create-posts-block-attach-btn')[0]
    );
    fireEvent.click(screen.getByTestId('mock-picker-attach-image'));
    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Image post with caption'
    );

    fireEvent.click(screen.getByTestId('create-posts-block-add-photos-btn'));
    fireEvent.click(screen.getByTestId('mock-picker-attach-carousel'));

    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Carousel post'
    );
    expect(
      screen.getByTestId('create-posts-block-photo-count').textContent
    ).toContain('4 / 10');
    // Typed caption is never overwritten by an attach prefill.
    expect(textareas()[0].value).toBe('hello');
  });

  it('removing photos flips carousel → image → text, caption kept, AI label clears at zero', () => {
    renderDialog();
    attachCarousel();
    fireEvent.click(screen.getByTestId('create-posts-block-ai-label-switch'));
    expect(
      screen.getByTestId('create-posts-block-ai-label-switch').getAttribute(
        'aria-checked'
      )
    ).toBe('true');

    fireEvent.click(screen.getByLabelText('Remove photo 3'));
    fireEvent.click(screen.getByLabelText('Remove photo 2'));
    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Image post with caption'
    );
    // Still media attached: the AI label stays.
    expect(
      screen.getByTestId('create-posts-block-ai-label-switch')
    ).not.toBeNull();

    fireEvent.click(
      screen.getByTestId('create-posts-block-remove-media-btn')
    );
    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Text post'
    );
    expect(textareas()[0].value).toBe('Saved caption');
    expect(
      screen.queryByTestId('create-posts-block-ai-label-switch')
    ).toBeNull();
  });

  it('bulk carousel creates ONE block with the first photo caption', async () => {
    renderDialog();
    fireEvent.click(screen.getByTestId('create-posts-bulk-post-btn'));
    fireEvent.click(screen.getByTestId('mock-picker-bulk-carousel'));

    expect(screen.getAllByTestId('create-posts-block-type')[0].textContent).toBe(
      'Carousel post'
    );
    expect(textareas()[0].value).toBe('Bulk caption');
    expect(queueButton().textContent).toBe('Add all to Queue (1 post)');

    await queueOnce();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(enqueueBodies()[0].kind).toBe('carousel');
  });

  it('refuses queueing when no posting time allows carousels, naming the format', async () => {
    apiGet.mockResolvedValue({
      slots: [{ id: 'slot-1', isActive: true, allowedFormats: ['image'] }],
    });
    renderDialog();
    attachCarousel();
    fireEvent.click(queueButton());
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled();
    });
    expect(apiPost).not.toHaveBeenCalled();
    expect(String(toastError.mock.calls[0][0])).toContain(
      'Post 1 (carousel post) has no posting time that allows it yet'
    );
  });

  it('queues when a posting time allows carousels', async () => {
    apiGet.mockResolvedValue({
      slots: [{ id: 'slot-1', isActive: true, allowedFormats: ['carousel'] }],
    });
    renderDialog();
    attachCarousel();
    await queueOnce();
    expect(enqueueBodies()[0].kind).toBe('carousel');
  });
});
