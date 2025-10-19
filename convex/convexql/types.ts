import type { DataModel, Doc, TableNames } from "convex/_generated/dataModel";
import type {
    GenericFieldPaths,
    GenericIndexFields,
    IndexNames,
    NamedTableInfo,
    PaginationResult
} from "convex/server";
import type { GenericId, Value } from "convex/values";
import type { QueryTelemetry } from "./telemetry";

/**
 * Paginated query type - the result of paginator().query().withIndex().order()
 */
export type PaginatedQuery = {
    paginate: (opts: {
        cursor: string | null;
        numItems: number;
    }) => Promise<PaginationResult<Doc<TableNames>>>;
};

export type LimitedResult =
    | (Doc<TableNames> & { telemetry?: QueryTelemetry })
    | (Doc<TableNames>[] & { telemetry?: QueryTelemetry });

export type PaginatedResult = PaginationResult<Doc<TableNames>> & {
    telemetry?: QueryTelemetry;
};

export type TableAlias = {
    alias: string;
    table: TableNames;
};

export type FieldRef = {
    alias: string;
    field: GenericFieldPaths;
};

export type Join = {
    alias: string;
    table: TableNames;
    joinTable?: TableNames;
    foreignKey?: string;
    type: "direct" | "table" | "reverse";
    nested?: Join[];
};

export type QueryPlan = {
    from: TableAlias;
    select?: Record<string, FieldRef | FieldRef[]>;
    index?: {
        name: IndexNames<NamedTableInfo<DataModel, TableNames>>;
        fields: GenericIndexFields;
    };
    orderBy?: {
        field: FieldRef;
        direction: "asc" | "desc";
    };
    where?: Condition;
    joins?: Join[];
    limit?: number;
    paginationOpts?: {
        cursor: string | null;
        numItems: number;
    };
    config?: {
        maxScans?: number;
        batchGrowth?: number;
        maxOrFanout?: number;
        maxJoinConcurrency?: number;
        debug?: boolean;
    };
};

export type ExecutionStrategy =
    | {
          plan: QueryPlan;
          type: "get_by_id";
      }
    | {
          plan: QueryPlan;
          type: "many_to_many_reorder";
      }
    | {
          plan: QueryPlan;
          type: "or_fanout";
      }
    | {
          plan: QueryPlan;
          type: "join_table_or";
      }
    | {
          plan: QueryPlan;
          type: "join_table_first_single";
      }
    | {
          plan: QueryPlan;
          type: "reverse_id_eq";
      }
    | {
          plan: QueryPlan;
          type: "indexed_scan";
      };

/**
 * Condition type for where clauses
 * Can be a simple condition or a logical combination (AND/OR/NOT)
 */
export type Condition =
    | SimpleCondition
    | AndCondition
    | OrCondition
    | NotCondition;

export type SimpleCondition = {
    type: "simple";
    field: FieldRef;
    op: ConditionOperator;
    value: Value;
};

export type AndCondition = {
    type: "and";
    conditions: Condition[];
};

export type OrCondition = {
    type: "or";
    conditions: Condition[];
};

export type NotCondition = {
    type: "not";
    condition: Condition;
};

/**
 * Condition operators supported by ConvexQL
 */
export type ConditionOperator =
    | "eq"
    | "gt"
    | "lt"
    | "gte"
    | "lte"
    | "like"
    | "notLike";

const makeCondition = (
    op: ConditionOperator,
    field: FieldRef,
    value: Value
): SimpleCondition => ({
    field,
    op,
    type: "simple",
    value
});

export const eq = (field: FieldRef, value: Value) =>
    makeCondition("eq", field, value);

export const gt = (field: FieldRef, value: Value) =>
    makeCondition("gt", field, value);

export const gte = (field: FieldRef, value: Value) =>
    makeCondition("gte", field, value);

export const lt = (field: FieldRef, value: Value) =>
    makeCondition("lt", field, value);

export const lte = (field: FieldRef, value: Value) =>
    makeCondition("lte", field, value);

/**
 * Match fields containing a substring (case-sensitive).
 * Note: This uses string.includes(), not SQL LIKE pattern matching.
 *
 * @param field - The field to check
 * @param value - The substring to search for
 *
 * @example
 * // Find users with "admin" anywhere in their role
 * like(user("role"), "admin")
 *
 * @example
 * // Find posts containing specific text
 * like(post("content"), "announcement")
 */
export const like = (field: FieldRef, value: Value) =>
    makeCondition("like", field, value);

/**
 * Match fields NOT containing a substring (case-sensitive).
 * Note: This uses !string.includes(), not SQL LIKE pattern matching.
 *
 * @param field - The field to check
 * @param value - The substring that should NOT be present
 *
 * @example
 * // Find users without "test" in their email
 * notLike(user("email"), "test")
 */
export const notLike = (field: FieldRef, value: Value) =>
    makeCondition("notLike", field, value);

/**
 * Express "IN array" semantics by converting to OR conditions.
 * This is the recommended way to query for multiple possible values.
 *
 * The conversion happens at query build time, allowing the optimizer
 * to apply strategies like OR fan-out when appropriate.
 *
 * @param field - The field to check
 * @param value - Array of values to match against
 * @returns An OR condition matching any of the values
 *
 * @example
 * // Find users with "admin" OR "moderator" role
 * inArray(user("role"), ["admin", "moderator"])
 *
 * @example
 * // Find posts in multiple categories
 * inArray(post("categoryId"), [cat1Id, cat2Id, cat3Id])
 */
export const inArray = (field: FieldRef, value: ReadonlyArray<Value>) => {
    if (value.length === 0) {
        throw new Error("inArray() requires at least one value");
    }
    return or(...value.map((v) => makeCondition("eq", field, v)));
};

export const and = (...conditions: Condition[]): AndCondition => ({
    conditions,
    type: "and"
});

export const or = (...conditions: Condition[]): OrCondition => ({
    conditions,
    type: "or"
});

export const not = (condition: Condition): NotCondition => ({
    condition,
    type: "not"
});

/**
 * Helper for array-aware predicate evaluation
 * Applies predicate to single values or any element in arrays
 */
export const any = <T>(
    value: T | T[],
    predicate: (x: T) => boolean
): boolean => {
    return Array.isArray(value) ? value.some(predicate) : predicate(value);
};
/**
 * Field accessor function for building queries
 * Returns a FieldRef with alias and field information
 */
export type FieldAccessor = (field: GenericFieldPaths) => FieldRef;

/**
 * Accessors object passed to callbacks
 */
export type Accessors = Record<string, FieldAccessor>;

/**
 * JoinBuilder allows chaining nested joins
 */
export interface JoinBuilder {
    nested: (tables: Record<string, TableNames>) => JoinBuilder;
    build: () => Join;
}

/**
 * QueryBuilder interface defines the fluent API for building queries
 */
export interface QueryBuilder {
    from: (tables: Record<string, TableNames>) => QueryBuilder;
    join: (
        tables: Record<string, TableNames>,
        configureFn?: (builder: JoinBuilder) => JoinBuilder
    ) => QueryBuilder;
    orderBy: (
        fn: (accessors: Accessors) => FieldRef,
        direction?: "asc" | "desc"
    ) => QueryBuilder;
    select: (
        fn: (accessors: Accessors) => Record<string, FieldRef | FieldRef[]>
    ) => QueryBuilder;
    where: (fn: (accessors: Accessors) => Condition) => QueryBuilder;
    config: (config: {
        maxScans?: number;
        batchGrowth?: number;
        maxOrFanout?: number;
        maxJoinConcurrency?: number;
    }) => QueryBuilder;
    paginate: (limit: number) => QueryPlan;
    build: () => QueryPlan;
}

export interface RequestCache {
    indexDefs: Map<TableNames, { name: string; fields: string[] }[]>;
    docs: Map<string, Doc<TableNames> | null>;
}

/**
 * Type-safe representation of joined data
 * Maps join aliases to their corresponding documents or arrays
 */
export type JoinedData = {
    readonly [alias: string]: Doc<TableNames> | Doc<TableNames>[] | null;
};

/**
 * A Convex document extended with joined data in the __joined namespace
 * This maintains type safety while storing related documents
 */
export type DocWithJoins<T extends Doc<TableNames> = Doc<TableNames>> = T & {
    readonly __joined?: JoinedData;
};

/**
 * Type guard to check if a document has joined data
 */
export function hasJoinedData(doc: Doc<TableNames>): doc is DocWithJoins {
    return "__joined" in doc && typeof doc.__joined === "object";
}

/**
 * Type-safe field value that can be a single value or array
 * Used for accessing fields that might be arrays
 */
export type FieldValue = Value | Value[] | null | undefined;

/**
 * Type guard for GenericId
 * Relaxed check: let Convex validate the actual shape
 */
export function isGenericId(value: unknown): value is GenericId<TableNames> {
    return typeof value === "string" && value.length > 0;
}
