import { splitWhereByAlias } from "convex/convexql/conditions";
import type { Condition } from "convex/convexql/types";
import { describe, expect, it } from "vitest";

describe("conditions.splitWhereByAlias", () => {
    it("does not push OR that mixes aliases", () => {
        const cond: Condition = {
            conditions: [
                {
                    field: { alias: "a", field: "x" },
                    op: "eq",
                    type: "simple",
                    value: 1
                },
                {
                    field: { alias: "b", field: "y" },
                    op: "eq",
                    type: "simple",
                    value: 2
                }
            ],
            type: "or"
        };

        const { pre, post } = splitWhereByAlias(cond, "a");
        expect(pre).toBeUndefined();
        expect(post).toBe(cond);
    });
});
