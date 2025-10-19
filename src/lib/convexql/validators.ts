import { v } from "convex/values";

export const fieldRefValidator = v.object({
    alias: v.string(),
    field: v.string()
});

export const joinValidator = v.object({
    alias: v.string(),
    foreignKey: v.optional(v.string()),
    joinTable: v.optional(v.string()),
    nested: v.optional(v.array(v.any())), // Recursive type
    table: v.string(),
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
        table: v.string()
    }),
    index: v.optional(
        v.object({
            fields: v.union(v.array(v.string()), v.string()),
            name: v.string()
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
