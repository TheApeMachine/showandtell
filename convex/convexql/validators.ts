import { v } from "convex/values";
import { default as schema } from "../schema";

// Runtime validator for existing table names derived from Convex schema
const tableNameValidator = v.union(
    ...Object.keys(schema.tables).map((name) => v.literal(name))
);

/**
 * Extract index names from schema tables.
 * Accesses internal Convex schema structure to build validator.
 * Note: This relies on internal Convex API structure and should be monitored
 * when upgrading Convex dependencies. If schema.tables shape changes or indexes
 * property is removed, this will need updating.
 */
const extractIndexNames = (): string[] => {
    const indexNames: string[] = [];

    for (const table of Object.values(schema.tables)) {
        // Runtime check to ensure the expected structure exists
        if (
            typeof table === "object" &&
            table !== null &&
            "indexes" in table &&
            Array.isArray((table as unknown as { indexes?: unknown[] }).indexes)
        ) {
            const indexes = (
                table as unknown as { indexes: { indexDescriptor: string }[] }
            ).indexes;
            for (const index of indexes) {
                if (
                    typeof index === "object" &&
                    index !== null &&
                    "indexDescriptor" in index &&
                    typeof index.indexDescriptor === "string"
                ) {
                    indexNames.push(index.indexDescriptor);
                }
            }
        }
    }

    if (indexNames.length === 0) {
        throw new Error(
            "Failed to extract index names from schema. The internal Convex schema structure may have changed. Please verify schema.tables shape and update this code accordingly."
        );
    }

    return indexNames;
};

const indexNameValidator = v.union(
    ...extractIndexNames().map((name) => v.literal(name))
);

export const fieldRefValidator = v.object({
    alias: v.string(),
    field: v.string()
});

export const joinValidator = v.object({
    alias: v.string(),
    foreignKey: v.optional(v.string()),
    joinTable: v.optional(tableNameValidator),
    nested: v.optional(v.array(v.any())),
    table: tableNameValidator,
    type: v.union(v.literal("direct"), v.literal("table"), v.literal("reverse"))
});

export const queryPlanValidator = v.object({
    config: v.optional(
        v.object({
            batchGrowth: v.optional(v.number()),
            debug: v.optional(v.boolean()),
            maxJoinConcurrency: v.optional(v.number()),
            maxOrFanout: v.optional(v.number()),
            maxScans: v.optional(v.number())
        })
    ),
    from: v.object({
        alias: v.string(),
        table: tableNameValidator
    }),
    index: v.optional(
        v.object({
            fields: v.union(v.array(v.string()), v.string()),
            name: indexNameValidator
        })
    ),
    joins: v.optional(v.array(joinValidator)),
    orderBy: v.optional(
        v.object({
            direction: v.union(v.literal("asc"), v.literal("desc")),
            field: fieldRefValidator
        })
    ),
    paginationOpts: v.optional(
        v.object({
            cursor: v.union(v.string(), v.null()),
            numItems: v.number()
        })
    ),
    select: v.optional(
        v.record(
            v.string(),
            v.union(fieldRefValidator, v.array(fieldRefValidator))
        )
    ),
    where: v.optional(
        v.union(
            // Simple condition
            v.object({
                field: fieldRefValidator,
                op: v.union(
                    v.literal("eq"),
                    v.literal("gt"),
                    v.literal("lt"),
                    v.literal("gte"),
                    v.literal("lte"),
                    v.literal("like"),
                    v.literal("notLike")
                ),
                type: v.literal("simple"),
                value: v.any()
            }),
            // AND condition
            v.object({
                conditions: v.array(v.any()), // Recursive, so using v.any()
                type: v.literal("and")
            }),
            // OR condition
            v.object({
                conditions: v.array(v.any()),
                type: v.literal("or")
            }),
            // NOT condition
            v.object({
                condition: v.any(),
                type: v.literal("not")
            })
        )
    )
});
