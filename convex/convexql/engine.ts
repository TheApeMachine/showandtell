import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { QueryCtx } from "../_generated/server";
import { query } from "../_generated/server";
import { executeJoins, JOINS_NAMESPACE } from "./joins";
import { applyOptimization, createRequestCache } from "./optimize";
import { determineExecutionStrategy } from "./planner";
import {
    executeGetById,
    executeIndexedScan,
    executeJoinTableFirstSingle,
    executeJoinTableOr,
    executeOrFanout,
    executeReverseIdEq
} from "./strategies";
import { updateReadLimitStatus } from "./telemetry";
import type { LimitedResult, PaginatedResult, QueryPlan } from "./types";
export { executeJoins, JOINS_NAMESPACE };

const DEBUG = true;

const debugLog = (...args: unknown[]) => {
    if (DEBUG) {
        console.log(...args);
    }
};

/**
 * compile the query plan
 *
 * @description takes the convexql query and transforms it into an optimized Convex query
 *
 * @param ctx - The query context.
 * @param plan - The query plan to execute.
 * @param paginationOpts - Optional pagination options (cursor, numItems).
 * @param config - Optional performance tuning config.
 * @returns A paginated result set with telemetry.
 */
export const compile = async (
    ctx: QueryCtx,
    plan: QueryPlan,
    paginationOpts?: { cursor: string | null; numItems: number },
    config?: {
        maxScans?: number;
        batchGrowth?: number;
        maxOrFanout?: number;
        maxJoinConcurrency?: number;
        maxPageSize?: number;
    }
): Promise<LimitedResult | PaginatedResult> => {
    const safePaginationOpts = paginationOpts
        ? {
              ...paginationOpts,
              numItems: Math.min(
                  paginationOpts.numItems,
                  config?.maxPageSize ?? 5 // Extremely small default max page size
              )
          }
        : undefined;

    const cache = createRequestCache();

    // Apply optimizations (FK pushdown, join pruning, index selection)
    const optimizedPlan = applyOptimization(plan, cache);

    if (
        optimizedPlan.orderBy &&
        optimizedPlan.orderBy.field.alias !== optimizedPlan.from.alias
    ) {
        throw new Error(
            `orderBy on joined alias "${optimizedPlan.orderBy.field.alias}" is not supported. Only base table fields can be used for ordering.`
        );
    }

    const strategy = determineExecutionStrategy(optimizedPlan);

    switch (strategy.type) {
        case "join_table_first_single":
            debugLog("[engine.ts] Executing join_table_first_single strategy");
            return executeJoinTableFirstSingle(
                ctx,
                optimizedPlan,
                cache,
                config
            );
        case "reverse_id_eq":
            debugLog("[engine.ts] Executing reverse_id_eq strategy");
            return executeReverseIdEq(ctx, optimizedPlan, cache, config);
        case "get_by_id":
            debugLog("[engine.ts] Executing get_by_id strategy");
            return executeGetById(ctx, optimizedPlan, cache, config);
        case "or_fanout":
            debugLog("[engine.ts] Executing or_fanout strategy");
            return executeOrFanout(
                ctx,
                optimizedPlan,
                cache,
                config,
                safePaginationOpts
            );
        case "join_table_or":
            debugLog("[engine.ts] Executing join_table_or strategy");
            return executeJoinTableOr(ctx, optimizedPlan, cache, config);
        default: {
            debugLog("[engine.ts] Executing indexed_scan strategy");
            const result = await executeIndexedScan(
                ctx,
                optimizedPlan,
                cache,
                config
            );
            // Final telemetry update for read limit monitoring
            if (result.telemetry) {
                updateReadLimitStatus(result.telemetry);
            }
            return result;
        }
    }
};

/**
 * execute a query plan
 *
 * @description execute a convexql query, with automatic relationship resolution and index selection
 *
 * @param ctx - The query context.
 * @param paginationOpts - The pagination options.
 * @param plan - The query plan to execute.
 * @returns The result of the query.
 */
export const execute = query({
    args: {
        paginationOpts: v.optional(paginationOptsValidator),
        plan: v.any()
    },
    handler: async (ctx, { paginationOpts, plan }) => {
        try {
            console.log("execute", plan);
            const out = await compile(ctx, plan, paginationOpts ?? undefined);
            return out;
        } catch (error: unknown) {
            console.error(
                "[engine.ts] CRITICAL ERROR in query handler:",
                error
            );

            throw error;
        }
    }
});
