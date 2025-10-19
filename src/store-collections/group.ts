import { Store } from "@tanstack/react-store";
import type { Doc } from "convex/_generated/dataModel";
import type { CreateTypedRead } from "@/lib/collection-types";
import { query } from "@/lib/convexql/query";
import { and, eq, inArray } from "@/lib/convexql/types";
import { BadRequestError } from "@/lib/ff/error";
import { createCollectionContext } from "@/providers/collection";
import {
    BaseCollection,
    type BaseCollectionInstance,
    ReactiveValue
} from "./base";
import type { ReactiveValueType } from "./types";

export interface GroupCollectionState {
    groups: ReactiveValueType<Doc<"groups">[]>;
    public: ReactiveValueType<Doc<"groups">[]>;
}

const queries = {
    groups: {
        dependencies: {
            user: "user.user"
        },
        query: ({ user }: { user: Doc<"users"> | null }) => {
            if (!user?._id) {
                throw new BadRequestError("User ID is required");
            }
            return query((q) =>
                q
                    .from({ g: "groups" })
                    .join({ u: "users" })
                    .where(({ u }) => eq(u("usersId"), user._id))
                    .limit(10)
            );
        }
    },
    public: {
        dependencies: {
            accounts: "account.accounts"
        },
        query: ({ accounts }: { accounts: Doc<"accounts">[] }) => {
            if (!accounts?.length) {
                throw new BadRequestError("Accounts are required");
            }
            console.log(
                "[GroupCollection] Public groups query - accounts:",
                accounts.map((a) => ({ id: a._id, name: a.name }))
            );
            return query((q) =>
                q
                    .from({ g: "groups" })
                    .where(({ g }) =>
                        and(
                            inArray(
                                g("accountId"),
                                accounts.map((a) => a._id)
                            ),
                            eq(g("public"), true)
                        )
                    )
                    .limit(10)
            );
        }
    }
};

/**
 * GroupCollection is a reactive data structure, designed to decouple
 * the state and data management from the UI components.
 *
 * It is designed to be entirely framework agnostic in such a way
 * that it can optionally be pushed into a worker.
 */
export interface GroupCollection {
    groups: ReturnType<typeof ReactiveValue>;
    public: ReturnType<typeof ReactiveValue>;
}

export const [GroupCollectionProvider, useGroupCollectionData] =
    createCollectionContext<GroupCollection>();

let groupCollectionInstance: BaseCollectionInstance | null = null;

export type TypedGroupRead = CreateTypedRead<"group", GroupCollectionState>;

export const groupCollection = (): BaseCollectionInstance => {
    if (groupCollectionInstance) {
        return groupCollectionInstance;
    }
    const base = BaseCollection();

    if (base.hasStore("group")) {
        return base;
    }

    base.addStore(
        "group",
        new Store({
            groups: ReactiveValue(),
            public: ReactiveValue()
        })
    );

    base.addQueries(queries);

    groupCollectionInstance = base;
    return base;
};

export default GroupCollectionProvider;
