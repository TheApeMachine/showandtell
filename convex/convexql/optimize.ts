import type { GenericFieldPaths, GenericIndexFields } from "convex/server";
import type { Value } from "convex/values";
import { autoChooseIndex } from "./indexes";
import { pruneJoins, rewriteJoinFiltersToBase } from "./joins";
import type {
    Accessors,
    Condition,
    QueryPlan,
    RequestCache,
    TableAlias
} from "./types";

export const createRequestCache = (): RequestCache => ({
    docs: new Map(),
    indexDefs: new Map()
});

/**
 * scoreIndex determines how well an index fits the query plan.
 * Higher score is better.
 *
 * @param idx - The index to score.
 * @param plan - The query plan to score against.
 * @returns Score information including the total score and compatibility.
 */
/**
 * Extract simple conditions from a condition tree (flattens AND conditions)
 */
export const extractSimpleConditions = (
    condition: Condition
): import("./types").SimpleCondition[] => {
    if (condition.type === "simple") {
        return [condition];
    } else if (condition.type === "and") {
        return condition.conditions.flatMap(extractSimpleConditions);
    }
    // For OR and NOT, we can't easily extract for index optimization
    return [];
};

/**
 * Determine which aliases are actually used in the query
 *
 * @param plan - Query plan to analyze
 * @returns Set of alias names that are referenced
 */
export const usedAliases = (plan: QueryPlan): Set<string> => {
    const used = new Set<string>();

    const walkCondition = (condition?: Condition) => {
        if (!condition) return;
        if (condition.type === "simple") {
            used.add(condition.field.alias);
        } else if (condition.type === "and" || condition.type === "or") {
            condition.conditions.forEach(walkCondition);
        } else if (condition.type === "not") {
            walkCondition(condition.condition);
        }
    };

    // Check where clause
    walkCondition(plan.where);

    // Check select clause
    if (plan.select) {
        for (const value of Object.values(plan.select)) {
            const refs = Array.isArray(value) ? value : [value];
            for (const ref of refs) {
                used.add(ref.alias);
            }
        }
    }

    // Base alias is always used
    used.add(plan.from.alias);

    return used;
};

/**
 * Check if condition contains eq(_id, value) for fast path
 *
 * @param condition - Condition to check
 * @param baseAlias - Base table alias
 * @returns ID value if found, undefined otherwise
 */
export const extractIdEqValue = (
    condition: Condition | undefined,
    baseAlias: string
): string | undefined => {
    if (!condition) return undefined;

    if (condition.type === "simple") {
        if (
            condition.field.alias === baseAlias &&
            condition.field.field === "_id" &&
            condition.op === "eq" &&
            typeof condition.value === "string"
        ) {
            return condition.value;
        }
        return undefined;
    } else if (condition.type === "and") {
        // Check all AND conditions, return first match
        for (const cond of condition.conditions) {
            const value = extractIdEqValue(cond, baseAlias);
            if (value) return value;
        }
        return undefined;
    }

    return undefined;
};

/**
 * Check if condition contains eq(joined_alias._id, value) for fast path
 *
 * @param condition - Condition to check
 * @param baseAlias - Base table alias
 * @returns Alias and ID value if found, null otherwise
 */
export const extractJoinedIdEqValue = (
    condition: Condition | undefined,
    baseAlias: string
): { alias: string; value: string } | null => {
    if (!condition) return null;

    if (condition.type === "simple") {
        if (
            condition.field.alias !== baseAlias &&
            condition.field.field === "_id" &&
            condition.op === "eq" &&
            typeof condition.value === "string"
        ) {
            return { alias: condition.field.alias, value: condition.value };
        }
        return null;
    } else if (condition.type === "and") {
        // Check all AND conditions, return first match
        for (const cond of condition.conditions) {
            const result = extractJoinedIdEqValue(cond, baseAlias);
            if (result) return result;
        }
        return null;
    }

    return null;
};

/**
 * Check if condition contains eq(joined_alias.foreignKey, value) for join table optimization
 *
 * @param condition - Condition to check
 * @param baseAlias - Base table alias
 * @param joins - Array of joins to check foreign key patterns
 * @returns Alias, field, and value if found, null otherwise
 */
export const extractJoinedForeignKeyEqValue = (
    condition: Condition | undefined,
    baseAlias: string,
    joins: Array<{ alias: string; table: string; type: string }>
): { alias: string; field: string; value: string } | null => {
    if (!condition) return null;

    if (condition.type === "simple") {
        if (
            condition.field.alias !== baseAlias &&
            condition.op === "eq" &&
            typeof condition.value === "string"
        ) {
            // Check if this field matches a foreign key pattern for any join
            const join = joins.find((j) => j.alias === condition.field.alias);
            if (join) {
                // Check if field matches foreign key pattern: {table}Id
                const expectedForeignKey = `${join.table}Id`;
                if (condition.field.field === expectedForeignKey) {
                    return {
                        alias: condition.field.alias,
                        field: condition.field.field,
                        value: condition.value
                    };
                }
            }
        }
        return null;
    } else if (condition.type === "and") {
        // Check all AND conditions, return first match
        for (const cond of condition.conditions) {
            const result = extractJoinedForeignKeyEqValue(
                cond,
                baseAlias,
                joins
            );
            if (result) return result;
        }
        return null;
    }

    return null;
};

/**
 * Extract OR fan-out values for small-OR optimization
 *
 * Detects: or(eq(field, a), eq(field, b), ...) where field is the first index field
 *
 * @param condition - Condition to analyze
 * @param baseAlias - Base table alias
 * @param firstIndexField - First field in the index
 * @param maxFanout - Maximum number of values to fan out (default 8)
 * @returns Array of values to fan out, or undefined if not applicable
 */
export const extractOrFanout = (
    condition: Condition | undefined,
    baseAlias: string,
    firstIndexField: string,
    maxFanout = 8
): Value[] | undefined => {
    if (!condition || condition.type !== "or") {
        return undefined;
    }

    const values: Value[] = [];

    for (const cond of condition.conditions) {
        if (
            cond.type === "simple" &&
            cond.field.alias === baseAlias &&
            cond.field.field === firstIndexField &&
            cond.op === "eq"
        ) {
            values.push(cond.value);
        } else {
            // Not a simple eq on the right field - can't fan out
            return undefined;
        }
    }

    if (values.length > 0 && values.length <= maxFanout) {
        return values;
    }

    return undefined;
};

/**
 * Builds field accessor functions for each table alias
 */
export const buildAccessors = (aliases: TableAlias[]): Accessors => {
    const accessors: Accessors = {};

    for (const { alias } of aliases) {
        accessors[alias] = (field: GenericFieldPaths) => ({
            alias,
            field: String(field)
        });
    }

    return accessors;
};

/**
 * Gets all table aliases from the query plan (including nested joins)
 */
export const getAllAliases = (plan: QueryPlan): TableAlias[] => {
    const aliases: TableAlias[] = [plan.from];

    const walk = (joins?: QueryPlan["joins"]) => {
        if (!joins) return;
        for (const j of joins) {
            aliases.push({ alias: j.alias, table: j.table });
            if (j.nested?.length) walk(j.nested);
        }
    };

    walk(plan.joins);

    return aliases;
};

/**
 * Applies automatic index optimization to a query plan
 * Also applies FK pushdown and join pruning
 */
export const applyOptimization = (
    q: QueryPlan,
    cache?: RequestCache
): QueryPlan => {
    // Step 1: FK pushdown - rewrite join filters to base filters
    let optimized = rewriteJoinFiltersToBase(q);

    // Step 2: Prune unused joins
    optimized = pruneJoins(optimized);

    // Step 3: Auto-select best index
    const bestIndex = autoChooseIndex(optimized, cache);

    if (bestIndex) {
        return {
            ...optimized,
            index: {
                fields: bestIndex.fields as GenericIndexFields,
                name: bestIndex.name as typeof optimized.index.name
            }
        };
    }

    return optimized;
};
