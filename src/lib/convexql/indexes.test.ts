import type { TableNames } from "convex/_generated/dataModel";
import * as indexes from "convex/convexql/indexes";
import { autoChooseIndex, scoreIndex } from "convex/convexql/indexes";
import type { QueryPlan, RequestCache } from "convex/convexql/types";
import { describe, expect, it } from "vitest";

const basePlan = (
    where?: QueryPlan["where"],
    order?: QueryPlan["orderBy"]
): QueryPlan => ({
    from: { alias: "t", table: "users" as TableNames },
    orderBy: order,
    where
});

describe("indexes.scoreIndex", () => {
    it("matches eq prefix regardless of WHERE condition order", () => {
        const plan = basePlan({
            conditions: [
                {
                    field: { alias: "t", field: "b" },
                    op: "eq",
                    type: "simple",
                    value: 2
                },
                {
                    field: { alias: "t", field: "a" },
                    op: "eq",
                    type: "simple",
                    value: 1
                }
            ],
            type: "and"
        });

        const idx = { fields: ["a", "b"], name: "by_a_b" };
        const { eqPrefix, hasRange, orderOk, score } = scoreIndex(idx, plan);
        expect(eqPrefix).toBe(2);
        expect(hasRange).toBe(false);
        expect(orderOk).toBe(true);
        expect(score).toBeGreaterThan(0);
    });
});

describe("indexes.autoChooseIndex", () => {
    it("prefers narrower index when scores tie", async () => {
        const plan = basePlan({
            field: { alias: "t", field: "a" },
            op: "eq",
            type: "simple",
            value: 1
        });

        const cache = { docs: new Map(), indexDefs: new Map() } as RequestCache;
        cache.indexDefs.set("users" as TableNames, [
            { fields: ["a", "b", "c"], name: "wide" },
            { fields: ["a", "b"], name: "narrow" }
        ]);

        const best = autoChooseIndex(plan, cache);
        expect(best?.name).toBe("narrow");
        // assert real export exists
        expect(typeof indexes.listIndexDefs).toBe("function");
    });

    it("returns undefined when no index matches the plan", () => {
        const plan = basePlan({
            field: { alias: "t", field: "nonExistentField" },
            op: "eq",
            type: "simple",
            value: 1
        });

        const cache = { docs: new Map(), indexDefs: new Map() } as RequestCache;
        cache.indexDefs.set("users" as TableNames, [
            { fields: ["a", "b"], name: "by_a_b" },
            { fields: ["c", "d"], name: "by_c_d" }
        ]);

        const best = autoChooseIndex(plan, cache);
        expect(best).toBeUndefined();
    });

    it("prefers indexes that support range filters for range queries", () => {
        const plan = basePlan({
            conditions: [
                {
                    field: { alias: "t", field: "a" },
                    op: "eq",
                    type: "simple",
                    value: 1
                },
                {
                    field: { alias: "t", field: "b" },
                    op: "gt",
                    type: "simple",
                    value: 10
                }
            ],
            type: "and"
        });

        const cache = { docs: new Map(), indexDefs: new Map() } as RequestCache;
        cache.indexDefs.set("users" as TableNames, [
            { fields: ["a", "b"], name: "by_a_b" },
            { fields: ["a"], name: "by_a_only" }
        ]);

        const best = autoChooseIndex(plan, cache);
        // Should prefer index that includes both fields for range query
        expect(best?.name).toBe("by_a_b");
    });

    it("scores indexes with order-by compatibility higher", () => {
        const plan = basePlan(
            {
                field: { alias: "t", field: "a" },
                op: "eq",
                type: "simple",
                value: 1
            },
            { direction: "asc" as const, field: { alias: "t", field: "b" } }
        );

        const cache = { docs: new Map(), indexDefs: new Map() } as RequestCache;
        cache.indexDefs.set("users" as TableNames, [
            { fields: ["a", "b"], name: "by_a_b" },
            { fields: ["a", "c"], name: "by_a_c" }
        ]);

        const best = autoChooseIndex(plan, cache);
        // Should prefer index that maintains order-by field
        expect(best?.name).toBe("by_a_b");
    });

    it("handles multiple range conditions with combined penalties", () => {
        const plan = basePlan({
            conditions: [
                {
                    field: { alias: "t", field: "a" },
                    op: "gte",
                    type: "simple",
                    value: 1
                },
                {
                    field: { alias: "t", field: "a" },
                    op: "lte",
                    type: "simple",
                    value: 100
                }
            ],
            type: "and"
        });

        const cache = { docs: new Map(), indexDefs: new Map() } as RequestCache;
        cache.indexDefs.set("users" as TableNames, [
            { fields: ["a"], name: "by_a" },
            { fields: ["b"], name: "by_b" }
        ]);

        const best = autoChooseIndex(plan, cache);
        // Should find the index that supports range on field 'a'
        expect(best?.name).toBe("by_a");
    });
});
