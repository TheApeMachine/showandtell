import { Store } from "@tanstack/react-store";
import type { Id } from "convex/_generated/dataModel";
import { query } from "@/lib/convexql/query";
import { eq } from "@/lib/convexql/types";
import { createCollectionContext } from "@/providers/collection";
import {
    BaseCollection,
    type BaseCollectionInstance,
    ReactiveValue
} from "./base";
import type { ReactiveValueType } from "./types";

const queries = {
    subordinates: (userId: Id<"users">) =>
        query((q) =>
            q
                .from({ orgRelation: "orgRelations" })
                .join({ user: "users" })
                .where(({ orgRelation }) =>
                    eq(orgRelation("parentUserId"), userId)
                )
                .limit(100)
        ),
    user: () => query((q) => q.from({ user: "users" }).limit(1))
};

/**
 * Type-safe store state for the user collection.
 */
export interface UserStoreState {
    user: ReactiveValueType<User>;
    subordinates: ReactiveValueType<User[]>;
    users: ReactiveValueType<User[]>;
    selectedGroupIds: ReactiveValueType<Id<"groups">[]>;
    selectedAccountId: ReactiveValueType<Id<"accounts"> | null>;
    customProfileFields: ReactiveValueType<CustomField[]>;
    showEditDialog: ReactiveValueType<boolean>;
}

/**
 * Typed read function for the user collection.
 * Use this to get proper type inference without manual casting.
 *
 * @example
 * const read = state.read as TypedUserRead;
 * const user = use(read("user.user")); // Proper type inference
 */
export type TypedUserRead = CreateTypedRead<"user", UserStoreState>;

/**
 * UserCollection is a reactive data structure, designed to decouple
 * the state and data management from the UI components.
 *
 * It is designed to be entirely framework agnostic in such a way
 * that it can optionally be pushed into a worker.
 */
export interface UserCollection {
    user: ReturnType<typeof ReactiveValue>;
    subordinates: ReturnType<typeof ReactiveValue>;
    users: ReturnType<typeof ReactiveValue>;
    selectedGroupIds: ReturnType<typeof ReactiveValue>;
    selectedAccountId: ReturnType<typeof ReactiveValue>;
    showEditDialog: ReturnType<typeof ReactiveValue>;
}

export const [UserCollectionProvider, useUserCollectionData] =
    createCollectionContext<UserCollection>();

let userCollectionInstance: BaseCollectionInstance | null = null;

export const userCollection = (): BaseCollectionInstance => {
    if (userCollectionInstance) {
        return userCollectionInstance;
    }
    const base = BaseCollection();

    if (base.hasStore("user")) {
        return base;
    }

    base.addStore(
        "user",
        new Store({
            customProfileFields: ReactiveValue([]),
            selectedAccountId: ReactiveValue<Id<"accounts"> | null>(null),
            selectedGroupIds: ReactiveValue<Id<"groups">[]>([]),
            showEditDialog: ReactiveValue<boolean>(false),
            subordinates: ReactiveValue(),
            user: ReactiveValue(),
            users: ReactiveValue([])
        })
    );

    base.addQueries(queries);

    userCollectionInstance = base;
    return base;
};

/**
 * Reset the user collection singleton instance for testing purposes.
 * This should only be used in tests to ensure a clean state.
 */
export const resetUserCollection = (): void => {
    userCollectionInstance = null;
};

export default UserCollectionProvider;
