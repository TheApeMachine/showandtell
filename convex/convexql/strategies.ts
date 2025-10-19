import type { DataModel, Doc, TableNames } from "convex/_generated/dataModel";
import type {
    IndexNames,
    NamedTableInfo,
    PaginationResult
} from "convex/server";
import type { GenericId, Value } from "convex/values";
import { asyncMap } from "convex-helpers";
import { paginator } from "convex-helpers/server/pagination";
import type { QueryCtx } from "../_generated/server";
import schema from "../schema";
import {
    evaluateCondition,
    executeSelection,
    executeWhere,
    fetchPageWithJoinFilter,
    splitWhereByAlias
} from "./conditions";
import { executeJoins } from "./joins";
import {
    extractJoinedForeignKeyEqValue,
    extractJoinedIdEqValue,
    extractOrFanout
} from "./optimize";
import { enrichStorageFields } from "./storage";
import { createTelemetry, updateReadLimitStatus } from "./telemetry";
import type {
    Condition,
    LimitedResult,
    PaginatedResult,
    QueryPlan,
    RequestCache,
    SimpleCondition
} from "./types";

export const executeGetById = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();
    telemetry.fastPath = "id_eq";
    telemetry.dbGetCalls++;
    updateReadLimitStatus(telemetry);

    // Check read limit before proceeding
    if (telemetry.dbGetCalls >= 3000) {
        throw new Error(
            `Read limit exceeded: ${telemetry.dbGetCalls} reads. Consider using smaller page sizes or more selective queries.`
        );
    }

    const doc = await ctx.db.get(
        (plan.where as SimpleCondition).value as GenericId<TableNames>
    );
    let result: PaginationResult<Doc<TableNames>> = {
        continueCursor: null,
        isDone: true,
        page: doc ? [doc] : []
    };

    // Apply joins
    if (doc && plan.joins?.length) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }

    // Apply selection
    if (plan.select) {
        result = executeSelection(result, plan);
    }

    // Enrich storage fields
    const enrichedDocs = await asyncMap(result.page, async (doc) => {
        return await enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        );
    });

    telemetry.resultCount = enrichedDocs.length;

    if (isLimitQuery) {
        if (plan.limit === 1) {
            return Object.assign(enrichedDocs[0] || {}, {
                telemetry
            }) as LimitedResult;
        }
        return Object.assign(enrichedDocs as Doc<TableNames>[], {
            telemetry
        }) as LimitedResult;
    }

    return {
        ...result,
        page: enrichedDocs as Doc<TableNames>[],
        telemetry
    };
};

export const executeOrFanout = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    },
    paginationOpts?: { cursor: string | null; numItems: number }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();
    telemetry.fastPath = "or_fanout";

    const indexFields = plan.index?.fields
        ? Array.isArray(plan.index.fields)
            ? plan.index.fields
            : [plan.index.fields]
        : ["_creationTime"];
    const firstIndexField = indexFields[0];
    const orValues = extractOrFanout(
        plan.where,
        plan.from.alias,
        firstIndexField,
        plan.config?.maxOrFanout ?? 8
    );

    telemetry.warnings.push(`OR fan-out with ${orValues.length} values`);

    // Execute multiple tight scans and union results
    const results = await Promise.all(
        orValues.map(async (value) => {
            const singleQuery = paginator(ctx.db, schema)
                .query(plan.from.table)
                .withIndex(plan.index?.name, (q) => {
                    interface IndexRangeOps {
                        eq: (field: string, value: Value) => typeof q;
                    }
                    const ops: IndexRangeOps = q as unknown as IndexRangeOps;
                    return ops.eq(firstIndexField, value);
                })
                .order(plan.orderBy?.direction || "asc");

            // Pull generously; we'll sort/trim after merge
            return await singleQuery.paginate({
                cursor: null,
                numItems: (plan.limit ?? 10) * 3
            });
        })
    );

    // Dedupe and merge (by _id)
    const seen = new Set<string>();
    const merged: Doc<TableNames>[] = [];

    for (const r of results) {
        for (const doc of r.page) {
            if (!seen.has(doc._id)) {
                seen.add(doc._id);
                merged.push(doc);
            }
        }
    }

    // Global sort (orderBy or default)
    const dir = plan.orderBy?.direction || "asc";
    const orderField = plan.orderBy?.field.field || "_creationTime";
    merged.sort((a, b) => {
        const av = (a as Record<string, unknown>)[orderField];
        const bv = (b as Record<string, unknown>)[orderField];
        if (av === bv) {
            return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
        }
        if (av === undefined) return 1;
        if (bv === undefined) return -1;
        // Rely on JS comparison for numbers/dates/strings
        const comparison = (av as never) < (bv as never) ? -1 : 1;
        return comparison * (dir === "asc" ? 1 : -1);
    });

    // Handle cursor and pagination
    let start = 0;
    if (!isLimitQuery && paginationOpts?.cursor) {
        try {
            const cursor = JSON.parse(paginationOpts.cursor);
            if (cursor.offset) {
                start = cursor.offset;
            }
        } catch {
            // Ignore invalid cursor
        }
    }
    const numItems = plan.limit ?? paginationOpts?.numItems ?? 10;
    const page = merged.slice(start, start + numItems);
    const hasMore = start + numItems < merged.length;

    // Check if all individual queries are complete
    const allBranchesDone = results.every((r) => r.isDone);

    const isDone = allBranchesDone && !hasMore;

    const nextCursor = isDone
        ? null
        : JSON.stringify({ offset: start + page.length });

    let result: PaginationResult<Doc<TableNames>> = {
        continueCursor: nextCursor,
        isDone,
        page
    };

    // Join and select
    if (plan.joins?.length) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }

    if (plan.select) {
        result = executeSelection(result, plan);
    }

    // Enrich storage fields
    const enrichedPage = await asyncMap(result.page, async (doc) => {
        return await enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        );
    });

    telemetry.resultCount = enrichedPage.length;

    if (isLimitQuery) {
        if (plan.limit === 1) {
            return Object.assign(enrichedPage[0] || {}, {
                telemetry
            }) as LimitedResult;
        }
        return Object.assign(enrichedPage as Doc<TableNames>[], {
            telemetry
        }) as LimitedResult;
    }

    return {
        ...result,
        page: enrichedPage as Doc<TableNames>[],
        telemetry
    };
};

export const executeJoinTableOr = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();
    telemetry.fastPath = "join_table_first";

    const tableJoin = plan.joins.find((j) => j.type === "table");
    const { post: postWhere } = splitWhereByAlias(plan.where, plan.from.alias);

    type AndCondition = Extract<Condition, { type: "and" }>;
    type OrCondition = Extract<Condition, { type: "or" }>;
    const orCondition = (postWhere as AndCondition).conditions.find(
        (c): c is OrCondition => c.type === "or"
    );

    let targetIds: string[] = [];
    if (orCondition) {
        // biome-ignore lint/suspicious/noExplicitAny: Because I'm Batman.
        targetIds = orCondition.conditions.map((c) => (c as any).value);
    }

    // Query join table for all matching relationships
    const sourceForeignKey = `${plan.from.table}Id`;
    const targetForeignKey = `${tableJoin.table}Id`;
    const relationResults = await asyncMap(targetIds, async (targetId) => {
        return await ctx.db
            .query(tableJoin.joinTable)
            .withIndex(
                targetForeignKey as IndexNames<
                    NamedTableInfo<DataModel, typeof tableJoin.joinTable>
                >,
                (q) => {
                    interface IndexRangeOps {
                        eq: (field: string, value: string) => typeof q;
                    }
                    const ops: IndexRangeOps = q as unknown as IndexRangeOps;
                    return ops.eq(targetForeignKey, targetId);
                }
            )
            .collect();
    });

    // Flatten and get unique source IDs
    const allRelations = relationResults.flat();
    const sourceIds = [
        ...new Set(allRelations.map((r) => r[sourceForeignKey] as string))
    ];

    // Fetch the actual documents with read limit protection
    let docs: Doc<TableNames>[] = [];
    const batchSize = 10; // Small batch size to avoid read limits

    for (let i = 0; i < sourceIds.length; i += batchSize) {
        // Check read limit before each batch
        if (telemetry.dbGetCalls >= 2500) {
            console.warn(
                `Stopping document fetch at ${telemetry.dbGetCalls} reads`
            );
            break;
        }

        const batch = sourceIds.slice(i, i + batchSize);
        const batchDocs = await Promise.all(
            batch.map(async (id) => {
                telemetry.dbGetCalls++;
                updateReadLimitStatus(telemetry);
                return await ctx.db.get(id as GenericId<TableNames>);
            })
        );
        docs.push(...batchDocs.filter((d): d is Doc<TableNames> => d !== null));
    }

    // Apply base table conditions (preWhere)
    const { pre: preWhere } = splitWhereByAlias(plan.where, plan.from.alias);
    if (preWhere) {
        docs = docs.filter((doc) =>
            evaluateCondition(
                doc as Record<string, unknown>,
                preWhere,
                plan.from.alias
            )
        );
    }

    // Sort by orderBy field
    if (plan.orderBy) {
        const field = plan.orderBy.field.field;
        const dir = plan.orderBy.direction;
        docs.sort((a, b) => {
            const aVal = a[field];
            const bVal = b[field];
            if (aVal < bVal) return dir === "asc" ? -1 : 1;
            if (aVal > bVal) return dir === "asc" ? 1 : -1;
            return 0;
        });
    }

    // Handle cursor-based pagination
    let startIndex = 0;
    if (!isLimitQuery && plan.paginationOpts?.cursor) {
        const cursorIndex = docs.findIndex(
            (d) => d._id === plan.paginationOpts.cursor
        );
        if (cursorIndex >= 0) {
            startIndex = cursorIndex + 1;
        }
    }

    const numItems = plan.limit ?? plan.paginationOpts?.numItems ?? 10;
    // Paginate or limit
    const endIndex = startIndex + numItems;
    const page = docs.slice(startIndex, endIndex);
    const hasMore = endIndex < docs.length;
    const nextCursor = hasMore ? page[page.length - 1]?._id || null : null;

    let result: PaginationResult<Doc<TableNames>> = {
        continueCursor: nextCursor,
        isDone: !hasMore,
        page
    };

    // Execute joins
    if (plan.joins) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }

    // Apply selection
    if (plan.select) {
        result = executeSelection(result, plan);
    }

    // Enrich storage fields
    const enrichedPage = await asyncMap(result.page, async (doc) => {
        return await enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        );
    });

    telemetry.resultCount = enrichedPage.length;

    if (isLimitQuery) {
        // For limit queries, return array or single doc
        if (plan.limit === 1) {
            return Object.assign(enrichedPage[0] || {}, {
                telemetry
            }) as LimitedResult;
        }
        return Object.assign(enrichedPage as Doc<TableNames>[], {
            telemetry
        }) as LimitedResult;
    }

    return {
        ...result,
        page: enrichedPage as Doc<TableNames>[],
        telemetry
    };
};

export const executeJoinTableFirstSingle = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();
    telemetry.fastPath = "join_table_first_single";

    // Try both ID and foreign key patterns
    const joinedIdEq = extractJoinedIdEqValue(plan.where, plan.from.alias);
    const joinedForeignKeyEq = extractJoinedForeignKeyEqValue(
        plan.where,
        plan.from.alias,
        plan.joins || []
    );

    if (!joinedIdEq && !joinedForeignKeyEq) {
        throw new Error(
            "join_table_first_single strategy requires eq(joined_alias._id, value) or eq(joined_alias.foreignKey, value) condition"
        );
    }

    const targetCondition = joinedIdEq || joinedForeignKeyEq;
    const join = plan.joins?.find((j) => j.alias === targetCondition.alias);
    if (!join) {
        throw new Error(`Join not found for alias: ${targetCondition.alias}`);
    }

    const sourceForeignKey = `${plan.from.table}Id`;
    const targetForeignKey = `${join.table}Id`;

    // Determine which field to query on based on the condition type
    const queryField = joinedIdEq
        ? targetForeignKey
        : // biome-ignore lint/suspicious/noExplicitAny: Because I'm Batman.
          (targetCondition as any).field;
    const queryValue = targetCondition.value;

    // Use the field name as the index name (Convex convention)
    const indexName = queryField;

    // Track index usage in telemetry
    telemetry.indexUsed = indexName;
    telemetry.indexFields = [queryField];

    // Debug logging for index usage
    console.log(
        `[join_table_first_single] Using index "${indexName}" on field "${queryField}" for join table "${join.joinTable}"`
    );

    const relationQuery = paginator(ctx.db, schema)
        .query(join.joinTable)
        .withIndex(
            indexName as IndexNames<
                NamedTableInfo<DataModel, typeof join.joinTable>
            >,
            // biome-ignore lint/suspicious/noExplicitAny: Because I'm Batman.
            (q) => (q as any).eq(queryField, queryValue)
        )
        .order("asc");

    const relations = await relationQuery.paginate({
        cursor: plan.paginationOpts?.cursor ?? null,
        numItems: plan.limit ?? plan.paginationOpts?.numItems ?? 10
    });

    const sourceIds = [
        ...new Set(relations.page.map((r) => r[sourceForeignKey] as string))
    ];

    // Fetch the actual documents with read limit protection
    let docs: Doc<TableNames>[] = [];
    const batchSize = 10; // Small batch size to avoid read limits

    for (let i = 0; i < sourceIds.length; i += batchSize) {
        // Check read limit before each batch
        if (telemetry.dbGetCalls >= 2500) {
            console.warn(
                `Stopping document fetch at ${telemetry.dbGetCalls} reads`
            );
            break;
        }

        const batch = sourceIds.slice(i, i + batchSize);
        const batchDocs = await Promise.all(
            batch.map(async (id) => {
                telemetry.dbGetCalls++;
                updateReadLimitStatus(telemetry);
                return await ctx.db.get(id as GenericId<TableNames>);
            })
        );
        docs.push(...batchDocs.filter((d): d is Doc<TableNames> => d !== null));
    }

    const { pre: preWhere } = splitWhereByAlias(plan.where, plan.from.alias);
    if (preWhere) {
        docs = docs.filter((doc) =>
            evaluateCondition(
                doc as Record<string, unknown>,
                preWhere,
                plan.from.alias
            )
        );
    }
    if (plan.orderBy) {
        const field = plan.orderBy.field.field;
        const dir = plan.orderBy.direction;
        docs.sort((a, b) => {
            const aVal = a[field];
            const bVal = b[field];
            if (aVal < bVal) return dir === "asc" ? -1 : 1;
            if (aVal > bVal) return dir === "asc" ? 1 : -1;
            return 0;
        });
    }

    let result: PaginationResult<Doc<TableNames>> = {
        continueCursor: relations.continueCursor,
        isDone: relations.isDone,
        page: docs
    };

    if (plan.joins?.length) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }
    if (plan.select) {
        result = executeSelection(result, plan);
    }
    const enrichedPage = await asyncMap(result.page, (doc) =>
        enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        )
    );
    telemetry.resultCount = enrichedPage.length;

    if (isLimitQuery) {
        if (plan.limit === 1) {
            return {
                ...(enrichedPage[0] || {}),
                telemetry
            } as LimitedResult;
        }
        return Object.assign(enrichedPage as Doc<TableNames>[], { telemetry });
    }

    return {
        ...result,
        page: enrichedPage as Doc<TableNames>[],
        telemetry
    };
};

export const executeReverseIdEq = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();
    telemetry.fastPath = "reverse_id_eq";
    telemetry.dbGetCalls++;
    updateReadLimitStatus(telemetry);

    // Check read limit before proceeding
    if (telemetry.dbGetCalls >= 3000) {
        throw new Error(
            `Read limit exceeded: ${telemetry.dbGetCalls} reads. Consider using smaller page sizes or more selective queries.`
        );
    }

    const joinedIdEq = extractJoinedIdEqValue(plan.where, plan.from.alias);
    if (!joinedIdEq) {
        throw new Error(
            "reverse_id_eq strategy requires eq(joined_alias._id, value) condition"
        );
    }
    const join = plan.joins?.find((j) => j.alias === joinedIdEq.alias);
    if (!join) {
        throw new Error(`Join not found for alias: ${joinedIdEq.alias}`);
    }

    const joinedDoc = await ctx.db.get(
        joinedIdEq.value as GenericId<TableNames>
    );
    const baseId = joinedDoc
        ? (joinedDoc[join.foreignKey as keyof typeof joinedDoc] as
              | string
              | undefined)
        : undefined;

    if (!baseId) {
        telemetry.resultCount = 0;
        return {
            continueCursor: null,
            isDone: true,
            page: [],
            telemetry
        } as PaginatedResult;
    }

    telemetry.dbGetCalls++;
    updateReadLimitStatus(telemetry);

    // Check read limit before proceeding
    if (telemetry.dbGetCalls >= 3000) {
        throw new Error(
            `Read limit exceeded: ${telemetry.dbGetCalls} reads. Consider using smaller page sizes or more selective queries.`
        );
    }

    const doc = await ctx.db.get(baseId as GenericId<TableNames>);
    let result: PaginationResult<Doc<TableNames>> = {
        continueCursor: null,
        isDone: true,
        page: doc ? [doc] : []
    };

    if (doc && plan.joins?.length) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }
    if (plan.select) {
        result = executeSelection(result, plan);
    }

    const enrichedPage = await asyncMap(result.page, (doc) =>
        enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        )
    );

    telemetry.resultCount = enrichedPage.length;

    if (isLimitQuery) {
        if (plan.limit === 1) {
            return {
                ...(enrichedPage[0] || {}),
                telemetry
            } as LimitedResult;
        }
        return Object.assign(enrichedPage as Doc<TableNames>[], { telemetry });
    }

    return {
        ...result,
        page: enrichedPage as Doc<TableNames>[],
        telemetry
    };
};

export const executeIndexedScan = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    cache: RequestCache,
    config?: {
        maxJoinConcurrency?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const isLimitQuery = plan.limit !== undefined;
    const telemetry = createTelemetry();

    const { pre: preWhere, post: postWhere } = splitWhereByAlias(
        plan.where,
        plan.from.alias
    );

    const indexFields = plan.index?.fields
        ? Array.isArray(plan.index.fields)
            ? plan.index.fields
            : [plan.index.fields]
        : ["_creationTime"];

    const baseQuery = paginator(ctx.db, schema)
        .query(plan.from.table)
        .withIndex(plan.index?.name || "by_creation_time", (q) => {
            if (preWhere) {
                return executeWhere(
                    q,
                    { ...plan, where: preWhere },
                    indexFields
                );
            }
            return q;
        })
        .order(plan.orderBy?.direction || "asc");

    let result = await fetchPageWithJoinFilter(
        ctx,
        plan,
        baseQuery,
        plan.paginationOpts?.cursor ?? null,
        plan.limit ?? plan.paginationOpts?.numItems ?? 10,
        telemetry,
        cache,
        config,
        postWhere
    );

    if (!postWhere && plan.joins?.length) {
        result = await executeJoins(
            ctx,
            result,
            plan,
            telemetry,
            cache,
            config?.maxJoinConcurrency
        );
    }

    // Apply selection first
    if (plan.select) {
        result = executeSelection(result, plan);
    }

    // Enrich storage fields
    const enrichedPage = await asyncMap(result.page, async (doc) => {
        return await enrichStorageFields(
            ctx,
            doc as Record<string, unknown>,
            plan.from.table
        );
    });

    telemetry.resultCount = enrichedPage.length;

    if (isLimitQuery) {
        if (plan.limit === 1) {
            return Object.assign(enrichedPage[0] || {}, {
                telemetry
            }) as LimitedResult;
        }
        return Object.assign(enrichedPage as Doc<TableNames>[], {
            telemetry
        }) as LimitedResult;
    }

    return {
        ...result,
        page: enrichedPage as Doc<TableNames>[],
        telemetry
    };
};
