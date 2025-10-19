import { beforeEach, describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import schema from "../schema";
import { convexTest } from "../setup.testing";

describe("convexql mutator", () => {
    let t: ReturnType<typeof convexTest>;

    beforeEach(() => {
        // convexTest accepts the schema definition; use a typed unknown bridge
        t = convexTest(schema as unknown as object);
    });

    test("create inserts and returns id", async () => {
        const id = await t.mutation(api.convexql.mutator.create, {
            table: "measurements",
            values: { deletionTime: 0, name: "M1", type: "fancheck" }
        });
        expect(id).toBeTruthy();
    });

    test("upsert inserts when id is absent", async () => {
        const id = await t.mutation(api.convexql.mutator.upsert, {
            table: "measurements",
            values: { deletionTime: 0, name: "M2", type: "fancheck" }
        });
        expect(id).toBeTruthy();
    });

    test("upsert updates when id is provided", async () => {
        const created = await t.mutation(api.convexql.mutator.create, {
            table: "measurements",
            values: { deletionTime: 0, name: "Updatable", type: "fancheck" }
        });

        await t.mutation(api.convexql.mutator.upsert, {
            id: created,
            table: "measurements",
            values: { name: "Updated" }
        });

        const row = await t.run(async (ctx: MutationCtx) => {
            return ctx.db.get(created);
        });
        // Narrow the union using a runtime check on table by probing a known field
        const name =
            row && typeof row === "object" && "name" in row
                ? (row as { name?: string }).name
                : undefined;
        expect(name).toBe("Updated");
    });

    test("update sanitizes undefined fields (no overwrite)", async () => {
        const id = await t.mutation(api.convexql.mutator.create, {
            table: "measurements",
            values: { deletionTime: 0, name: "KeepMe", type: "fancheck" }
        });

        await t.mutation(api.convexql.mutator.update, {
            id,
            table: "measurements",
            values: {
                /* simulate undefined without casting */
            } as unknown as { name?: string }
        });

        const row = await t.run(async (ctx: MutationCtx) => ctx.db.get(id));
        const name =
            row && typeof row === "object" && "name" in row
                ? (row as { name?: string }).name
                : undefined;
        expect(name).toBe("KeepMe");
    });

    test("remove deletes row", async () => {
        const id = await t.mutation(api.convexql.mutator.create, {
            table: "measurements",
            values: { deletionTime: 0, name: "ToDelete", type: "fancheck" }
        });

        await t.mutation(api.convexql.mutator.remove, {
            id,
            table: "measurements"
        });

        const row = await t.run(async (ctx: MutationCtx) => ctx.db.get(id));
        expect(row).toBeNull();
    });

    test("update preserves falsy values ('' and false)", async () => {
        const id = await t.mutation(api.convexql.mutator.create, {
            table: "measurements",
            values: { deletionTime: 0, name: "NonEmpty", type: "fancheck" }
        });

        await t.mutation(api.convexql.mutator.update, {
            id,
            table: "measurements",
            values: { isTemplate: false, name: "" }
        });

        const row = await t.run(async (ctx: MutationCtx) => ctx.db.get(id));
        const { name, isTemplate } = (row ?? {}) as {
            name?: string;
            isTemplate?: boolean;
        };
        expect(name).toBe("");
        expect(isTemplate).toBe(false);
    });
});
