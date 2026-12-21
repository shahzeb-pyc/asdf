/**
 * Posting settings — behavioural tests (spec 357).
 *
 * The rebuilt PostingSettingsView is rendered into jsdom and driven
 * with user-event. Without a QueryClient provider the view uses its
 * standalone adapter (settings from props, save through the same
 * typed client), so the fetch stub below serves
 * `PUT /api/tenant/[subdomain]/settings/posting` exactly as the
 * typed client calls it.
 *
 * Copy is the approved mockup verbatim — the strings asserted here
 * are the contract, not decoration: 'Posting settings', the
 * per-workspace line naming the workspace, 'Caption start — Reels',
 * 'First comment — all posts', 'Caption texts', 'Comment texts',
 * random-pick helpers, 'Comment images',
 * 'Add from Media Library', 'Upload', 'Save changes'.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

// userEvent interaction tests run long under coverage instrumentation;
// the per-test budget below replaces the 5s default for this file's
// interaction cases only (assertions and waits are unchanged).
const INTERACTION_TIMEOUT = 20_000;
import userEvent from '@testing-library/user-event';

import { PostingSettingsView } from '@/components/settings/posting-settings-view';

const SUBDOMAIN = 'acme';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

interface PutCall {
  url: string;
  body: unknown;
}

let putCalls: PutCall[] = [];
let putStatus = 200;

function installFetchStub() {
  putCalls = [];
  putStatus = 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/settings/posting') && method === 'PUT') {
        const call: PutCall = {
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        };
        putCalls.push(call);
        // The typed client validates the response against
        // PostingSettingsResponseSchema — echo the saved values
        // plus the workspace name the server adds.
        return jsonResponse(
          { ...(call.body as Record<string, unknown>), workspaceName: 'Acme Media' },
          putStatus
        );
      }
      throw new Error(`Unstubbed fetch: ${method} ${url}`);
    }),
  );
}

describe('PostingSettingsView (spec 357)', () => {
  beforeEach(() => {
    installFetchStub();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders both toggles OFF by default (blank start), empty text and image pools', () => {
    render(<PostingSettingsView subdomain={SUBDOMAIN} />);

    expect(screen.getByRole('heading', { name: 'Caption start — Reels' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'First comment — all posts' })).toBeInTheDocument();
    expect(screen.getByText('Caption texts')).toBeInTheDocument();
    expect(screen.getByText('Comment texts')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();

    const captionToggle = screen.getByRole('switch', { name: 'Caption start' });
    const commentToggle = screen.getByRole('switch', { name: 'First comment' });
    expect(captionToggle).toHaveAttribute('aria-checked', 'false');
    expect(commentToggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getAllByText('0 texts')).toHaveLength(2);
    expect(screen.getByText('No caption texts. Add one to start reel captions.')).toBeInTheDocument();
    expect(screen.getByText('No comment texts. Add one to post a first comment.')).toBeInTheDocument();
    for (const button of screen.getAllByRole('button', { name: 'Add another' })) {
      expect(button).toBeDisabled();
    }

    // Per-workspace heading + empty image pool (mockup copy).
    expect(
      screen.getByRole('heading', { name: 'Posting settings' })
    ).toBeInTheDocument();
    expect(screen.getByText('Comment images')).toBeInTheDocument();
    expect(
      screen.getByText('One image is picked at random for each post.')
    ).toBeInTheDocument();
    expect(
      screen.getByText('No images selected. The comment posts as text only.')
    ).toBeInTheDocument();
    expect(screen.getByText('0 images selected')).toBeInTheDocument();
    // Pool actions are disabled while the first-comment toggle is off.
    expect(
      screen.getByRole('button', { name: 'Add from Media Library' })
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
  });

  it(
    'toggle on + type + save sends the values to the API',
    async () => {
      const user = userEvent.setup();
      render(<PostingSettingsView subdomain={SUBDOMAIN} />);

      await user.click(screen.getByRole('switch', { name: 'Caption start' }));
      await user.click(screen.getAllByRole('button', { name: 'Add another' })[0]);
      await user.type(screen.getByLabelText('Caption text 1'), 'Follow for more');
      await user.click(screen.getAllByRole('button', { name: 'Add another' })[0]);
      await user.type(screen.getByLabelText('Caption text 2'), 'Watch till the end');
      await user.click(screen.getByRole('switch', { name: 'First comment' }));
      await user.click(screen.getAllByRole('button', { name: 'Add another' })[1]);
      await user.type(screen.getByLabelText('Comment text 1'), 'Nice one!');
      await user.click(screen.getAllByRole('button', { name: 'Add another' })[1]);
      await user.type(screen.getByLabelText('Comment text 2'), 'Link below');

      expect(screen.getByText('15/500')).toBeInTheDocument();
      expect(screen.getByText('9/8000')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      expect(putCalls[0].url).toContain(`/api/tenant/${SUBDOMAIN}/settings/posting`);
      expect(putCalls[0].body).toEqual({
        captionStartEnabled: true,
        captionStartTexts: ['Follow for more', 'Watch till the end'],
        firstCommentEnabled: true,
        firstCommentTexts: ['Nice one!', 'Link below'],
        firstCommentImages: [],
      });
    },
    INTERACTION_TIMEOUT,
  );

  it(
    'saving with a toggle OFF keeps the typed text in the request',
    async () => {
      const user = userEvent.setup();
      render(
        <PostingSettingsView
          subdomain={SUBDOMAIN}
          initialSettings={{
            captionStartEnabled: true,
            captionStartTexts: ['Follow for more'],
            firstCommentEnabled: false,
            firstCommentTexts: ['Nice one!'],
            firstCommentImages: [],
            workspaceName: 'Acme Media',
          }}
        />,
      );

      // Turn the caption start OFF — the text stays in the form.
      await user.click(screen.getByRole('switch', { name: 'Caption start' }));
      expect(screen.getByLabelText('Caption text 1')).toBeDisabled();
      expect(screen.getByText('15/500')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      expect(putCalls[0].body).toEqual({
        captionStartEnabled: false,
        captionStartTexts: ['Follow for more'],
        firstCommentEnabled: false,
        firstCommentTexts: ['Nice one!'],
        firstCommentImages: [],
      });
    },
    INTERACTION_TIMEOUT,
  );

  it(
    'a failed save shows the error and keeps the typed text (no reset)',
    async () => {
      putStatus = 500;
      const user = userEvent.setup();
      render(<PostingSettingsView subdomain={SUBDOMAIN} />);

      await user.click(screen.getByRole('switch', { name: 'Caption start' }));
      await user.click(screen.getAllByRole('button', { name: 'Add another' })[0]);
      await user.type(screen.getByLabelText('Caption text 1'), 'Follow for more');

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      // The failure is surfaced in the form error summary — the typed
      // client reports the HTTP failure ("Request failed with status
      // 500") as the server's own error text.
      await waitFor(() =>
        expect(screen.getByText('Request failed with status 500')).toBeInTheDocument(),
      );
      // The failed save never clears the input.
      expect(screen.getByLabelText('Caption text 1')).toHaveValue('Follow for more');
      expect(screen.getByText('15/500')).toBeInTheDocument();
    },
    INTERACTION_TIMEOUT,
  );

  it(
    'pool images render with count; removing one updates the save payload',
    async () => {
      const user = userEvent.setup();
      render(
        <PostingSettingsView
          subdomain={SUBDOMAIN}
          initialSettings={{
            captionStartEnabled: false,
            captionStartTexts: [],
            firstCommentEnabled: true,
            firstCommentTexts: ['Link in comment'],
            firstCommentImages: [
              {
                mediaItemId: '44444444-4444-4444-a444-444444444444',
                url: 'https://media.example.com/a.jpg',
                thumbnailUrl: null,
              },
              {
                mediaItemId: '55555555-5555-4555-a555-555555555555',
                url: 'https://media.example.com/b.jpg',
                thumbnailUrl: 'https://media.example.com/b-thumb.jpg',
              },
            ],
            workspaceName: 'Acme Media',
          }}
        />,
      );

      expect(screen.getByText('2 images selected')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Add from Media Library' })
      ).toBeEnabled();

      await user.click(screen.getByRole('button', { name: 'Remove image 1' }));
      expect(screen.getByText('1 image selected')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(putCalls.length).toBe(1));
      expect(putCalls[0].body).toEqual({
        captionStartEnabled: false,
        captionStartTexts: [],
        firstCommentEnabled: true,
        firstCommentTexts: ['Link in comment'],
        firstCommentImages: [
          {
            mediaItemId: '55555555-5555-4555-a555-555555555555',
            url: 'https://media.example.com/b.jpg',
            thumbnailUrl: 'https://media.example.com/b-thumb.jpg',
          },
        ],
      });
    },
    INTERACTION_TIMEOUT,
  );

  it(
    'renders a 3,000-entry pool as a window, not 3,000 textareas (spec 359)',
    async () => {
      const user = userEvent.setup();
      render(
        <PostingSettingsView
          subdomain={SUBDOMAIN}
          initialSettings={{
            captionStartEnabled: false,
            captionStartTexts: [],
            firstCommentEnabled: true,
            firstCommentTexts: Array.from(
              { length: 3000 },
              (_, i) => `Comment ${i + 1}`,
            ),
            firstCommentImages: [],
            workspaceName: 'Acme Media',
          }}
        />,
      );

      expect(screen.getByText('3,000 texts')).toBeInTheDocument();
      expect(screen.getByText('Showing 50 of 3,000')).toBeInTheDocument();
      expect(
        screen.getByTestId('posting-comment-texts-input-0'),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId('posting-comment-texts-input-49'),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId('posting-comment-texts-input-50'),
      ).not.toBeInTheDocument();
      // Pool full at the cap: Add another disabled, cap named.
      expect(
        screen.getByTestId('posting-comment-texts-add'),
      ).toBeDisabled();
      expect(
        screen.getByText(
          'The pool is full (3,000 texts). Remove one to add another.',
        ),
      ).toBeInTheDocument();

      await user.click(screen.getByTestId('posting-comment-texts-show-more'));
      expect(screen.getByText('Showing 100 of 3,000')).toBeInTheDocument();
      expect(
        screen.getByTestId('posting-comment-texts-input-99'),
      ).toBeInTheDocument();

      await user.click(screen.getByTestId('posting-comment-texts-remove-0'));
      expect(screen.getByText('2,999 texts')).toBeInTheDocument();
    },
    INTERACTION_TIMEOUT,
  );
});
