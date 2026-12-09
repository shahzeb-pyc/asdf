'use client';

/**
 * Posting tab — global caption start + global first comment
 * (spec 301).
 *
 * Two account-level settings, the same across ALL the user's
 * workspaces (not per workspace, not global for every app user):
 * a caption start prepended to every reel caption, and one first
 * comment posted on every Facebook post. Each has its own toggle;
 * both start OFF. The surface reproduces the approved mockup
 * exactly — two cards, each with its heading, toggle at top right,
 * labelled textarea and right-aligned character counter, plus a
 * single Save changes button — and no helper or explanatory text.
 *
 * Built on the shared/ui primitives and the form standard
 * (spec 137 §3.8): react-hook-form + zod, `onTouched` validation,
 * the FormErrorSummary on submit failure, input never cleared by a
 * failed save, and the submit button loading + disabled while
 * pending. The caption start caps at 500 characters and the global
 * comment at 8,000 (the contracts schema); the mockup shows 8,000
 * on the caption field too, but the build follows the spec's 500.
 *
 * Data (spec §6.2): the settings arrive server-first through the
 * settings route's dehydration (queryKeys.tenant(subdomain)
 * .settings.posting) and are read here with React Query over the
 * typed API client — no fetch-on-mount, no raw fetch. The save
 * mutation PUTs `/api/tenant/[subdomain]/settings/posting` through
 * the typed client with `PostingSettingsResponseSchema`.
 *
 * Save invalidation: on success the mutation (1) writes the saved
 * values into the cached posting key (`setQueryData`, so this tab
 * re-renders with the new values at once) and (2) invalidates the
 * posting key so every other consumer refetches. The setting is
 * account-level, so no workspace-list invalidation is needed.
 *
 * Outcomes follow the interruption ladder: validation and save
 * failures stay at form scope (summary + inline, text intact);
 * success is confirmed by the single shared/ui Toast system
 * ("Posting settings saved.").
 */

import * as React from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  QueryClientContext,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  CAPTION_START_MAX_LENGTH,
  GLOBAL_FIRST_COMMENT_MAX_LENGTH,
  POSTING_DEFAULTS_OFF,
  SavePostingSettingsRequestSchema,
  type PostingDefaults,
} from '@fbuploadpro/contracts';

import { api, getErrorMessage, isApiError } from '@/lib/api';
import { PostingSettingsResponseSchema } from '@/lib/api/schemas/settings';
import { queryKeys } from '@/lib/data/query-keys';
import { Button } from '@/components/shared/ui/button';
import {
  Form,
  FormControl,
  FormErrorSummary,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  type FormErrorSummaryEntry,
} from '@/components/shared/ui/form';
import { Skeleton } from '@/components/shared/ui/skeleton';
import { Switch } from '@/components/shared/ui/switch';
import { Textarea } from '@/components/shared/ui/textarea';
import { toast } from '@/components/shared/ui/toast';

const SAVE_FAILURE_MESSAGE = "Couldn't save the posting settings. Please try again.";
const CAPTION_START_FIELD_ID = 'posting-caption-start-field';
const GLOBAL_COMMENT_FIELD_ID = 'posting-global-comment-field';

/** The message a failed save presents: the server's own error text
 *  when the server returned one (HTTP failure), otherwise the fixed
 *  sentence (network / unexpected failures). */
function saveFailureMessage(error: unknown): string {
  if (isApiError(error) && error.kind === 'http') {
    return getErrorMessage(error, SAVE_FAILURE_MESSAGE);
  }
  return SAVE_FAILURE_MESSAGE;
}

/* ------------------------------------------------------------------ */
/* Form — one presentation for both data adapters below                */
/* ------------------------------------------------------------------ */

interface PostingSettingsFormProps {
  initialSettings: PostingDefaults;
  isSaving: boolean;
  serverError: string | null;
  // Resolves true when the save landed, false when it failed — the
  // adapter surfaces the failure as `serverError` before resolving
  // false, so the form never needs a catch that swallows the error.
  onSave: (values: PostingDefaults) => Promise<boolean>;
  onClearServerError: () => void;
}

function PostingSettingsForm({
  initialSettings,
  isSaving,
  serverError,
  onSave,
  onClearServerError,
}: Readonly<PostingSettingsFormProps>) {
  const [submitAttempted, setSubmitAttempted] = React.useState(false);

  const form = useForm<PostingDefaults>({
    resolver: zodResolver(SavePostingSettingsRequestSchema),
    mode: 'onTouched',
    shouldFocusError: false,
    defaultValues: initialSettings,
  });

  const captionStartEnabled = form.watch('captionStartEnabled');
  const globalFirstCommentEnabled = form.watch('globalFirstCommentEnabled');
  const captionStartText = form.watch('captionStartText');
  const globalFirstCommentText = form.watch('globalFirstCommentText');

  const handleValidSubmit = async (values: PostingDefaults) => {
    const saved = await onSave(values);
    if (!saved) return; // Failure is already surfaced as `serverError`;
    // the typed text stays — a failed save never clears the input,
    // so the form is NOT reset here.
    setSubmitAttempted(false);
    form.reset(values);
  };

  const captionStartError = form.formState.errors.captionStartText?.message;
  const globalCommentError =
    form.formState.errors.globalFirstCommentText?.message;
  const summaryEntries: FormErrorSummaryEntry[] = [];
  if (submitAttempted && captionStartError) {
    summaryEntries.push({ fieldId: CAPTION_START_FIELD_ID, message: captionStartError });
  }
  if (submitAttempted && globalCommentError) {
    summaryEntries.push({ fieldId: GLOBAL_COMMENT_FIELD_ID, message: globalCommentError });
  }
  if (serverError) {
    summaryEntries.push({ message: serverError });
  }

  return (
    <Form {...form}>
      <form
        noValidate
        onSubmit={(event) => {
          setSubmitAttempted(true);
          void form.handleSubmit(handleValidSubmit)(event);
        }}
        className="flex w-full max-w-2xl flex-col gap-4"
      >
        <FormErrorSummary errors={summaryEntries} />

        <section
          data-testid="posting-caption-start-card"
          aria-labelledby="posting-caption-start-heading"
          className="flex flex-col gap-4 rounded-md border border-line bg-panel p-6 shadow-card"
        >
          <div className="flex items-center justify-between gap-4">
            <h2
              id="posting-caption-start-heading"
              className="text-lg font-semibold text-ink"
            >
              Caption start — Reels
            </h2>
            <FormField
              control={form.control}
              name="captionStartEnabled"
              render={({ field }) => (
                <Switch
                  checked={field.value}
                  onCheckedChange={(checked) => {
                    field.onChange(checked);
                    onClearServerError();
                  }}
                  aria-label="Caption start"
                  data-testid="posting-caption-start-toggle"
                  disabled={isSaving}
                />
              )}
            />
          </div>
          <FormField
            control={form.control}
            name="captionStartText"
            render={({ field }) => (
              <FormItem id={CAPTION_START_FIELD_ID}>
                <FormLabel>Caption text</FormLabel>
                <FormControl>
                  <Textarea
                    {...field}
                    rows={4}
                    maxLength={CAPTION_START_MAX_LENGTH}
                    data-testid="posting-caption-start-input"
                    disabled={!captionStartEnabled || isSaving}
                  />
                </FormControl>
                <div className="flex justify-end">
                  <span className="text-metadata text-ink-sub">
                    {`${captionStartText.length}/${CAPTION_START_MAX_LENGTH}`}
                  </span>
                </div>
                <FormMessage data-testid="posting-caption-start-error" />
              </FormItem>
            )}
          />
        </section>

        <section
          data-testid="posting-global-comment-card"
          aria-labelledby="posting-global-comment-heading"
          className="flex flex-col gap-4 rounded-md border border-line bg-panel p-6 shadow-card"
        >
          <div className="flex items-center justify-between gap-4">
            <h2
              id="posting-global-comment-heading"
              className="text-lg font-semibold text-ink"
            >
              First comment — all posts
            </h2>
            <FormField
              control={form.control}
              name="globalFirstCommentEnabled"
              render={({ field }) => (
                <Switch
                  checked={field.value}
                  onCheckedChange={(checked) => {
                    field.onChange(checked);
                    onClearServerError();
                  }}
                  aria-label="First comment"
                  data-testid="posting-global-comment-toggle"
                  disabled={isSaving}
                />
              )}
            />
          </div>
          <FormField
            control={form.control}
            name="globalFirstCommentText"
            render={({ field }) => (
              <FormItem id={GLOBAL_COMMENT_FIELD_ID}>
                <FormLabel>Comment text</FormLabel>
                <FormControl>
                  <Textarea
                    {...field}
                    rows={4}
                    maxLength={GLOBAL_FIRST_COMMENT_MAX_LENGTH}
                    data-testid="posting-global-comment-input"
                    disabled={!globalFirstCommentEnabled || isSaving}
                  />
                </FormControl>
                <div className="flex justify-end">
                  <span className="text-metadata text-ink-sub">
                    {`${globalFirstCommentText.length}/${GLOBAL_FIRST_COMMENT_MAX_LENGTH}`}
                  </span>
                </div>
                <FormMessage data-testid="posting-global-comment-error" />
              </FormItem>
            )}
          />
        </section>

        <div className="flex justify-end">
          <Button
            type="submit"
            data-testid="posting-save-btn"
            loading={isSaving}
            disabled={isSaving}
          >
            Save changes
          </Button>
        </div>
      </form>
    </Form>
  );
}

/* ------------------------------------------------------------------ */
/* Data adapters                                                       */
/* ------------------------------------------------------------------ */

export interface PostingSettingsViewProps {
  subdomain: string;
  /**
   * Settings to show before/without query data (e.g. a caller that
   * already resolved them). Inside the app the values come from the
   * posting query, hydrated server-first by the settings route.
   * Defaults to all-off — the fresh-user value.
   */
  initialSettings?: PostingDefaults | undefined;
}

function PostingSettingsWithQuery({
  subdomain,
}: Readonly<PostingSettingsViewProps>) {
  const queryClient = useQueryClient();
  const tenant = queryKeys.tenant(subdomain);
  const [serverError, setServerError] = React.useState<string | null>(null);

  const postingQuery = useQuery({
    queryKey: tenant.settings.posting,
    queryFn: ({ signal }) =>
      api.get(`/api/tenant/${subdomain}/settings/posting`, {
        schema: PostingSettingsResponseSchema,
        signal,
      }),
  });

  const saveMutation = useMutation({
    mutationFn: (values: PostingDefaults) =>
      api.put(
        `/api/tenant/${subdomain}/settings/posting`,
        values,
        { schema: PostingSettingsResponseSchema }
      ),
    onSuccess: (data) => {
      queryClient.setQueryData(tenant.settings.posting, data);
      void queryClient.invalidateQueries({ queryKey: tenant.settings.posting });
      toast.success('Posting settings saved.');
    },
  });

  if (postingQuery.isPending && !postingQuery.data) {
    return (
      <div aria-busy="true" aria-label="Loading posting settings" className="flex w-full max-w-2xl flex-col gap-4">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-32" />
      </div>
    );
  }

  if (postingQuery.isError || !postingQuery.data) {
    return (
      <div role="alert" className="flex w-full max-w-2xl flex-col gap-4">
        <p className="text-body text-ink">
          Couldn&apos;t load the posting settings. Please try again.
        </p>
        <div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => void postingQuery.refetch()}
          >
            Try again
          </Button>
        </div>
      </div>
    );
  }

  return (
    <PostingSettingsForm
      initialSettings={postingQuery.data}
      isSaving={saveMutation.isPending}
      serverError={serverError}
      onClearServerError={() => setServerError(null)}
      onSave={async (values) => {
        setServerError(null);
        try {
          await saveMutation.mutateAsync(values);
          return true;
        } catch (error) {
          setServerError(saveFailureMessage(error));
          return false;
        }
      }}
    />
  );
}

/**
 * Standalone adapter for callers that render the view outside the
 * app's data provider (unit renders): the settings come from props
 * and the save goes through the same typed client + toast — the
 * presentation and behaviour are identical, only the cache
 * hand-off is absent because there is no cache in that tree.
 */
function PostingSettingsStandalone({
  subdomain,
  initialSettings = POSTING_DEFAULTS_OFF,
}: Readonly<PostingSettingsViewProps>) {
  const [settings, setSettings] = React.useState<PostingDefaults>(initialSettings);
  const [isSaving, setIsSaving] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);

  return (
    <PostingSettingsForm
      initialSettings={settings}
      isSaving={isSaving}
      serverError={serverError}
      onClearServerError={() => setServerError(null)}
      onSave={async (values) => {
        setServerError(null);
        setIsSaving(true);
        try {
          const data = await api.put(
            `/api/tenant/${subdomain}/settings/posting`,
            values,
            { schema: PostingSettingsResponseSchema }
          );
          setSettings(data);
          toast.success('Posting settings saved.');
          return true;
        } catch (error) {
          setServerError(saveFailureMessage(error));
          return false;
        } finally {
          setIsSaving(false);
        }
      }}
    />
  );
}

export function PostingSettingsView(props: Readonly<PostingSettingsViewProps>) {
  // Inside the app the tenant layout always mounts the data provider,
  // so the query adapter is the production path. The context check
  // (not a hook-order branch — both adapters are components) keeps the
  // view renderable in standalone unit trees without a provider.
  const queryClient = React.useContext(QueryClientContext);
  return queryClient ? (
    <PostingSettingsWithQuery {...props} />
  ) : (
    <PostingSettingsStandalone {...props} />
  );
}
