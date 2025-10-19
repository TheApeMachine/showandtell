import type { TableNames } from "convex/_generated/dataModel";
import { executeWhere } from "convex/convexql/conditions";
import type { QueryPlan } from "convex/convexql/types";
import { describe, expect, it } from "vitest";

// We can only validate that executeWhere applies ops in order by observing behavior through a mock builder
type MockRangeBuilder = {
    eq: (f: string, v: unknown) => MockRangeBuilder;
    gt: (f: string, v: unknown) => MockRangeBuilder;
    gte: (f: string, v: unknown) => MockRangeBuilder;
    lt: (f: string, v: unknown) => MockRangeBuilder;
    lte: (f: string, v: unknown) => MockRangeBuilder;
};

function makeBuilder() {
    const calls: Array<{ op: string; field: string; value: unknown }> = [];
    const b: MockRangeBuilder = {
        eq: (f: string, v: unknown) => {
            calls.push({ field: f, op: "eq", value: v });
            return b;
        },
        gt: (f: string, v: unknown) => {
            calls.push({ field: f, op: "gt", value: v });
            return b;
        },
        gte: (f: string, v: unknown) => {
            calls.push({ field: f, op: "gte", value: v });
            return b;
        },
        lt: (f: string, v: unknown) => {
            calls.push({ field: f, op: "lt", value: v });
            return b;
        },
        lte: (f: string, v: unknown) => {
            calls.push({ field: f, op: "lte", value: v });
            return b;
        }
    };
    return { builder: b, calls };
}

describe("conditions.executeWhere", () => {
    it("applies eq then range and stops", () => {
        const plan: QueryPlan = {
            from: { alias: "t", table: "users" as TableNames },
            where: {
                conditions: [
                    {
                        field: { alias: "t", field: "a" },
                        op: "eq",
                        type: "simple",
                        value: 1
                    },
                    {
                        field: { alias: "t", field: "b" },
                        op: "gte",
                        type: "simple",
                        value: 10
                    },
                    {
                        field: { alias: "t", field: "c" },
                        op: "eq",
                        type: "simple",
                        value: 3
                    }
                ],
                type: "and"
            }
        };
        const { builder, calls } = makeBuilder();
        executeWhere(builder, plan, ["a", "b", "c"]);
        expect(calls.map((c) => c.op)).toEqual(["eq", "gte"]);
        expect(calls[0].field).toBe("a");
        expect(calls[1].field).toBe("b");
    });
});
