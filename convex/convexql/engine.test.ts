import type { Doc, TableNames } from "convex/_generated/dataModel";
import type { PaginationResult } from "convex/server";
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { query as convexQuery } from "../../app/lib/convexql/query";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import schema from "../schema";
import { compile, executeJoins } from "./engine";
import { applyOptimization, createRequestCache } from "./optimize";
import { eq } from "./types";

type TestHarness = ReturnType<typeof convexTest>;

type CompileResult =
    | Doc<TableNames>[]
    | (PaginationResult<Doc<TableNames>> & { telemetry?: unknown });

/**
 * Helper to validate both paginated and non-paginated query results.
 * @param result The result from compile()
 * @param expectations Options for validation
 */
function assertResult<T = Doc<TableNames>>(
    result: CompileResult,
    expectations: {
        minLength?: number;
        predicate?: (item: T) => boolean;
        message?: string;
    } = {}
): void {
    const { minLength = 0, predicate, message } = expectations;

    if ("page" in result) {
        // Paginated result
        expect(result.page).toBeDefined();
        if (minLength > 0) {
            expect(result.page.length).toBeGreaterThanOrEqual(minLength);
        }
        if (predicate) {
            const found = result.page.some((item) => predicate(item as T));
            expect(found).toBe(true);
        }
    } else {
        // Non-paginated result
        expect(Array.isArray(result)).toBe(true);
        if (minLength > 0) {
            expect(result.length).toBeGreaterThanOrEqual(minLength);
        }
        if (predicate) {
            const found = result.some((item) => predicate(item as T));
            expect(found).toBe(true);
        }
    }
}

/**
 * Helper to validate nested joins in onboarding results
 */
function validateNestedJoins(
    result: CompileResult,
    onboardingId: string,
    validator: (step: Record<string, unknown>) => void
): void {
    const items = "page" in result ? result.page : result;
    const onboarding = items.find((o) => o._id === onboardingId);

    expect(onboarding).toBeDefined();
    if (!onboarding || !("s" in onboarding)) return;

    const steps = onboarding.s as Array<Record<string, unknown>>;
    expect(Array.isArray(steps)).toBe(true);
    expect(steps.length).toBeGreaterThan(0);

    validator(steps[0]);
}

describe("ConvexQL Engine", () => {
    let t: TestHarness;

    beforeEach(() => {
        const modules = import.meta.glob("../**/*.*s");
        t = convexTest(schema, modules);
    });

    describe("Query Builder", () => {
        test("builds simple query plan", () => {
            const { plan } = convexQuery((q) => q.from({ u: "users" }).build());

            expect(plan.from.table).toBe("users");
            expect(plan.from.alias).toBe("u");
        });

        test("builds query with where condition", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .where(({ u }) => ({
                        field: u("email"),
                        op: "eq" as const,
                        type: "simple" as const,
                        value: "test@example.com"
                    }))
                    .build()
            );

            expect(plan.where).toBeDefined();
            if (plan.where && plan.where.type === "simple") {
                expect(plan.where.op).toBe("eq");
                expect(plan.where.value).toBe("test@example.com");
            }
        });

        test("builds query with orderBy", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .orderBy(({ u }) => u("_creationTime"), "desc")
                    .build()
            );

            expect(plan.orderBy).toBeDefined();
            expect(plan.orderBy?.direction).toBe("desc");
        });

        test("builds query with select", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .select(({ u }) => ({
                        email: u("email"),
                        id: u("_id")
                    }))
                    .build()
            );

            expect(plan.select).toBeDefined();
            expect(plan.select?.id).toEqual({ alias: "u", field: "_id" });
            expect(plan.select?.email).toEqual({ alias: "u", field: "email" });
        });

        test("builds query with pagination", () => {
            const { plan } = convexQuery((q) =>
                q.from({ u: "users" }).paginate(25)
            );

            expect(plan.paginationOpts).toBeDefined();
            expect(plan.paginationOpts?.numItems).toBe(25);
        });

        test("builds query with join", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .join({ a: "accounts" })
                    .select(({ u, a }) => ({
                        accountName: a("name"),
                        name: u("name")
                    }))
                    .build()
            );

            expect(plan.joins).toBeDefined();
            expect(plan.joins?.length).toBe(1);
            expect(plan.joins?.[0].alias).toBe("a");
            expect(plan.joins?.[0].table).toBe("accounts");
        });

        test("prunes unused joins (optimization)", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .join({ a: "accounts" })
                    .select(({ u }) => ({
                        name: u("name")
                    }))
                    .build()
            );

            // Apply optimization to prune unused joins
            const optimizedPlan = applyOptimization(plan, createRequestCache());

            // Join should be pruned since it's not used in select or where
            expect(optimizedPlan.joins).toBeUndefined();
        });
    });

    describe("Index Optimization", () => {
        test("auto-selects index for equality condition", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .where(({ u }) => ({
                        field: u("email"),
                        op: "eq" as const,
                        type: "simple" as const,
                        value: "test@example.com"
                    }))
                    .build()
            );

            // Apply optimization to select index
            const optimizedPlan = applyOptimization(plan, createRequestCache());

            // Should select an index that includes email field
            expect(optimizedPlan.index).toBeDefined();
        });

        test("selects compatible index for orderBy", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ m: "measurements" })
                    .orderBy(({ m }) => m("_creationTime"), "desc")
                    .build()
            );

            // Apply optimization to select index
            const optimizedPlan = applyOptimization(plan, createRequestCache());

            expect(optimizedPlan.index).toBeDefined();
        });
    });

    describe("Query Execution", () => {
        test("executes simple query with pagination", async () => {
            // Create test data
            const userId = await t.run(async (ctx: MutationCtx) => {
                return await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "query.test@example.com",
                    firstName: "Query",
                    lastName: "Test"
                });
            });

            const { plan } = convexQuery((q) =>
                q.from({ u: "users" }).paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected to find the inserted user in results",
                minLength: 1,
                predicate: (u) => u._id === userId
            });
        });

        test("executes query with where condition", async () => {
            const testEmail = "where.test@example.com";

            await t.run(async (ctx: MutationCtx) => {
                await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: testEmail,
                    firstName: "Where",
                    lastName: "Test"
                });
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .where(({ u }) => ({
                        field: u("email"),
                        op: "eq" as const,
                        type: "simple" as const,
                        value: testEmail
                    }))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: `Expected to find user with email ${testEmail}`,
                minLength: 1,
                predicate: (user) => "email" in user && user.email === testEmail
            });

            // Additional validation for all items in paginated results
            if ("page" in result) {
                result.page.forEach((user) => {
                    if ("email" in user) {
                        expect(user.email).toBe(testEmail);
                    }
                });
            }
        });

        test("executes query with select (field projection)", async () => {
            await t.run(async (ctx: MutationCtx) => {
                await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "select.test@example.com",
                    firstName: "Select",
                    lastName: "Test"
                });
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .select(({ u }) => ({
                        email: u("email"),
                        id: u("_id")
                    }))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected result to have both id and email properties",
                minLength: 1,
                predicate: (item) => "id" in item && "email" in item
            });
        });
    });

    describe("Join Execution", () => {
        test("executes direct foreign key join", async () => {
            const { postId } = await t.run(async (ctx: MutationCtx) => {
                const userId = await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "join.test@example.com",
                    firstName: "Join",
                    lastName: "Test"
                });

                const postId = await ctx.db.insert("posts", {
                    body: "Test post",
                    deletionTime: 0,
                    userId
                });

                return { postId };
            });

            const { plan } = convexQuery((q) =>
                q.from({ p: "posts" }).join({ u: "users" }).paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected to find the inserted post in results",
                minLength: 1,
                predicate: (p) => p._id === postId
            });
        });

        test("executes many-to-many join through join table", async () => {
            const { userId, accountId } = await t.run(
                async (ctx: MutationCtx) => {
                    const userId = await ctx.db.insert("users", {
                        deletionTime: 0,
                        email: "m2m.test@example.com",
                        firstName: "M2M",
                        lastName: "Test"
                    });

                    const accountId = await ctx.db.insert("accounts", {
                        deletionTime: 0,
                        email: "m2m.account@example.com",
                        name: "M2M Account"
                    });

                    // Create join table record
                    await ctx.db.insert("users_to_accounts", {
                        accountsId: accountId,
                        usersId: userId
                    });

                    return { accountId, userId };
                }
            );

            const { plan } = convexQuery((q) =>
                q.from({ u: "users" }).join({ a: "accounts" }).paginate(10)
            );

            const result = await t.run(async (ctx: QueryCtx) => {
                const baseResult = await compile(ctx, plan);
                if (!("page" in baseResult)) {
                    throw new Error("Expected paginated result for join test");
                }
                // Manually execute joins for testing
                return await executeJoins(ctx, baseResult, plan);
            });

            const user = result.page.find((u) => u._id === userId);
            expect(user).toBeDefined();
            // The joined accounts should be present at top level (flattened from __joined)
            if (user && "a" in user) {
                const accounts = user.a;
                expect(Array.isArray(accounts)).toBe(true);
                expect(
                    accounts.some(
                        (a: { _id?: unknown }) => a && a._id === accountId
                    )
                ).toBe(true);
            }
        });

        test("join returns empty array when no related records exist", async () => {
            const userId = await t.run(async (ctx: MutationCtx) => {
                return await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "nojoin.test@example.com",
                    firstName: "NoJoin",
                    lastName: "Test"
                });
            });

            const { plan } = convexQuery((q) =>
                q.from({ u: "users" }).join({ a: "accounts" }).paginate(10)
            );

            const result = await t.run(async (ctx: QueryCtx) => {
                const baseResult = await compile(ctx, plan);
                if (!("page" in baseResult)) {
                    throw new Error("Expected paginated result for join test");
                }
                return await executeJoins(ctx, baseResult, plan);
            });

            const user = result.page.find((u) => u._id === userId);
            expect(user).toBeDefined();
            // The joined data should be at top level (flattened from __joined)
            if (user && "a" in user) {
                expect(Array.isArray(user.a)).toBe(true);
                expect((user.a as Array<unknown>).length).toBe(0);
            }
        });
    });

    describe("Multiple Nested Joins", () => {
        test("executes query with multiple sibling nested joins", async () => {
            const { onboardingId } = await t.run(async (ctx: MutationCtx) => {
                // Create required account and user
                const accountId = await ctx.db.insert("accounts", {
                    deletionTime: 0,
                    email: "nested.account@example.com",
                    name: "Test Account"
                });

                const userId = await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "nested.test@example.com",
                    firstName: "Nested",
                    lastName: "Test"
                });

                // Create an onboarding
                const onboardingId = await ctx.db.insert("onboardings", {
                    accountId,
                    deletionTime: 0,
                    userId
                });

                // Create a measurement
                const measurementId = await ctx.db.insert("measurements", {
                    deletionTime: 0,
                    name: "Test Measurement",
                    type: "poll"
                });

                // Create a post
                const postId = await ctx.db.insert("posts", {
                    body: "Test post content",
                    deletionTime: 0,
                    userId
                });

                // Create onboarding step with both measurement and post
                await ctx.db.insert("onboardingSteps", {
                    dayOffset: 0,
                    deletionTime: 0,
                    measurementId,
                    onboardingId,
                    postId,
                    type: "post"
                });

                return { onboardingId };
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ o: "onboardings" })
                    .join({ s: "onboardingSteps" }, (join) =>
                        join.nested({ m: "measurements", p: "posts" })
                    )
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected to find the inserted onboarding in results",
                minLength: 1,
                predicate: (o) => o._id === onboardingId
            });

            // Validate nested joins
            validateNestedJoins(result, onboardingId, (step) => {
                // Verify both nested joins are present
                expect(step).toHaveProperty("m");
                expect(step).toHaveProperty("p");

                // Verify the nested data is correct
                if ("m" in step) {
                    expect(step.m).toBeDefined();
                    expect((step.m as Record<string, unknown>).name).toBe(
                        "Test Measurement"
                    );
                }

                if ("p" in step) {
                    expect(step.p).toBeDefined();
                    expect((step.p as Record<string, unknown>).body).toBe(
                        "Test post content"
                    );
                }
            });
        });

        test("returns onboarding even when it has no steps", async () => {
            const { onboardingId } = await t.run(async (ctx: MutationCtx) => {
                const accountId = await ctx.db.insert("accounts", {
                    deletionTime: 0,
                    email: "empty.account@example.com",
                    name: "Empty Account"
                });

                const userId = await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "empty.test@example.com",
                    firstName: "Empty",
                    lastName: "Test"
                });

                // Create an onboarding with NO steps
                const onboardingId = await ctx.db.insert("onboardings", {
                    accountId,
                    deletionTime: 0,
                    userId
                });

                return { onboardingId };
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ o: "onboardings" })
                    .join({ s: "onboardingSteps" }, (join) =>
                        join.nested({ m: "measurements", p: "posts" })
                    )
                    .where(({ o }) => eq(o("_id"), onboardingId))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected to find the onboarding even without steps",
                minLength: 1,
                predicate: (o) => o._id === onboardingId
            });

            // Additional validation for paginated results
            if ("page" in result) {
                expect(result.page.length).toBe(1);
                const onboarding = result.page[0];
                expect(onboarding._id).toBe(onboardingId);

                // Steps should be an empty array
                if ("s" in onboarding) {
                    const steps = onboarding.s as Array<
                        Record<string, unknown>
                    >;
                    expect(Array.isArray(steps)).toBe(true);
                    expect(steps.length).toBe(0);
                }
            } else {
                // Non-paginated result validation
                const onboarding = result.find((o) => o._id === onboardingId);
                expect(onboarding).toBeDefined();
                if (onboarding && "s" in onboarding) {
                    expect(Array.isArray(onboarding.s)).toBe(true);
                    expect((onboarding.s as Array<unknown>).length).toBe(0);
                }
            }
        });

        test("handles steps with null foreign keys", async () => {
            const { onboardingId } = await t.run(async (ctx: MutationCtx) => {
                const accountId = await ctx.db.insert("accounts", {
                    deletionTime: 0,
                    email: "null.account@example.com",
                    name: "Null Account"
                });

                const userId = await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "null.test@example.com",
                    firstName: "Null",
                    lastName: "Test"
                });

                const onboardingId = await ctx.db.insert("onboardings", {
                    accountId,
                    deletionTime: 0,
                    userId
                });

                // Create step with NO measurement or post IDs
                await ctx.db.insert("onboardingSteps", {
                    dayOffset: 0,
                    deletionTime: 0,
                    onboardingId,
                    type: "checklist"
                });

                return { onboardingId };
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ o: "onboardings" })
                    .join({ s: "onboardingSteps" }, (join) =>
                        join.nested({ m: "measurements", p: "posts" })
                    )
                    .where(({ o }) => eq(o("_id"), onboardingId))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message:
                    "Expected to find the onboarding with null foreign keys",
                minLength: 1,
                predicate: (o) => o._id === onboardingId
            });

            // Additional validation for paginated results
            if ("page" in result) {
                expect(result.page.length).toBe(1);
                const onboarding = result.page[0];

                if ("s" in onboarding) {
                    const steps = onboarding.s as Array<
                        Record<string, unknown>
                    >;
                    expect(steps.length).toBe(1);

                    const step = steps[0];
                    // Both joins should be present but null
                    expect(step).toHaveProperty("m");
                    expect(step).toHaveProperty("p");
                    expect(step.m).toBeNull();
                    expect(step.p).toBeNull();
                }
            } else {
                // Non-paginated result validation
                const onboarding = result.find((o) => o._id === onboardingId);
                expect(onboarding).toBeDefined();
                if (onboarding && "s" in onboarding) {
                    const steps = onboarding.s as Array<
                        Record<string, unknown>
                    >;
                    expect(steps.length).toBe(1);
                    expect(steps[0]).toHaveProperty("m");
                    expect(steps[0]).toHaveProperty("p");
                }
            }
        });

        test("sibling joins are at the correct nesting level in plan", () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ o: "onboardings" })
                    .join({ s: "onboardingSteps" }, (join) =>
                        join.nested({ m: "measurements", p: "posts" })
                    )
                    .paginate(10)
            );

            // Verify the join structure
            expect(plan.joins).toBeDefined();
            expect(plan.joins?.length).toBe(1);

            const stepsJoin = plan.joins?.[0];
            expect(stepsJoin?.alias).toBe("s");
            expect(stepsJoin?.table).toBe("onboardingSteps");

            // Verify measurements and posts are sibling nested joins
            expect(stepsJoin?.nested).toBeDefined();
            expect(stepsJoin?.nested?.length).toBe(2);

            const nestedAliases = stepsJoin?.nested?.map((j) => j.alias).sort();
            expect(nestedAliases).toEqual(["m", "p"]);

            // Verify they are at the same level (siblings), not one nested under the other
            const measurementsJoin = stepsJoin?.nested?.find(
                (j) => j.alias === "m"
            );
            const postsJoin = stepsJoin?.nested?.find((j) => j.alias === "p");

            expect(measurementsJoin?.nested).toBeUndefined();
            expect(postsJoin?.nested).toBeUndefined();
        });
    });

    describe("Join Alias Validation", () => {
        test("rejects reserved alias __joined", () => {
            expect(() => {
                convexQuery((q) =>
                    q
                        .from({ u: "users" })
                        .join({ __joined: "accounts" })
                        .paginate(10)
                );
            }).toThrow('Join alias "__joined" is reserved');
        });
    });

    describe("Complex Queries", () => {
        test("executes query with joins and select", async () => {
            await t.run(async (ctx: MutationCtx) => {
                const userId = await ctx.db.insert("users", {
                    deletionTime: 0,
                    email: "complex.test@example.com",
                    firstName: "Complex",
                    lastName: "Test"
                });

                await ctx.db.insert("posts", {
                    body: "Complex query test",
                    deletionTime: 0,
                    userId
                });
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ p: "posts" })
                    .join({ u: "users" })
                    .select(({ p }) => ({
                        body: p("body"),
                        id: p("_id")
                    }))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected result to have both id and body properties",
                minLength: 1,
                predicate: (post) => "id" in post && "body" in post
            });
        });

        test("executes query with where, orderBy, and pagination", async () => {
            await t.run(async (ctx: MutationCtx) => {
                for (let i = 0; i < 5; i++) {
                    await ctx.db.insert("users", {
                        deletionTime: 0,
                        email: `pagination${i}@example.com`,
                        firstName: "Page",
                        lastName: `Test${i}`
                    });
                }
            });

            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .orderBy(({ u }) => u("_creationTime"), "desc")
                    .paginate(3)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan, {
                    cursor: null,
                    numItems: 3
                });
            });

            assertResult(result, {
                message:
                    "Expected paginated results to contain users with email",
                minLength: 1,
                predicate: (u) => "email" in u && typeof u.email === "string"
            });

            // Additional pagination-specific validation
            if ("page" in result) {
                expect(result.page.length).toBeLessThanOrEqual(3);
                expect(result.continueCursor).toBeDefined();
            } else {
                expect(result.length).toBeLessThanOrEqual(3);
            }
        });
    });

    describe("Edge Cases", () => {
        test("handles empty result set", async () => {
            const { plan } = convexQuery((q) =>
                q
                    .from({ u: "users" })
                    .where(({ u }) => ({
                        field: u("email"),
                        op: "eq" as const,
                        type: "simple" as const,
                        value: "nonexistent@example.com"
                    }))
                    .paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            if ("page" in result) {
                expect(result.page).toEqual([]);
            } else {
                expect(result).toEqual([]);
            }
        });

        test("handles null foreign key in direct join", async () => {
            await t.run(async (ctx: MutationCtx) => {
                await ctx.db.insert("posts", {
                    body: "Post without user",
                    deletionTime: 0
                    // userId is optional and omitted
                });
            });

            const { plan } = convexQuery((q) =>
                q.from({ p: "posts" }).join({ u: "users" }).paginate(10)
            );

            const result: CompileResult = await t.run(async (ctx: QueryCtx) => {
                return await compile(ctx, plan);
            });

            assertResult(result, {
                message: "Expected to find post with null foreign key",
                minLength: 1,
                predicate: (p) => "body" in p && p.body === "Post without user"
            });
        });
    });
});
