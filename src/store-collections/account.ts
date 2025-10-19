import { Derived, Store } from "@tanstack/react-store";
import type { Doc } from "convex/_generated/dataModel";
import type { Account } from "@/features/account";
import type { SidebarGroupConfig } from "@/features/sidebar";
import { query } from "@/lib/convexql/query";
import { eq } from "@/lib/convexql/types";
import { BadRequestError } from "@/lib/ff/error";
import { createCollectionContext } from "@/providers/collection";
import {
    BaseCollection,
    type BaseCollectionInstance,
    ReactiveValue
} from "./base";
import { filterGroupsByModules, sidebarConfig } from "./sidebar-config";
import type { ReactiveValueType } from "./types";

const queries = {
    accounts: {
        dependencies: {
            user: "user.user"
        },
        query: ({ user }: { user: Doc<"users"> | null }) => {
            if (!user?._id) {
                throw new BadRequestError("User ID is required");
            }
            return query((q) =>
                q
                    .from({ a: "accounts" })
                    .join({ u: "users" })
                    .where(({ u }) => eq(u("usersId"), user._id))
                    .limit(10)
            );
        }
    }
};

/**
 * AccountCollection is a reactive data structure, designed to decouple
 * the state and data management from the UI components.
 *
 * It is designed to be entirely framework agnostic in such a way
 * that it can optionally be pushed into a worker.
 */
export interface AccountCollection {
    accounts: ReturnType<typeof ReactiveValue>;
}

export const [AccountCollectionProvider, useAccountCollectionData] =
    createCollectionContext<AccountCollection>();

let accountCollectionInstance: BaseCollectionInstance | null = null;

export const accountCollection = (): BaseCollectionInstance => {
    if (accountCollectionInstance) {
        return accountCollectionInstance;
    }

    const base = BaseCollection();

    if (base.hasStore("account")) {
        return base;
    }

    base.addStore(
        "account",
        new Store({
            accounts: ReactiveValue()
        })
    );

    base.addQueries(queries);

    const accountStore = base.getStore("account");

    // Create a single ReactiveValue for filteredSidebarGroups
    // This ensures the same promise is used throughout
    const filteredGroupsValue = ReactiveValue<SidebarGroupConfig[]>();

    base.addDerivative(
        "filteredSidebarGroups",
        new Derived({
            deps: [accountStore],
            fn: () => {
                const accountState = accountStore.state as {
                    accounts: ReactiveValueType<Account[]>;
                };
                const { accounts } = accountState;

                // When accounts load, compute and write filtered groups
                if (accounts?.hasInitialValue) {
                    const account = accounts.value?.[0];
                    const filtered = filterGroupsByModules(
                        sidebarConfig.groups,
                        account
                    );
                    filteredGroupsValue.write(filtered);
                }

                // Always return the same ReactiveValue instance
                return filteredGroupsValue;
            }
        })
    );

    accountCollectionInstance = base;
    return base;
};

export default AccountCollectionProvider;
