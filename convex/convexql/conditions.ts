import type { Doc, TableNames } from "convex/_generated/dataModel";
import type { QueryCtx } from "convex/_generated/server";
import type {
    GenericIndexFields,
    IndexRange,
    IndexRangeBuilder,
    PaginationResult
} from "convex/server";
import type { Value } from "convex/values";
import { executeJoins } from "./joins";
import { extractSimpleConditions } from "./optimize";
import type { QueryTelemetry } from "./telemetry";
import type {
    Condition,
    FieldRef,
    PaginatedQuery,
    QueryPlan,
    RequestCache
} from "./types";

/**
 * Apply index-compatible conditions to the query
 * Only applies conditions that match the index fields IN ORDER
 * Convex indexes require sequential field matching from the start
 */
export function executeWhere<
    TIndexFields extends GenericIndexFields,
    TNumConds extends number
>(
    q: IndexRangeBuilder<Doc<TableNames>, TIndexFields, TNumConds>,
    plan: QueryPlan,
    indexFields: string[]
): IndexRange;
export function executeWhere<
    TBuilder extends {
        eq: (field: string, value: Value) => TBuilder;
        gt: (field: string, value: Value) => TBuilder;
        gte: (field: string, value: Value) => TBuilder;
        lt: (field: string, value: Value) => TBuilder;
        lte: (field: string, value: Value) => TBuilder;
    }
>(q: TBuilder, plan: QueryPlan, indexFields: string[]): TBuilder;
export function executeWhere(
    q: unknown,
    plan: QueryPlan,
    indexFields: string[]
): unknown {
    if (!plan.where) {
        return q;
    }

    // Structural ops view. For real builders, each op returns IndexRange; for mocks, it returns the mock type.
    type Ops = {
        eq: (field: string, value: Value) => unknown;
        gt: (field: string, value: Value) => unknown;
        gte: (field: string, value: Value) => unknown;
        lt: (field: string, value: Value) => unknown;
        lte: (field: string, value: Value) => unknown;
    };

    const ops = q as Ops;
    const baseAlias = plan.from.alias;

    // Extract simple conditions for the base alias only
    const simpleConditions = extractSimpleConditions(plan.where).filter(
        (c) => c.field.alias === baseAlias
    );

    if (simpleConditions.length === 0) {
        return q;
    }

    // Find conditions that match index fields, respecting order
    let current: unknown = q;

    for (const indexField of indexFields) {
        // Find all conditions for the current index field
        const conditions = simpleConditions.filter(
            (c) => c.field.field === indexField
        );

        if (conditions.length === 0) {
            // No condition for this field, can't go further in the index
            break;
        }

        // Check for eq first
        const eqCond = conditions.find((c) => c.op === "eq");
        if (eqCond) {
            current = ops.eq(indexField, eqCond.value);
            continue;
        }

        // Handle range conditions - apply both bounds if present
        const gtCond = conditions.find((c) => c.op === "gt");
        const gteCond = conditions.find((c) => c.op === "gte");
        const ltCond = conditions.find((c) => c.op === "lt");
        const lteCond = conditions.find((c) => c.op === "lte");

        // Apply lower bound
        if (gteCond) {
            current = ops.gte(indexField, gteCond.value);
        } else if (gtCond) {
            current = ops.gt(indexField, gtCond.value);
        }

        // Apply upper bound
        if (lteCond) {
            return ops.lte(indexField, lteCond.value) as unknown;
        } else if (ltCond) {
            return ops.lt(indexField, ltCond.value) as unknown;
        }

        // If we applied any range, we're done
        if (gtCond || gteCond || ltCond || lteCond) {
            return current;
        }

        // Other operators can't be used on index
        break;
    }

    return current;
}

/**
 * Get field value from a document, resolving alias if needed
 * Joined data can be in __joined namespace (during processing) or at top level (after flattening)
 */
export const getFieldValue = (
    doc: Record<string, unknown>,
    fieldRef: FieldRef,
    baseAlias: string
): unknown => {
    if (fieldRef.alias === baseAlias) {
        return doc[fieldRef.field];
    }

    // Check if data has been flattened (joined data at top level)
    const flattenedJoinedData = doc[fieldRef.alias];
    if (flattenedJoinedData !== undefined) {
        // Handle one-to-one vs one-to-many
        if (Array.isArray(flattenedJoinedData)) {
            return flattenedJoinedData.map(
                (d) => (d as Record<string, unknown>)[fieldRef.field]
            );
        }
        if (flattenedJoinedData === null) {
            return undefined;
        }
        return (flattenedJoinedData as Record<string, unknown>)[fieldRef.field];
    }

    // Fall back to __joined namespace (during processing before flattening)
    const joinedNamespace = doc.__joined as Record<string, unknown> | undefined;
    if (!joinedNamespace) return undefined;

    const joined = joinedNamespace[fieldRef.alias];
    if (!joined) return undefined;
    // Handle one-to-one vs one-to-many
    if (Array.isArray(joined)) {
        return joined
            .filter((d) => d !== null && typeof d === "object")
            .map((d) => (d as Record<string, unknown>)[fieldRef.field]);
    }
    return (joined as Record<string, unknown>)[fieldRef.field];
};

/**
 * Evaluate a condition against a document
 * Supports array-aware semantics for joined one-to-many relationships
 */
export const evaluateCondition = (
    doc: Record<string, unknown>,
    condition: Condition,
    baseAlias: string
): boolean => {
    if (condition.type === "simple") {
        const fieldValue = getFieldValue(doc, condition.field, baseAlias);

        // Helper: array-aware evaluation (any element matches)
        const anyMatch = <T>(
            value: T | T[],
            predicate: (x: T) => boolean
        ): boolean => {
            return Array.isArray(value)
                ? value.some(predicate)
                : predicate(value);
        };

        switch (condition.op) {
            case "eq":
                return anyMatch(fieldValue, (x) => x === condition.value);
            case "gt": {
                if (typeof condition.value !== "number") return false;
                const threshold = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "number" && x > threshold
                );
            }
            case "gte": {
                if (typeof condition.value !== "number") return false;
                const threshold = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "number" && x >= threshold
                );
            }
            case "lt": {
                if (typeof condition.value !== "number") return false;
                const threshold = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "number" && x < threshold
                );
            }
            case "lte": {
                if (typeof condition.value !== "number") return false;
                const threshold = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "number" && x <= threshold
                );
            }
            case "like": {
                if (typeof condition.value !== "string") return false;
                const pattern = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "string" && x.includes(pattern)
                );
            }
            case "notLike": {
                if (typeof condition.value !== "string") return false;
                const pattern = condition.value;
                return anyMatch(
                    fieldValue,
                    (x) => typeof x === "string" && !x.includes(pattern)
                );
            }
            default:
                return true;
        }
    } else if (condition.type === "and") {
        return condition.conditions.every((c) =>
            evaluateCondition(doc, c, baseAlias)
        );
    } else if (condition.type === "or") {
        return condition.conditions.some((c) =>
            evaluateCondition(doc, c, baseAlias)
        );
    } else if (condition.type === "not") {
        return !evaluateCondition(doc, condition.condition, baseAlias);
    }

    return true;
};

/**
 * Split where conditions into base-only and needs-join conditions
 * Conservative: if OR spans multiple aliases, push nothing to index
 */
export const splitWhereByAlias = (
    condition: Condition | undefined,
    baseAlias: string
): { post: Condition | undefined; pre: Condition | undefined } => {
    if (!condition) {
        return { post: undefined, pre: undefined };
    }

    const isBaseOnly = (c: Condition): boolean => {
        if (c.type === "simple") return c.field.alias === baseAlias;
        if (c.type === "and") return c.conditions.every(isBaseOnly);
        if (c.type === "or") return c.conditions.every(isBaseOnly);
        if (c.type === "not") return isBaseOnly(c.condition);
        return false;
    };

    const containsOtherAlias = (c: Condition): boolean => {
        if (c.type === "simple") return c.field.alias !== baseAlias;
        if (c.type === "and" || c.type === "or") {
            return c.conditions.some(containsOtherAlias);
        }
        if (c.type === "not") return containsOtherAlias(c.condition);
        return false;
    };

    // Conservative: if OR mixes aliases, don't push to index
    const canPush = (c: Condition): boolean => {
        if (c.type === "or" && c.conditions.some(containsOtherAlias)) {
            return false;
        }
        return isBaseOnly(c);
    };

    if (canPush(condition)) {
        return { post: undefined, pre: condition };
    }

    if (isBaseOnly(condition)) {
        return { post: undefined, pre: condition };
    }

    // Has joined conditions - apply full filter post-join
    return { post: condition, pre: undefined };
};

/**
 * Fetch a full page with join-aware filtering
 * Phase 1: Apply base-only conditions via index
 * Phase 2: Join results and apply conditions that reference joined aliases
 * Backfills until page is full or stream is exhausted
 *
 * Uses adaptive batch sizing for selective filters
 */
export const fetchPageWithJoinFilter = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    baseQuery: PaginatedQuery,
    cursor: string | null,
    numItems: number,
    telemetry: QueryTelemetry,
    cache: RequestCache,
    config?: {
        maxScans?: number;
        batchGrowth?: number;
        maxJoinConcurrency?: number;
    },
    needsJoinCondition?: Condition
): Promise<PaginationResult<Doc<TableNames>>> => {
    const page: Doc<TableNames>[] = [];
    let currentCursor = cursor;
    let isDone = false;
    let streamDone = false;
    let scans = 0;
    const MAX_SCANS = config?.maxScans ?? 8;
    const BATCH_GROWTH = config?.batchGrowth ?? 2;
    let batchSize = numItems;

    // Optional debug logging (enable via plan.config?.debug === true)
    const debug = plan.config?.debug;
    if (debug) {
        console.log(
            `fetchPageWithJoinFilter: needsJoinCondition=${!!needsJoinCondition}, hasJoins=${!!plan.joins?.length}`
        );
    }

    while (!isDone && page.length < numItems && scans < MAX_SCANS) {
        // Phase 1: Fetch batch with index-optimized conditions (adaptive sizing)
        const preBatch = await baseQuery.paginate({
            cursor: currentCursor,
            numItems: batchSize
        });
        let candidates = preBatch.page;
        telemetry.backfillScans++;

        if (debug) {
            console.log(
                `Scan ${scans + 1}: fetched ${candidates.length} candidates`
            );
        }

        // Phase 2: If we have join-dependent conditions, join first then filter
        if (needsJoinCondition && plan.joins?.length) {
            const joinedBatch = await executeJoins(
                ctx,
                { ...preBatch, page: candidates },
                plan,
                telemetry,
                cache,
                config?.maxJoinConcurrency
            );
            if (debug) {
                console.log(`After join: ${joinedBatch.page.length} docs`);
                if (joinedBatch.page.length > 0) {
                    const sampleDoc = joinedBatch.page[0] as Record<
                        string,
                        unknown
                    >;
                    console.log(
                        "Sample joined doc keys:",
                        Object.keys(sampleDoc)
                    );
                }
            }

            candidates = joinedBatch.page.filter((doc, idx) => {
                const matches = evaluateCondition(
                    doc as Record<string, unknown>,
                    needsJoinCondition,
                    plan.from.alias
                );
                if (debug && !matches && idx === 0) {
                    // Log why first doc didn't match
                    const docRecord = doc as Record<string, unknown>;
                    console.log(
                        "First doc didn't match. Keys:",
                        Object.keys(docRecord)
                    );

                    // Test individual conditions
                    type AndCondition = Extract<Condition, { type: "and" }>;
                    type OrCondition = Extract<Condition, { type: "or" }>;
                    const maybeAnd = needsJoinCondition as AndCondition;
                    const orCondition = (
                        Array.isArray(maybeAnd.conditions)
                            ? maybeAnd.conditions[1]
                            : undefined
                    ) as OrCondition | undefined;
                    if (orCondition?.type === "or") {
                        console.log("Testing OR conditions individually:");
                        for (
                            let i = 0;
                            i < Math.min(3, orCondition.conditions.length);
                            i++
                        ) {
                            const cond = orCondition.conditions[i];
                            const result = evaluateCondition(
                                docRecord,
                                cond,
                                plan.from.alias
                            );
                            let fieldDesc = `non-simple(${cond.type})`;
                            let opDesc = "n/a";
                            let valDesc = "n/a";
                            if (cond.type === "simple") {
                                fieldDesc = `${cond.field.alias}.${cond.field.field}`;
                                opDesc = cond.op;
                                try {
                                    valDesc = JSON.stringify(cond.value);
                                } catch {
                                    valDesc = String(cond.value);
                                }
                            }
                            console.log(
                                `  Condition ${i}: field=${fieldDesc}, op=${opDesc}, value=${valDesc}, result=${result}`
                            );
                        }
                    }
                }
                return matches;
            }) as Doc<TableNames>[];
            if (debug) {
                console.log(`After filtering: ${candidates.length} docs match`);
            }
        }

        page.push(...candidates);
        currentCursor = preBatch.continueCursor;
        isDone = preBatch.isDone;
        streamDone = preBatch.isDone;
        scans++;

        // Adaptive backfill: if we're missing results, fetch larger batches next time
        if (page.length < numItems && !isDone) {
            batchSize = Math.min(batchSize * BATCH_GROWTH, 100);
        }
    }

    // Warn if we hit scan limits
    if (scans >= MAX_SCANS) {
        telemetry.warnings.push(
            `Hit max backfill scans (${MAX_SCANS}) - query may be incomplete`
        );
    }

    return {
        continueCursor: currentCursor,
        isDone: streamDone,
        page: page.slice(0, numItems)
    };
};

export const executeSelection = (
    result: PaginationResult<Doc<TableNames>>,
    plan: QueryPlan
): PaginationResult<Doc<TableNames>> => {
    if (!plan.select) {
        return result;
    }

    const baseAlias = plan.from.alias;
    const pageWithSelection = result.page.map((doc) => {
        const selected: Doc<TableNames> = {} as Doc<TableNames>;
        const docRecord = doc;

        for (const [outputField, fieldRef] of Object.entries(plan.select)) {
            if (Array.isArray(fieldRef)) {
                // Handle array of FieldRefs (for M:N joins)
                selected[outputField] = fieldRef.map((ref) =>
                    getFieldValue(docRecord, ref, baseAlias)
                );
            } else {
                selected[outputField] = getFieldValue(
                    docRecord,
                    fieldRef,
                    baseAlias
                );
            }
        }

        return selected;
    });

    return {
        ...result,
        page: pageWithSelection
    };
};
