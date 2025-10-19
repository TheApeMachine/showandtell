import type { DataModel, Doc, TableNames } from "convex/_generated/dataModel";
import type {
    GenericFieldPaths,
    IndexNames,
    NamedTableInfo,
    PaginationResult
} from "convex/server";
import type { GenericId, Value } from "convex/values";
import { asyncMap } from "convex-helpers";
import type { QueryCtx } from "../_generated/server";
import schema from "../schema";
import { usedAliases } from "./optimize";
import type { QueryTelemetry } from "./telemetry";
import { updateReadLimitStatus } from "./telemetry";
import type { Condition, Join, JoinBuilder, QueryPlan } from "./types";

/**
 * Concurrency-limited parallel execution helper
 */
const pLimit = (concurrency: number) => {
    let active = 0;
    const queue: (() => void)[] = [];

    const run = async <T>(fn: () => Promise<T>): Promise<T> => {
        return new Promise((resolve, reject) => {
            const exec = async () => {
                active++;
                try {
                    const result = await fn();
                    resolve(result);
                } catch (error) {
                    reject(error);
                } finally {
                    active--;
                    const next = queue.shift();
                    if (next) next();
                }
            };

            if (active < concurrency) {
                exec();
            } else {
                queue.push(exec);
            }
        });
    };

    return run;
};

/**
 * Creates a join builder for defining nested joins
 */
// Attach a nested join to the deepest nested node to support chaining (for deep nesting)
const appendNestedAtDeepest = (root: Join, child: Join): Join => {
    if (!root.nested || root.nested.length === 0) {
        return { ...root, nested: [child] };
    }
    const lastIndex = root.nested.length - 1;
    const newNested = root.nested.slice();
    newNested[lastIndex] = appendNestedAtDeepest(newNested[lastIndex], child);
    return { ...root, nested: newNested };
};

// Append multiple sibling joins at the current level (for parallel nested joins)
const appendSiblingJoins = (root: Join, children: Join[]): Join => {
    if (!root.nested || root.nested.length === 0) {
        return { ...root, nested: children };
    }
    // Append children as siblings at the current level
    return { ...root, nested: [...root.nested, ...children] };
};

export const createJoinBuilder = (
    baseJoin: Join,
    currentTable?: TableNames
): JoinBuilder => {
    const root = baseJoin;
    const current = currentTable ?? baseJoin.table;

    return {
        build: () => root,
        nested: (tables: Record<string, TableNames>) => {
            const entries = Object.entries(tables);

            // Support both single and multiple nested joins
            if (entries.length === 1) {
                // Single nested join - use original deep chaining behavior
                const [alias, table] = entries[0];

                // Determine join type for nested join using the CURRENT table context
                const joinTable = getJoinTable(current, table);
                const nestedJoin: Join = joinTable
                    ? { alias, joinTable, table, type: "table" as const }
                    : {
                          alias,
                          foreignKey: `${table.endsWith("s") ? table.slice(0, -1) : table}Id`,
                          table,
                          type: "direct" as const
                      };

                // Attach under the deepest nested path
                const updatedRoot = appendNestedAtDeepest(root, nestedJoin);

                // Return a new builder whose current context is the newly added nested table
                return createJoinBuilder(updatedRoot, table);
            } else {
                // Multiple nested joins - create sibling joins at the same level
                const nestedJoins: Join[] = entries.map(([alias, table]) => {
                    const joinTable = getJoinTable(current, table);
                    return joinTable
                        ? { alias, joinTable, table, type: "table" as const }
                        : {
                              alias,
                              foreignKey: `${table.endsWith("s") ? table.slice(0, -1) : table}Id`,
                              table,
                              type: "direct" as const
                          };
                });

                // Append all siblings at the same level
                const updatedRoot = appendSiblingJoins(root, nestedJoins);

                // Return a new builder with the current table context preserved
                // This allows further nested() calls to add more siblings or go deeper
                return createJoinBuilder(updatedRoot, current);
            }
        }
    };
};

/**
 * Request-scoped document cache for deduplication
 */
interface DocCache {
    docs: Map<string, Doc<TableNames> | null>;
}

/**
 * Check if we're approaching read limits and throw if exceeded
 */
const checkReadLimit = (telemetry?: QueryTelemetry): void => {
    if (!telemetry) return;

    // Early warning at 2000 reads
    if (telemetry.dbGetCalls > 2000 && !telemetry.readLimitWarning) {
        telemetry.warnings.push(
            `Approaching read limit: ${telemetry.dbGetCalls}/4096 reads used`
        );
    }
    // Hard limit protection - stop at 3000 to leave buffer
    if (telemetry.dbGetCalls >= 3000) {
        throw new Error(
            `Read limit exceeded: ${telemetry.dbGetCalls} reads. Consider using smaller page sizes or more selective queries.`
        );
    }
};

/**
 * Process join records in batches to avoid read limit issues
 */
const processJoinRecordsInBatches = async <T, R>(
    records: T[],
    processor: (record: T) => Promise<R>,
    batchSize: number = 2, // Extremely small default batch size
    limiter?: (fn: () => Promise<R>) => Promise<R>,
    telemetry?: QueryTelemetry
): Promise<R[]> => {
    const results: R[] = [];

    for (let i = 0; i < records.length; i += batchSize) {
        // Check read limit before each batch
        if (telemetry && telemetry.dbGetCalls >= 2500) {
            break;
        }

        const batch = records.slice(i, i + batchSize);
        const batchResults = limiter
            ? await Promise.all(batch.map((r) => limiter(() => processor(r))))
            : await Promise.all(batch.map(processor));
        results.push(...batchResults);
    }

    return results;
};

const getCached = async (
    ctx: QueryCtx,
    id: string,
    cache: DocCache,
    telemetry?: QueryTelemetry
): Promise<Doc<TableNames> | null> => {
    const cached = cache.docs.get(id);
    if (cached !== undefined) {
        return cached;
    }

    if (telemetry) {
        telemetry.dbGetCalls++;
        updateReadLimitStatus(telemetry);
        checkReadLimit(telemetry);
    }

    const doc = await ctx.db.get(id as GenericId<TableNames>);
    cache.docs.set(id, doc ?? null);
    return doc ?? null;
};

/**
 * getJoinTable returns the join table between two tables, if it exists.
 *
 * This is used to automatically resolve joins between tables.
 *
 * @param left - The left table.
 * @param right - The right table.
 * @returns The join table or null if no join table is found.
 */
export const getJoinTable = (
    left: TableNames,
    right: TableNames
): TableNames | null => {
    const tables = Object.keys(schema.tables);
    const forward = `${left}_to_${right}`;
    if (tables.includes(forward)) return forward as TableNames;
    const reverse = `${right}_to_${left}`;
    if (tables.includes(reverse)) return reverse as TableNames;
    return null;
};

/**
 * Rewrite join filters into base-index filters (FK pushdown)
 *
 * When filtering on joined alias _id with a direct FK, rewrite to use base FK.
 * This allows the filter to be pushed into the index query instead of post-join.
 *
 * @param plan - Query plan to optimize
 * @returns Optimized query plan with FK pushdown applied
 */
export const rewriteJoinFiltersToBase = (plan: QueryPlan): QueryPlan => {
    if (!plan.where || !plan.joins?.length) {
        return plan;
    }

    const baseAlias = plan.from.alias;
    const fkByAlias: Record<string, string | undefined> = {};

    // Build map of joined alias -> foreign key for direct joins
    for (const join of plan.joins) {
        if (join.type === "direct" && join.foreignKey) {
            fkByAlias[join.alias] = join.foreignKey;
        }
    }

    // Recursively rewrite conditions
    const mapCondition = (condition: Condition): Condition => {
        if (condition.type === "simple") {
            const { alias, field } = condition.field;
            const foreignKey = fkByAlias[alias];

            // Rewrite: eq(joinedAlias._id, X) → eq(base.foreignKey, X)
            if (foreignKey && field === "_id") {
                return {
                    ...condition,
                    field: { alias: baseAlias, field: foreignKey }
                };
            }
            return condition;
        } else if (condition.type === "and" || condition.type === "or") {
            return {
                ...condition,
                conditions: condition.conditions.map(mapCondition)
            };
        } else if (condition.type === "not") {
            return {
                ...condition,
                condition: mapCondition(condition.condition)
            };
        }
        return condition;
    };

    return { ...plan, where: mapCondition(plan.where) };
};

/**
 * Prune unused joins from the query plan
 *
 * Removes joins that aren't referenced in where or select clauses.
 * This avoids executing unnecessary join queries.
 *
 * @param plan - Query plan to optimize
 * @returns Optimized query plan with unused joins removed
 */
export const pruneJoins = (plan: QueryPlan): QueryPlan => {
    if (!plan.joins || plan.joins.length === 0) {
        return plan;
    }

    // If no select clause is provided, we assume the caller wants the full
    // document plus joined relations for frontend consumption. In that case,
    // do NOT prune joins; keep them all so nested data is fetched and flattened.
    if (!plan.select) {
        return plan;
    }

    const needed = usedAliases(plan);

    const pruneJoinList = (
        joins: import("./types").Join[]
    ): import("./types").Join[] => {
        return joins
            .filter((join) => needed.has(join.alias))
            .map((join) => ({
                ...join,
                nested: join.nested ? pruneJoinList(join.nested) : undefined
            }));
    };

    const prunedJoins = pruneJoinList(plan.joins);

    return {
        ...plan,
        joins: prunedJoins.length > 0 ? prunedJoins : undefined
    };
};

/**
 * Reserved field name for storing joined data
 * All joined data is nested under this key to prevent collisions with document fields
 */
export const JOINS_NAMESPACE = "__joined" as const;

/**
 * Validates that join aliases don't conflict with reserved names
 */
export const validateJoinAliases = (joins: import("./types").Join[]): void => {
    for (const join of joins) {
        if (join.alias === JOINS_NAMESPACE) {
            throw new Error(
                `Join alias "${JOINS_NAMESPACE}" is reserved for internal use. Please choose a different alias.`
            );
        }
        // Recursively validate nested joins
        if (join.nested && join.nested.length > 0) {
            validateJoinAliases(join.nested);
        }
    }
};

/**
 * Execute nested joins recursively on a single document or array of documents
 *
 * @param ctx - Query context
 * @param parentDoc - Document(s) to join from
 * @param nestedJoins - Join definitions to execute
 * @param parentTable - Table name of the parent document (for M:N joins)
 * @param cache - Document cache for deduplication
 * @param telemetry - Query telemetry for performance tracking
 * @param concurrencyLimit - Max concurrent operations
 */
export const executeNestedJoins = async (
    ctx: QueryCtx,
    parentDoc: Doc<TableNames> | Doc<TableNames>[],
    nestedJoins: Join[],
    parentTable?: TableNames,
    cache?: DocCache,
    telemetry?: QueryTelemetry,
    concurrencyLimit?: number
): Promise<
    | Doc<TableNames>
    | Doc<TableNames>[]
    | Record<string, unknown>
    | Record<string, unknown>[]
> => {
    if (!nestedJoins || nestedJoins.length === 0) {
        return parentDoc;
    }

    // Validate join aliases before executing
    validateJoinAliases(nestedJoins);

    const docCache = cache || { docs: new Map() };
    const limiter = concurrencyLimit ? pLimit(concurrencyLimit) : undefined;

    const processDoc = async (
        doc: Doc<TableNames>
    ): Promise<Record<string, unknown>> => {
        const docWithNested = { ...doc } as Record<string, unknown>;
        // Initialize __joined namespace for storing joined data
        const joined: Record<string, unknown> = {};

        for (const join of nestedJoins) {
            if (join.type === "direct") {
                const foreignKeyValue = (doc as Record<string, unknown>)[
                    join.foreignKey
                ];

                if (foreignKeyValue) {
                    const fetchDoc = async () => {
                        return await getCached(
                            ctx,
                            foreignKeyValue as string,
                            docCache,
                            telemetry
                        );
                    };

                    let relatedDoc = limiter
                        ? await limiter(fetchDoc)
                        : await fetchDoc();

                    // Recursively process nested joins
                    if (relatedDoc && join.nested && join.nested.length > 0) {
                        relatedDoc = (await executeNestedJoins(
                            ctx,
                            relatedDoc,
                            join.nested,
                            join.table,
                            docCache,
                            telemetry,
                            concurrencyLimit
                        )) as Doc<TableNames>;
                    }

                    joined[join.alias] = relatedDoc;
                } else {
                    joined[join.alias] = null;
                }
            } else if (join.type === "reverse") {
                if (telemetry) telemetry.joinQueries++;

                let relatedDocs = await ctx.db
                    .query(join.table)
                    .withIndex(
                        join.foreignKey as IndexNames<
                            NamedTableInfo<DataModel, TableNames>
                        >,
                        (q) => {
                            interface IndexRangeOps {
                                eq: (field: string, value: Value) => typeof q;
                            }
                            const ops: IndexRangeOps =
                                q as unknown as IndexRangeOps;
                            return ops.eq(join.foreignKey, doc._id);
                        }
                    )
                    .collect();

                // Recursively process nested joins on each related doc
                if (join.nested && join.nested.length > 0) {
                    relatedDocs = (await executeNestedJoins(
                        ctx,
                        relatedDocs,
                        join.nested,
                        join.table,
                        docCache,
                        telemetry,
                        concurrencyLimit
                    )) as Doc<TableNames>[];
                }

                joined[join.alias] = relatedDocs;
            } else {
                // Many-to-many join
                if (telemetry) telemetry.joinQueries++;
                // Fallback: compute join table dynamically if not provided
                const sourceTable =
                    parentTable || (doc._id.split(":")[0] as TableNames);
                const resolvedJoinTable =
                    join.joinTable || getJoinTable(sourceTable, join.table);
                const sourceForeignKey = `${sourceTable}Id`;
                const targetForeignKey = `${join.table}Id`;

                const joinTableName = (resolvedJoinTable ||
                    `${sourceTable}_to_${join.table}`) as TableNames;
                const joinRecords = await ctx.db
                    .query(joinTableName)
                    .withIndex(
                        sourceForeignKey as IndexNames<
                            NamedTableInfo<DataModel, TableNames>
                        >,
                        (q) => {
                            interface IndexRangeOps {
                                eq: (field: string, value: Value) => typeof q;
                            }
                            const ops: IndexRangeOps =
                                q as unknown as IndexRangeOps;
                            return ops.eq(sourceForeignKey, doc._id);
                        }
                    )
                    .collect();

                const fetchRelated = async (record: Doc<TableNames>) => {
                    const targetId = record[
                        targetForeignKey as GenericFieldPaths
                    ] as GenericId<TableNames> | undefined;
                    return targetId
                        ? await getCached(
                              ctx,
                              targetId as string,
                              docCache,
                              telemetry
                          )
                        : null;
                };

                // Use batched processing for large join sets to avoid read limits
                const relatedDocs =
                    joinRecords.length > 5
                        ? await processJoinRecordsInBatches(
                              joinRecords,
                              fetchRelated,
                              2, // Extremely small batch size for joins
                              limiter,
                              telemetry
                          )
                        : limiter
                          ? await Promise.all(
                                joinRecords.map((r) =>
                                    limiter(() => fetchRelated(r))
                                )
                            )
                          : await asyncMap(joinRecords, fetchRelated);

                const filtered = relatedDocs.filter(
                    (d): d is Doc<TableNames> => d !== null
                );

                // Recursively process nested joins
                if (join.nested && join.nested.length > 0) {
                    joined[join.alias] = await executeNestedJoins(
                        ctx,
                        filtered,
                        join.nested,
                        join.table,
                        docCache,
                        telemetry,
                        concurrencyLimit
                    );
                } else {
                    joined[join.alias] = filtered;
                }
            }
        }

        // Attach joined data under __joined namespace to prevent field collisions during processing
        docWithNested[JOINS_NAMESPACE] = joined;
        return docWithNested;
    };

    if (Array.isArray(parentDoc)) {
        const processAll = limiter
            ? () =>
                  Promise.all(
                      parentDoc.map((d) => limiter(() => processDoc(d)))
                  )
            : () => asyncMap(parentDoc, processDoc);
        const processed = await processAll();
        // Flatten the __joined namespace for each document
        return processed.map(flattenJoinedData);
    }

    const processed = await processDoc(parentDoc);
    // Flatten the __joined namespace
    return flattenJoinedData(processed);
};

/**
 * Flatten joined data from __joined namespace to top level
 * This reshapes the data for frontend consumption while maintaining internal safety
 * Recursively flattens nested joins as well
 */
const flattenJoinedData = (
    doc: Record<string, unknown>
): Record<string, unknown> => {
    const joinedData = doc[JOINS_NAMESPACE] as
        | Record<string, unknown>
        | undefined;
    if (!joinedData) {
        return doc;
    }

    // Create a new object with joined data at top level
    const flattened = { ...doc };
    delete flattened[JOINS_NAMESPACE];

    // Merge joined data, but warn on collisions
    for (const [alias, value] of Object.entries(joinedData)) {
        if (alias in flattened && alias !== JOINS_NAMESPACE) {
            console.warn(
                `Join alias "${alias}" overwrites existing field in document. Consider using a different alias.`
            );
        }

        // Recursively flatten nested joined data
        if (value === null || value === undefined) {
            flattened[alias] = value;
        } else if (Array.isArray(value)) {
            // Flatten each document in the array
            flattened[alias] = value.map((item) =>
                typeof item === "object" && item !== null
                    ? flattenJoinedData(item as Record<string, unknown>)
                    : item
            );
        } else if (typeof value === "object") {
            // Flatten the nested document
            flattened[alias] = flattenJoinedData(
                value as Record<string, unknown>
            );
        } else {
            flattened[alias] = value;
        }
    }

    return flattened;
};

export const executeJoins = async (
    ctx: QueryCtx,
    result: PaginationResult<Doc<TableNames>>,
    plan: QueryPlan,
    telemetry?: QueryTelemetry,
    cache?: DocCache,
    concurrencyLimit?: number
): Promise<PaginationResult<Doc<TableNames>>> => {
    if (!plan.joins || plan.joins.length === 0) {
        return result;
    }

    // Global circuit breaker: stop processing if we're already near the limit
    if (telemetry && telemetry.dbGetCalls >= 2500) {
        console.warn(
            `Global circuit breaker: stopping join processing at ${telemetry.dbGetCalls} reads`
        );
        return {
            ...result,
            page: result.page.map((doc) => ({ ...doc, [JOINS_NAMESPACE]: {} }))
        };
    }

    // Validate join aliases before executing
    validateJoinAliases(plan.joins);

    const docCache = cache || { docs: new Map() };
    const limiter = concurrencyLimit ? pLimit(concurrencyLimit) : undefined;

    const processPage = async (doc: Doc<TableNames>) => {
        // Page-level circuit breaker: stop processing if we're near the limit
        if (telemetry && telemetry.dbGetCalls >= 2500) {
            return { ...doc, [JOINS_NAMESPACE]: {} };
        }

        const joined: Record<
            string,
            Doc<TableNames> | Doc<TableNames>[] | null
        > = {};

        for (const join of plan.joins) {
            if (join.type === "direct") {
                const foreignKeyValue = doc[join.foreignKey];

                if (foreignKeyValue) {
                    const fetchDoc = async () => {
                        return await getCached(
                            ctx,
                            foreignKeyValue as string,
                            docCache,
                            telemetry
                        );
                    };

                    let relatedDoc = limiter
                        ? await limiter(fetchDoc)
                        : await fetchDoc();

                    // Process nested joins if present
                    if (relatedDoc && join.nested && join.nested.length > 0) {
                        relatedDoc = (await executeNestedJoins(
                            ctx,
                            relatedDoc,
                            join.nested,
                            join.table,
                            docCache,
                            telemetry,
                            concurrencyLimit
                        )) as Doc<TableNames>;
                    }

                    joined[join.alias] = relatedDoc;
                } else {
                    joined[join.alias] = null;
                }
            } else if (join.type === "reverse") {
                if (telemetry) telemetry.joinQueries++;

                let relatedDocs = await ctx.db
                    .query(join.table)
                    .withIndex(
                        join.foreignKey as IndexNames<
                            NamedTableInfo<DataModel, TableNames>
                        >,
                        (q) => {
                            interface IndexRangeOps {
                                eq: (field: string, value: Value) => typeof q;
                            }
                            const ops = q as unknown as IndexRangeOps;
                            return ops.eq(join.foreignKey, doc._id);
                        }
                    )
                    .collect();

                // Process nested joins if present
                if (join.nested && join.nested.length > 0) {
                    relatedDocs = (await executeNestedJoins(
                        ctx,
                        relatedDocs,
                        join.nested,
                        join.table,
                        docCache,
                        telemetry,
                        concurrencyLimit
                    )) as Doc<TableNames>[];
                }

                joined[join.alias] = relatedDocs;
            } else {
                if (telemetry) telemetry.joinQueries++;

                const sourceTable = plan.from.table;
                const sourceForeignKey = `${sourceTable}Id`;
                const targetForeignKey = `${join.table}Id`;

                const joinRecords = await ctx.db
                    .query(join.joinTable)
                    .withIndex(
                        sourceForeignKey as IndexNames<
                            NamedTableInfo<DataModel, TableNames>
                        >,
                        (q) => {
                            interface IndexRangeOps {
                                eq: (field: string, value: Value) => typeof q;
                            }
                            const ops = q as unknown as IndexRangeOps;
                            return ops.eq(sourceForeignKey, doc._id);
                        }
                    )
                    .collect();

                const fetchRelated = async (record: Doc<TableNames>) => {
                    const targetId = record[
                        targetForeignKey as GenericFieldPaths
                    ] as GenericId<TableNames> | undefined;
                    return targetId
                        ? await getCached(
                              ctx,
                              targetId as string,
                              docCache,
                              telemetry
                          )
                        : null;
                };

                // Use batched processing for large join sets to avoid read limits
                const relatedDocs =
                    joinRecords.length > 5
                        ? await processJoinRecordsInBatches(
                              joinRecords,
                              fetchRelated,
                              2, // Extremely small batch size for joins
                              limiter,
                              telemetry
                          )
                        : limiter
                          ? await Promise.all(
                                joinRecords.map((r) =>
                                    limiter(() => fetchRelated(r))
                                )
                            )
                          : await asyncMap(joinRecords, fetchRelated);

                const filtered = relatedDocs.filter(
                    (d): d is Doc<TableNames> => d !== null
                );

                // Process nested joins if present
                if (join.nested && join.nested.length > 0) {
                    joined[join.alias] = (await executeNestedJoins(
                        ctx,
                        filtered,
                        join.nested,
                        join.table,
                        docCache,
                        telemetry,
                        concurrencyLimit
                    )) as Doc<TableNames>[];
                } else {
                    joined[join.alias] = filtered;
                }
            }
        }

        // Attach joined data under __joined namespace to prevent field collisions during processing
        return { ...doc, [JOINS_NAMESPACE]: joined };
    };

    // Use batched processing for large pages to avoid read limits
    const pageWithJoins =
        result.page.length > 3
            ? await processJoinRecordsInBatches(
                  result.page,
                  processPage,
                  1, // Single page processing to minimize reads
                  limiter,
                  telemetry
              )
            : limiter
              ? await Promise.all(
                    result.page.map((d) => limiter(() => processPage(d)))
                )
              : await Promise.all(result.page.map(processPage));

    // Flatten the __joined namespace back to top level for frontend consumption
    const flattenedPage = pageWithJoins.map(flattenJoinedData);

    return {
        ...result,
        page: flattenedPage as Doc<TableNames>[]
    };
};
