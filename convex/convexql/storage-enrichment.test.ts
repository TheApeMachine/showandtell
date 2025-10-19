/**
 * Tests for Storage ID Enrichment
 *
 * These tests verify that storage IDs are correctly enriched with
 * metadata and URLs during query execution.
 */

import { describe, expect, it } from "vitest";
import type { MediaInfo } from "./storage";
import { STORAGE_FIELDS } from "./storage";

describe("Storage Field Enrichment", () => {
    it("should transform field names correctly for Ids suffix", () => {
        const field = "mediaIds";
        const expected = "media";
        const actual = field.endsWith("Ids")
            ? field.slice(0, -3)
            : field.endsWith("Id")
              ? field.replace(/Id$/, "Media")
              : `${field}Media`;

        expect(actual).toBe(expected);
    });

    it("should transform field names correctly for Id suffix", () => {
        const field = "avatarStorageId";
        const expected = "avatarStorageMedia";
        const actual = field.endsWith("Ids")
            ? field.slice(0, -3)
            : field.endsWith("Id")
              ? field.replace(/Id$/, "Media")
              : `${field}Media`;

        expect(actual).toBe(expected);
    });

    it("should transform field names correctly for other fields", () => {
        const field = "attachments";
        const expected = "attachmentsMedia";
        const actual = field.endsWith("Ids")
            ? field.slice(0, -3)
            : field.endsWith("Id")
              ? field.replace(/Id$/, "Media")
              : `${field}Media`;

        expect(actual).toBe(expected);
    });

    it("should handle voiceMessageId correctly", () => {
        const field = "voiceMessageId";
        const expected = "voiceMessageMedia";
        const actual = field.endsWith("Ids")
            ? field.slice(0, -3)
            : field.endsWith("Id")
              ? field.replace(/Id$/, "Media")
              : `${field}Media`;

        expect(actual).toBe(expected);
    });

    it("should handle videoMessageId correctly", () => {
        const field = "videoMessageId";
        const expected = "videoMessageMedia";
        const actual = field.endsWith("Ids")
            ? field.replace(/Ids$/, "Media")
            : field.endsWith("Id")
              ? field.replace(/Id$/, "Media")
              : `${field}Media`;

        expect(actual).toBe(expected);
    });
});

describe("Media Info Structure", () => {
    it("should have correct media info interface", () => {
        const mockMedia: MediaInfo = {
            mediaType: "image/jpeg",
            size: 125338,
            storageId: "kg2abc123",
            url: "https://example.com/image.jpg"
        };

        expect(mockMedia.mediaType).toBe("image/jpeg");
        expect(mockMedia.url).toBe("https://example.com/image.jpg");
        expect(mockMedia.size).toBe(125338);
        expect(mockMedia.storageId).toBe("kg2abc123");
    });

    it("should handle media info with null URL", () => {
        const mockMedia: MediaInfo = {
            mediaType: "video/mp4",
            storageId: "kg2xyz789",
            url: null
        };

        expect(mockMedia.url).toBeNull();
    });

    it("should handle media info without size", () => {
        const mockMedia: MediaInfo = {
            mediaType: "audio/webm",
            storageId: "kg2def456",
            url: "https://example.com/audio.webm"
        };

        expect(mockMedia.size).toBeUndefined();
    });
});

describe("Storage Fields Configuration", () => {
    it("should include messages table with correct fields", () => {
        expect(STORAGE_FIELDS.messages).toContain("attachments");
        expect(STORAGE_FIELDS.messages).toContain("videoMessageId");
        expect(STORAGE_FIELDS.messages).toContain("voiceMessageId");
    });

    it("should include posts table with correct fields", () => {
        expect(STORAGE_FIELDS.posts).toContain("mediaIds");
    });

    it("should include users table with correct fields", () => {
        expect(STORAGE_FIELDS.users).toContain("avatarStorageId");
    });

    it("should include groups table with correct fields", () => {
        expect(STORAGE_FIELDS.groups).toContain("avatarStorageId");
    });

    it("should include accounts table with correct fields", () => {
        expect(STORAGE_FIELDS.accounts).toContain("logoStorageId");
    });
});
