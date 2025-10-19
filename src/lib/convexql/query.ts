import { api } from "convex/_generated/api";
import type { TableNames } from "convex/_generated/dataModel";
import type { BaseConvexClient } from "convex/browser";
import { getFunctionName } from "convex/server";
import { listIndexDefs } from "./indexes";
import {
    createJoinBuilder,
    executeJoins,
    getJoinTable,
    JOINS_NAMESPACE
} from "./joins";
import { buildAccessors, getAllAliases } from "./optimize";
import type {
    Accessors,
    Condition,
    FieldRef,
    Join,
    JoinBuilder,
    QueryBuilder,
    QueryPlan
} from "./types";
import { getForeignKeyName } from "./utils";
export { executeJoins, JOINS_NAMESPACE };

export type BuiltConvexQuery = {
    plan: QueryPlan;
    execute: <T = unknown>(options?: {
        client?: BaseConvexClient;
        paginationOpts?: {
            cursor: string | null;
            numItems: number;
        };
    }) => Promise<T>;
};

/**
 * Builder function for creating a query builder
 *
 * Index optimization, join resolution and various other
 * optimizations are handled automatically.
 *
 * @example
 *   import { query } from "./engine";
 *
 *   query((q) =>
 *     q
 *       .from({ user: "users" })
 *       .join({ group: "groups" })
 *       .where(({ user }) => eq(user("active"), true))
 *       .select(({ user }) => ({
 *           id: user("_id"),
 *           name: user("name"),
 *       }))
 *       .orderBy(({ user }) => user("_creationTime"), "desc")
 *       .paginate(10);
 *   )
 *
 * @param q - The query plan to build
 * @returns A query builder
 */
export const builder = (q: QueryPlan): QueryBuilder => {
    return {
        build: (): QueryPlan => {
            return q;
        },
        config: (config: {
            maxScans?: number;
            batchGrowth?: number;
            maxOrFanout?: number;
            maxJoinConcurrency?: number;
        }): QueryBuilder => {
            return builder({ ...q, config });
        },
        from: (tables: Record<string, TableNames>): QueryBuilder => {
            const keys = Object.keys(tables);
            if (keys.length !== 1) {
                throw new Error(
                    `from() requires exactly one table; received ${keys.length}`
                );
            }
            const [alias, table] = Object.entries(tables)[0];
            return builder({ ...q, from: { alias, table } });
        },
        join: (
            tables: Record<string, TableNames>,
            configureFn?: (builder: JoinBuilder) => JoinBuilder
        ): QueryBuilder => {
            const existingJoins = q.joins || [];
            const newJoins = [];

            for (const [alias, table] of Object.entries(tables)) {
                if (alias === JOINS_NAMESPACE) {
                    throw new Error(
                        `Join alias "${JOINS_NAMESPACE}" is reserved`
                    );
                }
                const joinTable = getJoinTable(q.from.table, table);

                let baseJoin: Join;

                // Check for join table (many-to-many)
                if (joinTable) {
                    baseJoin = {
                        alias,
                        joinTable,
                        table,
                        type: "table" as const
                    };
                } else {
                    // Check for direct foreign key (source table has foreignKey to target)
                    const directForeignKey = getForeignKeyName(table);

                    // Check for reverse foreign key (target table has foreignKey to source)
                    const reverseForeignKey = getForeignKeyName(q.from.table);

                    // Check if target table has an index on the reverse foreign key
                    const targetIndexes = listIndexDefs(table);
                    const hasReverseIndex = targetIndexes.some(
                        (idx) => idx.fields[0] === reverseForeignKey
                    );

                    if (hasReverseIndex) {
                        // Reverse join: target table has foreignKey pointing to source
                        baseJoin = {
                            alias,
                            foreignKey: reverseForeignKey,
                            table,
                            type: "reverse" as const
                        };
                    } else {
                        // Direct join: source table has foreignKey to target
                        baseJoin = {
                            alias,
                            foreignKey: directForeignKey,
                            table,
                            type: "direct" as const
                        };
                    }
                }

                // Allow configuration of nested joins if provided
                if (configureFn) {
                    const joinBuilder = createJoinBuilder(baseJoin);
                    baseJoin = configureFn(joinBuilder).build();
                }

                newJoins.push(baseJoin);
            }

            return builder({
                ...q,
                joins: [...existingJoins, ...newJoins]
            });
        },
        limit: (numItems: number): QueryPlan => {
            return {
                ...q,
                limit: numItems
            };
        },
        orderBy: (
            fn: (accessors: Accessors) => FieldRef,
            direction: "asc" | "desc" = "asc"
        ): QueryBuilder => {
            const accessors = buildAccessors(getAllAliases(q));
            const field = fn(accessors);
            return builder({
                ...q,
                orderBy: { direction, field }
            });
        },
        paginate: (numItems: number): QueryPlan => {
            return {
                ...q,
                paginationOpts: {
                    cursor: null,
                    numItems: numItems
                }
            };
        },
        select: (
            fn: (accessors: Accessors) => Record<string, FieldRef | FieldRef[]>
        ): QueryBuilder => {
            const accessors = buildAccessors(getAllAliases(q));
            const selection = fn(accessors);
            return builder({ ...q, select: selection });
        },
        where: (fn: (accessors: Accessors) => Condition): QueryBuilder => {
            const accessors = buildAccessors(getAllAliases(q));
            const condition = fn(accessors);

            // If there's already a where condition, AND them together
            const newWhere = q.where
                ? { conditions: [q.where, condition], type: "and" as const }
                : condition;

            return builder({
                ...q,
                where: newWhere
            });
        }
    };
};

/**
 * Query builder for ConvexQL
 *
 * @example
 *   import { eq } from "./conditions";
 *
 *   query((q) =>
 *     q
 *       .from({ user: "users" })
 *       .join({ group: "groups" })
 *       .where(({ user }) => eq(user("active"), true))
 *       .select(({ user }) => ({
 *         id: user("_id"),
 *         name: user("name"),
 *       }))
 *       .orderBy(({ user }) => user("_creationTime"), "desc")
 *       .paginate(10)  // Index optimization is applied automatically
 *   )
 */
export const query = (
    buildFn: (q: QueryBuilder) => QueryPlan
): BuiltConvexQuery => {
    const initialPlan: QueryPlan = {
        from: { alias: "", table: "" as TableNames }
    };
    const plan = buildFn(builder(initialPlan));

    // Validate that from() was called with a valid table
    if (
        !plan.from ||
        !plan.from.table ||
        plan.from.table === ("" as TableNames)
    ) {
        throw new Error("Query plan must call from() with a valid table");
    }

    const execute = async <T = unknown>({
        client,
        paginationOpts
    }: {
        client?: BaseConvexClient;
        paginationOpts?: { cursor: string | null; numItems: number };
    } = {}): Promise<T> => {
        const convexClient = client ?? getSharedConvexClient();
        const effectivePagination =
            paginationOpts ?? plan.paginationOpts ?? undefined;

        const args: {
            plan: QueryPlan;
            paginationOpts?: { cursor: string | null; numItems: number };
        } = { plan };

        if (effectivePagination) {
            args.paginationOpts = effectivePagination;
        }

        // Use subscription-based query for BaseConvexClient
        return new Promise<T>((resolve, reject) => {
            const { queryToken, unsubscribe } = convexClient.subscribe(
                getFunctionName(api.convexql.engine.execute),
                args
            );

            const timeout = setTimeout(() => {
                removeHandler();
                unsubscribe();
                reject(new Error("Query timeout after 30 seconds"));
            }, 30000);

            const removeHandler = convexClient.addOnTransitionHandler(
                (transition) => {
                    const updated = transition.queries.find(
                        (q) => q.token === queryToken
                    );

                    if (
                        updated?.modification.kind === "Updated" &&
                        updated.modification.result
                    ) {
                        const result = updated.modification.result;

                        clearTimeout(timeout);
                        removeHandler();
                        unsubscribe();

                        if (result.success) {
                            resolve(result.value as T);
                        } else {
                            reject(
                                new Error(
                                    (result as { error?: string }).error ||
                                        "Query failed"
                                )
                            );
                        }
                    }
                }
            );
        });
    };

    const result = { plan } as BuiltConvexQuery;

    Object.defineProperty(result, "execute", {
        configurable: false,
        enumerable: false,
        value: execute,
        writable: false
    });

    return result;
};
