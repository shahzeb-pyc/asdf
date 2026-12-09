/**
 * Posting settings — behavioural tests (spec 301).
 *
 * The rebuilt PostingSettingsView is rendered into jsdom and driven
 * with user-event. Without a QueryClient provider the view uses its
 * standalone adapter (settings from props, save through the same
 * typed client), so the fetch stub below serves
 * `PUT /api/tenant/[subdomain]/settings/posting` exactly as the
 * typed client calls it.
 *
 * Copy is the approved mockup verbatim — the strings asserted here
 * are the contract, not decoration: 'Caption start — Reels',
 * 'First comment — all posts', 'Caption text', 'Comment text',
 * 'Save changes'. No helper or explanatory text is rendered.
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
        // PostingSettingsResponseSchema — echo the saved values.
        return jsonResponse(call.body, putStatus);
      }
      throw new Error(`Unstubbed fetch: ${method} ${url}`);
    }),
  );
}

describe('PostingSettingsView (spec 301)', () => {
  beforeEach(() => {
    installFetchStub();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders both toggles OFF by default for a fresh user, fields disabled, counters at zero', () => {
    render(<PostingSettingsView subdomain={SUBDOMAIN} />);

    expect(screen.getByRole('heading', { name: 'Caption start — Reels' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'First comment — all posts' })).toBeInTheDocument();
    expect(screen.getByLabelText('Caption text')).toBeInTheDocument();
    expect(screen.getByLabelText('Comment text')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();

    const captionToggle = screen.getByRole('switch', { name: 'Caption start' });
    const commentToggle = screen.getByRole('switch', { name: 'First comment' });
    expect(captionToggle).toHaveAttribute('aria-checked', 'false');
    expect(commentToggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByLabelText('Caption text')).toBeDisabled();
    expect(screen.getByLabelText('Comment text')).toBeDisabled();

    expect(screen.getByText('0/500')).toBeInTheDocument();
    expect(screen.getByText('0/8000')).toBeInTheDocument();
  });

  it(
    'toggle on + type + save sends all four values to the API',
    async () => {
      const user = userEvent.setup();
      render(<PostingSettingsView subdomain={SUBDOMAIN} />);

      await user.click(screen.getByRole('switch', { name: 'Caption start' }));
      await user.type(screen.getByLabelText('Caption text'), 'Follow for more');
      await user.click(screen.getByRole('switch', { name: 'First comment' }));
      await user.type(screen.getByLabelText('Comment text'), 'Nice one!');

      expect(screen.getByText('15/500')).toBeInTheDocument();
      expect(screen.getByText('9/8000')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      expect(putCalls[0].url).toContain(`/api/tenant/${SUBDOMAIN}/settings/posting`);
      expect(putCalls[0].body).toEqual({
        captionStartEnabled: true,
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: true,
        globalFirstCommentText: 'Nice one!',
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
            captionStartText: 'Follow for more',
            globalFirstCommentEnabled: false,
            globalFirstCommentText: 'Nice one!',
          }}
        />,
      );

      // Turn the caption start OFF — the text stays in the form.
      await user.click(screen.getByRole('switch', { name: 'Caption start' }));
      expect(screen.getByLabelText('Caption text')).toBeDisabled();
      expect(screen.getByText('15/500')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      expect(putCalls[0].body).toEqual({
        captionStartEnabled: false,
        captionStartText: 'Follow for more',
        globalFirstCommentEnabled: false,
        globalFirstCommentText: 'Nice one!',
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
      await user.type(screen.getByLabelText('Caption text'), 'Follow for more');

      await user.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(putCalls.length).toBe(1));
      // The failure is surfaced in the form error summary — the typed
      // client reports the HTTP failure ("Request failed with status
      // 500") as the server's own error text.
      await waitFor(() =>
        expect(screen.getByText('Request failed with status 500')).toBeInTheDocument(),
      );
      // The failed save never clears the input.
      expect(screen.getByLabelText('Caption text')).toHaveValue('Follow for more');
      expect(screen.getByText('15/500')).toBeInTheDocument();
    },
    INTERACTION_TIMEOUT,
  );
});
