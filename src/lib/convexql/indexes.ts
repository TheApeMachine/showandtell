import type { TableNames } from "convex/_generated/dataModel";
import schema from "../../../convex/schema";
import { extractSimpleConditions } from "./optimize";
import type { QueryPlan, RequestCache } from "./types";

/**
 * listIndexDefs returns all index definitions for a table.
 * Memoized per request to avoid repeated schema traversals.
 *
 * @param table - The table to list index definitions for.
 * @param cache - Request cache for memoization.
 * @returns An array of index definitions.
 */
export const listIndexDefs = (
    table: TableNames,
    cache?: RequestCache
): { name: string; fields: string[] }[] => {
    if (cache) {
        const cached = cache.indexDefs.get(table);
        if (cached) {
            return cached;
        }
    }

    const tableDefinition = schema.tables[table];
    const defs =
        // @ts-expect-error - accessing internal indexes for development purposes
        tableDefinition.indexes?.map(
            (index: { fields: string[]; indexDescriptor: string }) => ({
                fields: index.fields,
                name: index.indexDescriptor
            })
        ) || [];

    if (cache) {
        cache.indexDefs.set(table, defs);
    }

    return defs;
};

export const scoreIndex = (
    idx: { name: string; fields: string[] },
    plan: QueryPlan
): { score: number; eqPrefix: number; hasRange: boolean; orderOk: boolean } => {
    let eqPrefix = 0;
    let hasRange = false;
    const baseAlias = plan.from.alias;

    // If we have a where condition, extract simple conditions for index matching
    // Only consider conditions for the base table (indexed table)
    if (plan.where) {
        const simple = extractSimpleConditions(plan.where).filter(
            (c) => c.field.alias === baseAlias
        );

        // Map field → ops for quick lookup (order-independent)
        const byField = new Map<string, { eq?: boolean; hasRange?: boolean }>();
        for (const c of simple) {
            const entry = byField.get(c.field.field) || {};
            if (c.op === "eq") entry.eq = true;
            if (
                c.op === "gt" ||
                c.op === "gte" ||
                c.op === "lt" ||
                c.op === "lte"
            ) {
                entry.hasRange = true;
            }
            byField.set(c.field.field, entry);
        }

        // Walk index fields in order
        for (const f of idx.fields) {
            const entry = byField.get(f);
            if (!entry) break;
            if (entry.eq) {
                eqPrefix++;
                continue;
            }
            if (entry.hasRange) {
                hasRange = true;
                break; // range stops further fields
            }
            break;
        }
    }

    // Check if ordering is compatible
    let orderOk = true;
    let orderBonus = 0;

    if (plan.orderBy) {
        const orderField = plan.orderBy.field.field;
        const orderAlias = plan.orderBy.field.alias;

        // Only consider order if it's on the base alias
        if (orderAlias === baseAlias && orderField !== "_creationTime") {
            const orderFieldPos = idx.fields.indexOf(orderField);

            if (orderFieldPos === -1) {
                orderOk = false;
            } else if (orderFieldPos <= eqPrefix) {
                // Only allow ordering when all preceding keys are fixed
                orderOk = true;
                orderBonus = 5;
            } else {
                orderOk = false;
            }
        }
    }

    // Base score: 3 per eq prefix, +1 for usable range, +order bonus
    const score = eqPrefix * 3 + (hasRange ? 1 : 0) + orderBonus;

    return { eqPrefix, hasRange, orderOk, score };
};

/**
 * autoChooseIndex selects the best index for the query plan.
 *
 * @param plan - The query plan to choose an index for.
 * @param cache - Request cache for memoization.
 * @returns The best index or undefined if no suitable index is found.
 */
export const autoChooseIndex = (
    plan: QueryPlan,
    cache?: RequestCache
): { name: string; fields: string[] } | undefined => {
    const indexes = listIndexDefs(plan.from.table, cache);

    if (!indexes.length) {
        return undefined;
    }

    const candidates = indexes
        .map((idx) => ({ idx, ...scoreIndex(idx, plan) }))
        // If ordering by a non-system field, only keep order-compatible indexes
        .filter((c) => {
            if (!plan.orderBy) return true;
            const orderField = plan.orderBy.field.field;
            const orderAlias = plan.orderBy.field.alias;
            // Only enforce order compatibility for base alias fields
            return orderAlias !== plan.from.alias ||
                orderField === "_creationTime"
                ? true
                : c.orderOk;
        })
        .sort((a, b) => {
            // Primary: score
            if (b.score !== a.score) return b.score - a.score;
            // Secondary: equality prefix length
            if (b.eqPrefix !== a.eqPrefix) return b.eqPrefix - a.eqPrefix;
            // Tertiary: prefer narrower indexes
            return a.idx.fields.length - b.idx.fields.length;
        });

    const best = candidates[0];

    if (!best) {
        return undefined;
    }

    // Avoid picking an index that consumes nothing if no ordering is required
    if (!plan.orderBy && best.eqPrefix === 0 && !best.hasRange) {
        return undefined;
    }

    return best.idx;
};
