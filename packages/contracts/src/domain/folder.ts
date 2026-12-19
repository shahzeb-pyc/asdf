import { z } from 'zod';

export const FolderResponseSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  parentId: z.string().uuid().nullable().default(null),
  name: z.string().min(1).max(100),
  itemCount: z.number().int().min(0),
  subfolderCount: z.number().int().min(0).default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const MediaFolderSchema = FolderResponseSchema;

export type FolderResponse = z.infer<typeof FolderResponseSchema>;
export type MediaFolder = FolderResponse;

/**
 * Children-only folder listing (spec 351): `GET …/media/folders`
 * returns one level of the tree — the children of `parentId`, or the
 * root level when `parentId` is absent — never the whole tree. The
 * whole-tree response it replaces transferred every folder a user
 * owns (8,785 folders / ~2.5 MB for the largest library) to render
 * the handful of cards on screen.
 */
export const FolderChildrenQuerySchema = z.object({
  parentId: z.string().uuid().optional(),
});

export type FolderChildrenQuery = z.infer<typeof FolderChildrenQuerySchema>;

export const FolderChildrenResponseSchema = z.object({
  folders: z.array(FolderResponseSchema),
  /** The level these folders belong to; null is the library root. */
  parentId: z.string().uuid().nullable(),
  unorganizedCount: z.number().int().nonnegative(),
});

export type FolderChildrenResponse = z.infer<
  typeof FolderChildrenResponseSchema
>;

/**
 * Folder ancestry (spec 351): breadcrumbs and "in <path>" labels
 * resolve through `POST …/media/folders/paths` — one chain per
 * asked folder, root first, the folder itself last — instead of
 * walking a whole-tree payload held in memory. A folder the caller
 * does not own (or that no longer exists) answers an empty path.
 */
export const FolderPathEntrySchema = z.object({
  id: z.string().uuid(),
  parentId: z.string().uuid().nullable(),
  name: z.string().min(1),
});

export type FolderPathEntry = z.infer<typeof FolderPathEntrySchema>;

/** One list page of search results labels at most this many folders. */
export const MAX_FOLDER_PATH_LOOKUPS = 500;

export const FolderPathsRequestSchema = z.object({
  folderIds: z
    .array(z.string().uuid())
    .min(1)
    .max(MAX_FOLDER_PATH_LOOKUPS),
});

export type FolderPathsRequest = z.infer<typeof FolderPathsRequestSchema>;

export const FolderPathsResponseSchema = z.object({
  paths: z.array(
    z.object({
      folderId: z.string().uuid(),
      path: z.array(FolderPathEntrySchema),
    })
  ),
});

export type FolderPathsResponse = z.infer<typeof FolderPathsResponseSchema>;

/**
 * Subtree impact for the delete-folder confirmation (spec 351):
 * exact recursive counts from the server, fetched when the dialog
 * opens instead of computed from a whole-tree payload.
 */
export const FolderImpactResponseSchema = z.object({
  folderId: z.string().uuid(),
  subfolderCount: z.number().int().min(0),
  totalMediaCount: z.number().int().min(0),
});

export type FolderImpactResponse = z.infer<
  typeof FolderImpactResponseSchema
>;

export const CreateFolderRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  parentId: z.string().uuid().nullable().optional(),
});

export type CreateFolderRequest = z.infer<typeof CreateFolderRequestSchema>;

export const UpdateFolderRequestSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  parentId: z.string().uuid().nullable().optional(),
});

export type UpdateFolderRequest = z.infer<typeof UpdateFolderRequestSchema>;

export const DeleteFolderResponseSchema = z.object({
  success: z.literal(true),
  deletedFolderId: z.string().uuid(),
  deletedSubfoldersCount: z.number().int().min(0),
  deletedItemsCount: z.number().int().min(0),
});

export type DeleteFolderResponse = z.infer<typeof DeleteFolderResponseSchema>;
