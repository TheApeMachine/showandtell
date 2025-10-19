import { v } from "convex/values";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import { mutation } from "../_generated/server";

// Utility: remove undefined keys so partial updates don't overwrite fields with undefined
const sanitizeUpdate = <T extends Record<string, unknown>>(obj: T) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
    return out as T;
};

// Generic validators
const upsertArgsValidator = v.object({
    // If id is present → update; else → insert
    id: v.optional(v.string()),
    table: v.string(),
    values: v.record(v.string(), v.any())
});

const updateArgsValidator = v.object({
    id: v.string(),
    table: v.string(),
    values: v.record(v.string(), v.any())
});

const createArgsValidator = v.object({
    table: v.string(),
    values: v.record(v.string(), v.any())
});

const removeArgsValidator = v.object({
    id: v.string(),
    table: v.string()
});

export const upsert = mutation({
    args: upsertArgsValidator,
    handler: async (ctx, args) => {
        const table = args.table as TableNames;
        if (args.id) {
            const sanitized = sanitizeUpdate(args.values);
            await ctx.db.patch(args.id as Id<typeof table>, sanitized);
            return args.id as Id<typeof table>;
        }
        const id = await ctx.db.insert(table, args.values as Doc<typeof table>);
        return id as Id<typeof table>;
    }
});

export const create = mutation({
    args: createArgsValidator,
    handler: async (ctx, { table, values }) => {
        const t = table as TableNames;
        const id = await ctx.db.insert(t, values as Doc<typeof t>);
        return id as Id<typeof t>;
    }
});

export const update = mutation({
    args: updateArgsValidator,
    handler: async (ctx, { table, id, values }) => {
        const t = table as TableNames;
        const sanitized = sanitizeUpdate(values);
        await ctx.db.patch(id as Id<typeof t>, sanitized);
        return id as Id<typeof t>;
    }
});

export const remove = mutation({
    args: removeArgsValidator,
    handler: async (ctx, { table, id }) => {
        const t = table as TableNames;
        await ctx.db.delete(id as Id<typeof t>);
        return id as Id<typeof t>;
    }
});
