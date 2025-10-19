/**
 * Storage ID Enrichment for ConvexQL
 *
 * This module handles automatic enrichment of storage IDs with metadata and URLs.
 * When queries return documents with storage ID fields, this module automatically
 * fetches file metadata and generates accessible URLs.
 */

import type { GenericId } from "convex/values";
import { asyncMap } from "convex-helpers";
import type { QueryCtx } from "../_generated/server";

/**
 * Configuration map for fields that contain storage IDs
 * Maps table names to field names that store file storage IDs
 *
 * To add support for new tables/fields, simply add entries here:
 * @example
 * const STORAGE_FIELDS: Record<string, string[]> = {
 *   documents: ["fileStorageId", "thumbnailId"],
 *   products: ["imageIds", "brochureId"],
 * };
 */
export const STORAGE_FIELDS: Record<string, string[]> = {
    accounts: ["logoStorageId"],
    groups: ["avatarStorageId"],
    measurements: ["coverImageId"],
    media: ["storageId"],
    messages: ["attachments", "videoMessageId", "voiceMessageId"],
    posts: ["mediaIds"],
    users: ["avatarStorageId"]
    // Add more tables and fields as needed
};

/**
 * Media info structure for enriched storage IDs
 * This is the format returned when storage IDs are enriched
 */
export interface MediaInfo {
    mediaType: string;
    size?: number;
    storageId: string;
    url: string | null;
}

/**
 * Enrich a single storage ID with metadata and URL
 *
 * Fetches file metadata from the _storage system table and generates
 * a URL for accessing the file.
 *
 * @param ctx - Query context with database and storage access
 * @param storageId - The storage ID to enrich
 * @returns MediaInfo object or null if the storage ID is invalid
 */
const enrichStorageId = async (
    ctx: QueryCtx,
    storageId: GenericId<"_storage">
): Promise<MediaInfo | null> => {
    try {
        // Fetch metadata from _storage system table
        const metadata = await ctx.db.system.get(storageId);
        if (!metadata) {
            return null;
        }

        // Generate URL for the file
        const url = await ctx.storage.getUrl(storageId);

        return {
            mediaType: metadata.contentType || "application/octet-stream",
            size: metadata.size,
            storageId: storageId as string,
            url
        };
    } catch (error) {
        console.error("Error enriching storage ID:", error);
        return null;
    }
};

/**
 * Generate the enriched media field name from an original field name
 *
 * Naming convention:
 * - Field ending in "Ids" → Remove "Ids" (mediaIds → media)
 * - Field ending in "Id" → Replace "Id" with "Media" (avatarStorageId → avatarStorageMedia)
 * - Other fields → Append "Media" (attachments → attachmentsMedia)
 *
 * @param field - Original field name
 * @returns Enriched field name
 */
const getMediaFieldName = (field: string): string => {
    if (field.endsWith("Ids")) {
        return field.slice(0, -3); // Remove "Ids" suffix
    }
    if (field.endsWith("Id")) {
        return field.replace(/Id$/, "Media");
    }
    return `${field}Media`;
};

/**
 * Process storage fields in a document and enrich them with metadata and URLs
 *
 * This function:
 * 1. Checks if the table has configured storage fields
 * 2. For each storage field in the document:
 *    - If it's an array of storage IDs, enriches each one
 *    - If it's a single storage ID, enriches it
 * 3. Adds the enriched data as new fields with "Media" suffix
 *
 * @param ctx - Query context with database and storage access
 * @param doc - Document to enrich
 * @param table - Table name (used to lookup storage field configuration)
 * @returns Document with enriched media fields added
 */
export const enrichStorageFields = async (
    ctx: QueryCtx,
    doc: Record<string, unknown>,
    table: string
): Promise<Record<string, unknown>> => {
    const enrichedDoc = { ...doc };
    const storageFields = STORAGE_FIELDS[table];

    if (!storageFields) {
        return enrichedDoc;
    }

    // Process each storage field in the document
    for (const field of storageFields) {
        const value = doc[field];

        if (!value) {
            continue;
        }

        // Handle array of storage IDs
        if (Array.isArray(value)) {
            const enrichedMedia = await asyncMap(value, async (id) => {
                if (typeof id === "string") {
                    return await enrichStorageId(
                        ctx,
                        id as GenericId<"_storage">
                    );
                }
                return null;
            });

            const mediaFieldName = getMediaFieldName(field);

            enrichedDoc[mediaFieldName] = enrichedMedia.filter(
                (m): m is MediaInfo => m !== null
            );
        }
        // Handle single storage ID
        else if (typeof value === "string") {
            const enrichedMedia = await enrichStorageId(
                ctx,
                value as GenericId<"_storage">
            );

            if (enrichedMedia) {
                const mediaFieldName = getMediaFieldName(field);
                enrichedDoc[mediaFieldName] = enrichedMedia;
            }
        }
    }

    return enrichedDoc;
};
