import { useStore } from "@tanstack/react-store";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import type { BaseCollectionInstance } from "@/store-collections/base";

/**
 * Factory function to create a properly typed collection context.
 * This ensures type safety without unsafe casting.
 *
 * @returns A tuple of [Provider, useCollectionData hook]
 *
 * @example
 * ```typescript
 * interface MyState { count: number }
 * const [MyProvider, useMyData] = createCollectionContext<MyState>();
 * ```
 */
export const createCollectionContext = <TState,>() => {
	const CollectionDataContext = createContext<{
		collection: BaseCollectionInstance;
	} | null>(null);

	/**
	 * A generic provider that subscribes to a collection store
	 * and makes its state available to child components via context or render prop.
	 *
	 * Uses TanStack Store's `useStore` hook for efficient, concurrent-safe subscriptions.
	 */
	const CollectionProvider = ({
		collection,
		storeKey,
		children,
	}: {
		collection: BaseCollectionInstance;
		storeKey: string;
		children:
			| ReactNode
			| ((state: BaseCollectionInstance & TState) => ReactNode);
	}) => {
		const store = useMemo(
			() => collection.getStore(storeKey),
			[collection, storeKey],
		);

		const state = useStore(store);
		const contextValue = useMemo(() => ({ collection }), [collection]);

		return (
			<CollectionDataContext.Provider value={contextValue}>
				{typeof children === "function" ? children(state) : children}
			</CollectionDataContext.Provider>
		);
	};

	/**
	 * A hook to access the data from the nearest CollectionProvider.
	 * @throws Error if used outside of a CollectionProvider
	 */
	function useCollectionData(): BaseCollectionInstance {
		const data = useContext(CollectionDataContext);
		if (data === null) {
			throw new Error(
				"useCollectionData must be used within a CollectionProvider",
			);
		}
		return data.collection;
	}

	return [CollectionProvider, useCollectionData] as const;
};
