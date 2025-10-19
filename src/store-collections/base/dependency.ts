import type { Value } from "convex/values";
import type {
    BaseCollectionConfig,
    DependentQueryDef,
    ReactiveValueType,
    TState
} from "../types";

export const Dependency = (config: BaseCollectionConfig) => {
    const handle = (
        queryKey: string,
        args: Value[],
        load: (queryKey: string, args: Value[]) => void,
        subscribe: (
            key: string,
            listener: (state: TState) => void
        ) => () => void
    ) => {
        const tryLoad = () => {
            try {
                load(queryKey, args);
                // If successful, we can remove the listeners
                unsubscribeFromAll();
                const index = config.disposers.indexOf(unsubscribeFromAll);
                if (index > -1) {
                    config.disposers.splice(index, 1);
                }
            } catch {
                // Dependency not ready, listener will try again on next update
            }
        };

        const unsubscribers = Object.keys(config.stores).map((key) =>
            subscribe(key, tryLoad)
        );

        const unsubscribeFromAll = () => {
            unsubscribers.forEach((unsubscribe) => {
                unsubscribe();
            });
        };

        config.disposers.push(unsubscribeFromAll);
    };

    const resolve = (
        queryKey: string,
        queryDef: DependentQueryDef
    ): Record<string, Value> => {
        const deps: Record<string, Value> = {};
        for (const key in queryDef.dependencies) {
            const path = queryDef.dependencies[key];
            const [storeKey, valueKey] = path.split(".");
            if (!storeKey || !valueKey) {
                throw new Error(
                    `[BaseCollection] Invalid dependency path "${path}" for query "${queryKey}".`
                );
            }
            const store = config.stores[storeKey];
            if (!store) {
                throw new Error(
                    `[BaseCollection] Dependency store "${storeKey}" not found for query "${queryKey}".`
                );
            }
            const reactiveValue = (store.state as TState)[
                valueKey
            ] as ReactiveValueType<Value>;
            if (!reactiveValue || !reactiveValue.hasInitialValue) {
                throw new Error(
                    `[BaseCollection] Dependency "${path}" for query "${queryKey}" is not yet available.`
                );
            }
            deps[key] = reactiveValue.value;
        }
        return deps;
    };

    return {
        handle,
        resolve
    };
};
