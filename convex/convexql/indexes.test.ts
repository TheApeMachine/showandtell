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
});
