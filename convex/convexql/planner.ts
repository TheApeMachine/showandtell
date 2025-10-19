import {
    extractIdEqValue,
    extractJoinedForeignKeyEqValue,
    extractJoinedIdEqValue,
    extractOrFanout
} from "./optimize";
import type { ExecutionStrategy, QueryPlan } from "./types";

export const determineExecutionStrategy = (
    plan: QueryPlan
): ExecutionStrategy => {
    // Fast path: eq(joined_alias._id, value)
    const joinedIdEq = extractJoinedIdEqValue(plan.where, plan.from.alias);
    if (joinedIdEq) {
        const join = plan.joins?.find((j) => j.alias === joinedIdEq.alias);
        if (join?.type === "table") {
            return { plan, type: "join_table_first_single" };
        }
        if (join?.type === "reverse") {
            return { plan, type: "reverse_id_eq" };
        }
    }

    // Fast path: eq(joined_alias.foreignKey, value) for join table optimization
    const joinedForeignKeyEq = extractJoinedForeignKeyEqValue(
        plan.where,
        plan.from.alias,
        plan.joins || []
    );
    if (joinedForeignKeyEq) {
        const join = plan.joins?.find(
            (j) => j.alias === joinedForeignKeyEq.alias
        );
        if (join?.type === "table") {
            return { plan, type: "join_table_first_single" };
        }
    }

    // get_by_id: eq(_id, value) on base table
    if (extractIdEqValue(plan.where, plan.from.alias)) {
        return { plan, type: "get_by_id" };
    }

    // or_fanout: OR(eq(field, a), eq(field, b), ...) on first index field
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
    if (orValues && orValues.length > 1) {
        return { plan, type: "or_fanout" };
    }

    // join_table_or: M:N join with OR filter on joined table
    const tableJoin = plan.joins?.find((j) => j.type === "table");
    const hasOrOnJoin =
        plan.where?.type === "and" &&
        plan.where.conditions.some(
            (c) =>
                c.type === "or" &&
                c.conditions.every(
                    (sc) =>
                        sc.type === "simple" &&
                        sc.field.alias === tableJoin?.alias &&
                        sc.field.field === "_id" &&
                        sc.op === "eq"
                )
        );
    if (tableJoin && hasOrOnJoin && plan.where) {
        return { plan, type: "join_table_or" };
    }

    // Default: indexed_scan
    return { plan, type: "indexed_scan" };
};
