'use client';

/**
 * Posting tab — per-workspace caption start + first comment with
 * image pool (spec 357, replacing the account-level spec 301).
 *
 * Two settings for THIS workspace only (the heading names it):
 * a caption start picked at random from a text pool and prepended
 * to every reel caption, and one first comment posted on every
 * Facebook post — one text and/or one image, each picked at random
 * from its pool. Each setting has its own toggle; every workspace
 * starts OFF/blank. The surface reproduces the approved mockup —
 * workspace heading, two cards each with heading, toggle at top
 * right, text-pool entries with counters, the comment-images pool
 * inside the first-comment card, plus a single Save changes button.
 * Blank text entries added in the UI are dropped on save; the API
 * itself rejects blank or duplicate entries.
 *
 * Built on the shared/ui primitives and the form standard
 * (spec 137 §3.8): react-hook-form + zod, `onTouched` validation,
 * the FormErrorSummary on submit failure, input never cleared by a
 * failed save, and the submit button loading + disabled while
 * pending. The caption start caps at 500 characters and the first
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
 * posting key so every other consumer refetches. The query key is
 * tenant-scoped, so other workspaces' caches are untouched.
 *
 * Outcomes follow the interruption ladder: validation and save
 * failures stay at form scope (summary + inline, text intact);
 * success is confirmed by the single shared/ui Toast system,
 * naming the workspace.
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
  FIRST_COMMENT_MAX_LENGTH,
  POSTING_DEFAULTS_OFF,
  POSTING_POOL_MAX,
  SavePostingSettingsRequestSchema,
  type ComposerMedia,
  type FirstCommentImage,
  type PostingDefaults,
} from '@fbuploadpro/contracts';
import Image from 'next/image';
import { ImageIcon, PlusIcon, UploadIcon, XIcon } from 'lucide-react';

import { api, getErrorMessage, isApiError } from '@/lib/api';
import {
  PostingSettingsResponseSchema,
  type PostingSettingsResponse,
} from '@/lib/api/schemas/settings';
import { queryKeys } from '@/lib/data/query-keys';
import { Button } from '@/components/shared/ui/button';
import {
  Form,
  FormErrorSummary,
  FormField,
  type FormErrorSummaryEntry,
} from '@/components/shared/ui/form';
import { Skeleton } from '@/components/shared/ui/skeleton';
import { Switch } from '@/components/shared/ui/switch';
import { Textarea } from '@/components/shared/ui/textarea';
import { toast } from '@/components/shared/ui/toast';

// The Media Library picker is heavy (the whole library surface);
// load it only when the user opens it from this tab.
const MediaLibraryPicker = React.lazy(() =>
  import(
    '@/components/pages/dedicated/create-posts/media-library-picker'
  ).then((m) => ({ default: m.MediaLibraryPicker }))
);

const SAVE_FAILURE_MESSAGE = "Couldn't save the posting settings. Please try again.";
const CAPTION_START_FIELD_ID = 'posting-caption-start-field';
const FIRST_COMMENT_FIELD_ID = 'posting-first-comment-field';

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
  subdomain: string;
  workspaceName: string;
  initialSettings: PostingDefaults;
  isSaving: boolean;
  serverError: string | null;
  // Resolves true when the save landed, false when it failed — the
  // adapter surfaces the failure as `serverError` before resolving
  // false, so the form never needs a catch that swallows the error.
  onSave: (values: PostingDefaults) => Promise<boolean>;
  onClearServerError: () => void;
}


interface TextPoolProps {
  id: string;
  label: string;
  entryLabel: string;
  helper: string;
  emptyText: string;
  values: string[];
  maxLength: number;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (values: string[]) => void;
}

/** Entries rendered at once per pool (spec 359): pools hold up to
 *  3,000 entries and rendering every textarea/tile would freeze the
 *  page. The approved shape is unchanged — same entries, count, and
 *  buttons — with a Show more button revealing the next window. */
const POOL_RENDER_WINDOW = 50;
const IMAGE_RENDER_WINDOW = 60;

/** One random-text pool (caption starts or first comments), matching
 *  the image pool's count/helper/empty-state shape in the mockup. */
function TextPool({
  id,
  label,
  entryLabel,
  helper,
  emptyText,
  values,
  maxLength,
  disabled,
  testIdPrefix,
  onChange,
}: Readonly<TextPoolProps>) {
  const full = values.length >= POSTING_POOL_MAX;
  const [visibleCount, setVisibleCount] = React.useState(POOL_RENDER_WINDOW);
  const visibleValues = values.slice(0, visibleCount);
  return (
    <div data-testid={testIdPrefix} className={disabled ? 'opacity-50' : undefined}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span id={`${id}-label`} className="font-semibold text-ink">
          {label}
        </span>
        <span className="text-metadata text-ink-sub">
          {values.length === 1
            ? '1 text'
            : `${values.length.toLocaleString('en-US')} texts`}
        </span>
      </div>
      <p className="mt-1 text-body text-ink-sub">{helper}</p>
      {values.length === 0 ? (
        <div className="mt-3 rounded-md border border-dashed border-line px-4 py-6 text-center text-body text-ink-sub">
          {emptyText}
        </div>
      ) : (
        <div
          role="group"
          aria-labelledby={`${id}-label`}
          className="mt-3 flex flex-col gap-3"
        >
          {visibleValues.map((value, index) => (
            <div key={index} className="relative">
              <Textarea
                value={value}
                rows={3}
                maxLength={maxLength}
                aria-label={`${entryLabel} ${index + 1}`}
                data-testid={`${testIdPrefix}-input-${index}`}
                disabled={disabled}
                className="pr-10"
                onChange={(event) => {
                  const next = [...values];
                  next[index] = event.target.value;
                  onChange(next);
                }}
              />
              <button
                type="button"
                aria-label={`Remove ${entryLabel.toLowerCase()} ${index + 1}`}
                data-testid={`${testIdPrefix}-remove-${index}`}
                disabled={disabled}
                onClick={() => onChange(values.filter((_, i) => i !== index))}
                className="absolute right-2 top-2 grid size-6 place-items-center rounded-full border border-line bg-panel text-ink hover:bg-line focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link disabled:pointer-events-none"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
              <div className="mt-1 flex justify-end">
                <span className="text-metadata text-ink-sub">
                  {`${value.length}/${maxLength}`}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          variant="outline"
          data-testid={`${testIdPrefix}-add`}
          disabled={disabled || full}
          onClick={() => {
            // The new entry lands at the end — reveal it.
            setVisibleCount(values.length + 1);
            onChange([...values, '']);
          }}
          className="max-sm:flex-1"
        >
          <PlusIcon aria-hidden="true" />
          Add another
        </Button>
        {visibleValues.length < values.length ? (
          <>
            <Button
              type="button"
              variant="outline"
              data-testid={`${testIdPrefix}-show-more`}
              disabled={disabled}
              onClick={() =>
                setVisibleCount((count) => count + POOL_RENDER_WINDOW)
              }
              className="max-sm:flex-1"
            >
              Show more
            </Button>
            <span className="text-metadata text-ink-sub">
              {`Showing ${visibleValues.length.toLocaleString('en-US')} of ${values.length.toLocaleString('en-US')}`}
            </span>
          </>
        ) : null}
      </div>
      {full ? (
        <p className="mt-2 text-metadata text-ink-sub">
          {`The pool is full (${POSTING_POOL_MAX.toLocaleString('en-US')} texts). Remove one to add another.`}
        </p>
      ) : null}
    </div>
  );
}

function PostingSettingsForm({
  subdomain,
  workspaceName,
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
  const firstCommentEnabled = form.watch('firstCommentEnabled');
  const captionStartTexts = form.watch('captionStartTexts');
  const firstCommentTexts = form.watch('firstCommentTexts');
  const firstCommentImages = form.watch('firstCommentImages');
  const [pickerTab, setPickerTab] = React.useState<'library' | 'device' | null>(
    null
  );

  const poolFull = firstCommentImages.length >= POSTING_POOL_MAX;
  const [visibleImages, setVisibleImages] =
    React.useState(IMAGE_RENDER_WINDOW);
  const poolDisabled = !firstCommentEnabled || isSaving;

  const addImages = (media: ComposerMedia[]) => {
    const images = media.filter((item) => item.mediaType === 'image');
    if (images.length < media.length) {
      toast.error('Only images can be added to the comment images.');
    }
    const current = form.getValues('firstCommentImages');
    const known = new Set(current.map((image) => image.mediaItemId));
    const additions: FirstCommentImage[] = images
      .filter((item) => !known.has(item.id))
      .map((item) => ({
        mediaItemId: item.id,
        url: item.url,
        thumbnailUrl: item.thumbnailUrl,
      }));
    const next = [...current, ...additions].slice(0, POSTING_POOL_MAX);
    if (current.length + additions.length > POSTING_POOL_MAX) {
      const notAdded =
        current.length + additions.length - POSTING_POOL_MAX;
      toast.error(
        `The comment images pool holds at most ${POSTING_POOL_MAX.toLocaleString('en-US')} images. ${notAdded.toLocaleString('en-US')} selected ${notAdded === 1 ? 'image was' : 'images were'} not added.`
      );
    }
    form.setValue('firstCommentImages', next, { shouldDirty: true });
    onClearServerError();
  };

  const removeImage = (mediaItemId: string) => {
    form.setValue(
      'firstCommentImages',
      form
        .getValues('firstCommentImages')
        .filter((image) => image.mediaItemId !== mediaItemId),
      { shouldDirty: true }
    );
    onClearServerError();
  };

  const handleValidSubmit = async (values: PostingDefaults) => {
    const saved = await onSave(values);
    if (!saved) return; // Failure is already surfaced as `serverError`;
    // the typed text stays — a failed save never clears the input,
    // so the form is NOT reset here.
    setSubmitAttempted(false);
    form.reset(values);
  };

  const poolError = (error: unknown): string | undefined => {
    if (!error || typeof error !== 'object') return undefined;
    if ('message' in error && typeof error.message === 'string') {
      return error.message;
    }
    for (const value of Object.values(error)) {
      const message = poolError(value);
      if (message) return message;
    }
    return undefined;
  };
  const captionStartError = poolError(
    form.formState.errors.captionStartTexts,
  );
  const firstCommentError = poolError(
    form.formState.errors.firstCommentTexts,
  );
  const summaryEntries: FormErrorSummaryEntry[] = [];
  if (submitAttempted && captionStartError) {
    summaryEntries.push({ fieldId: CAPTION_START_FIELD_ID, message: captionStartError });
  }
  if (submitAttempted && firstCommentError) {
    summaryEntries.push({ fieldId: FIRST_COMMENT_FIELD_ID, message: firstCommentError });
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
          // Blank entries are editing placeholders, not saved texts.
          form.setValue(
            'captionStartTexts',
            form
              .getValues('captionStartTexts')
              .filter((text) => text.trim().length > 0),
          );
          form.setValue(
            'firstCommentTexts',
            form
              .getValues('firstCommentTexts')
              .filter((text) => text.trim().length > 0),
          );
          void form.handleSubmit(handleValidSubmit)(event);
        }}
        className="flex w-full max-w-2xl flex-col gap-4"
      >
        <FormErrorSummary errors={summaryEntries} />

        <div>
          <h2 className="text-lg font-bold text-ink">Posting settings</h2>
          <p className="mt-0.5 text-body text-ink-sub">
            These settings apply to the{' '}
            <span className="font-bold text-link">{workspaceName}</span>{' '}
            workspace only.
          </p>
        </div>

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
          <div id={CAPTION_START_FIELD_ID}>
            <TextPool
              id="posting-caption-texts"
              label="Caption texts"
              entryLabel="Caption text"
              helper="One caption start is picked at random for each reel."
              emptyText="No caption texts. Add one to start reel captions."
              values={captionStartTexts}
              maxLength={CAPTION_START_MAX_LENGTH}
              disabled={!captionStartEnabled || isSaving}
              testIdPrefix="posting-caption-texts"
              onChange={(values) => {
                form.setValue('captionStartTexts', values, {
                  shouldDirty: true,
                  shouldValidate: submitAttempted,
                });
                onClearServerError();
              }}
            />
          </div>
        </section>

        <section
          data-testid="posting-first-comment-card"
          aria-labelledby="posting-first-comment-heading"
          className="flex flex-col gap-4 rounded-md border border-line bg-panel p-6 shadow-card"
        >
          <div className="flex items-center justify-between gap-4">
            <h2
              id="posting-first-comment-heading"
              className="text-lg font-semibold text-ink"
            >
              First comment — all posts
            </h2>
            <FormField
              control={form.control}
              name="firstCommentEnabled"
              render={({ field }) => (
                <Switch
                  checked={field.value}
                  onCheckedChange={(checked) => {
                    field.onChange(checked);
                    onClearServerError();
                  }}
                  aria-label="First comment"
                  data-testid="posting-first-comment-toggle"
                  disabled={isSaving}
                />
              )}
            />
          </div>
          <div id={FIRST_COMMENT_FIELD_ID}>
            <TextPool
              id="posting-comment-texts"
              label="Comment texts"
              entryLabel="Comment text"
              helper="One comment is picked at random for each post."
              emptyText="No comment texts. Add one to post a first comment."
              values={firstCommentTexts}
              maxLength={FIRST_COMMENT_MAX_LENGTH}
              disabled={!firstCommentEnabled || isSaving}
              testIdPrefix="posting-comment-texts"
              onChange={(values) => {
                form.setValue('firstCommentTexts', values, {
                  shouldDirty: true,
                  shouldValidate: submitAttempted,
                });
                onClearServerError();
              }}
            />
          </div>

          <div
            data-testid="posting-comment-images"
            className={poolDisabled ? 'opacity-50' : undefined}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span id="posting-comment-images-label" className="font-semibold text-ink">
                Comment images
              </span>
              <span className="text-metadata text-ink-sub">
                {firstCommentImages.length === 1
                  ? '1 image selected'
                  : `${firstCommentImages.length.toLocaleString('en-US')} images selected`}
              </span>
            </div>
            <p className="mt-1 text-body text-ink-sub">
              One image is picked at random for each post.
            </p>
            {firstCommentImages.length === 0 ? (
              <div className="mt-3 rounded-md border border-dashed border-line px-4 py-6 text-center text-body text-ink-sub">
                No images selected. The comment posts as text only.
              </div>
            ) : (
              <div
                role="group"
                aria-labelledby="posting-comment-images-label"
                className="mt-3 grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-6"
              >
                {firstCommentImages
                  .slice(0, visibleImages)
                  .map((image, index) => (
                  <div
                    key={image.mediaItemId}
                    className="relative aspect-square overflow-hidden rounded-md border border-line"
                  >
                    {/* Library thumbnail snapshot, unoptimized like the
                        media grid tiles. */}
                    <Image
                      src={image.thumbnailUrl ?? image.url}
                      alt=""
                      width={192}
                      height={192}
                      unoptimized
                      className="h-full w-full object-cover"
                    />
                    <button
                      type="button"
                      aria-label={`Remove image ${index + 1}`}
                      data-testid="posting-comment-image-remove"
                      disabled={poolDisabled}
                      onClick={() => removeImage(image.mediaItemId)}
                      className="absolute right-1.5 top-1.5 grid size-6 place-items-center rounded-full bg-black/65 text-white hover:bg-black/85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link disabled:pointer-events-none"
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                  ))}
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2.5">
              <Button
                type="button"
                variant="outline"
                data-testid="posting-comment-images-library"
                disabled={poolDisabled || poolFull}
                onClick={() => setPickerTab('library')}
                className="max-sm:flex-1"
              >
                <ImageIcon aria-hidden="true" />
                Add from Media Library
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="posting-comment-images-upload"
                disabled={poolDisabled || poolFull}
                onClick={() => setPickerTab('device')}
                className="max-sm:flex-1"
              >
                <UploadIcon aria-hidden="true" />
                Upload
              </Button>
              {visibleImages < firstCommentImages.length ? (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="posting-comment-images-show-more"
                    disabled={poolDisabled}
                    onClick={() =>
                      setVisibleImages(
                        (count) => count + IMAGE_RENDER_WINDOW
                      )
                    }
                    className="max-sm:flex-1"
                  >
                    Show more
                  </Button>
                  <span className="text-metadata text-ink-sub">
                    {`Showing ${Math.min(visibleImages, firstCommentImages.length).toLocaleString('en-US')} of ${firstCommentImages.length.toLocaleString('en-US')}`}
                  </span>
                </>
              ) : null}
            </div>
            {poolFull ? (
              <p className="mt-2 text-metadata text-ink-sub">
                {`The pool is full (${POSTING_POOL_MAX.toLocaleString('en-US')} images). Remove one to add another.`}
              </p>
            ) : null}
          </div>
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

      {pickerTab !== null ? (
        <React.Suspense fallback={null}>
          <MediaLibraryPicker
            open
            onOpenChange={(open) => {
              if (!open) setPickerTab(null);
            }}
            subdomain={subdomain}
            pageName={workspaceName}
            mode="multi"
            initialTab={pickerTab}
            onSingleAttach={(media) => addImages([media])}
            onMultiAttach={(media) => addImages(media)}
          />
        </React.Suspense>
      ) : null}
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
   * Defaults to all-off — the blank-start value.
   */
  initialSettings?: PostingSettingsResponse | undefined;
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
      toast.success(`Posting settings saved for ${data.workspaceName}.`);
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
      subdomain={subdomain}
      workspaceName={postingQuery.data.workspaceName}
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
  initialSettings,
}: Readonly<PostingSettingsViewProps>) {
  const [settings, setSettings] = React.useState<PostingSettingsResponse>(
    initialSettings ?? { ...POSTING_DEFAULTS_OFF, workspaceName: subdomain }
  );
  const [isSaving, setIsSaving] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);

  return (
    <PostingSettingsForm
      subdomain={subdomain}
      workspaceName={settings.workspaceName}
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
          toast.success(`Posting settings saved for ${data.workspaceName}.`);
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
