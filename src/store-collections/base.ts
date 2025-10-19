import { batch, type Derived, type Effect, Store } from "@tanstack/react-store";
import { api } from "convex/_generated/api";
import { type FunctionReference, getFunctionName } from "convex/server";
import type { Value } from "convex/values";
import { BaseClient } from "@/lib/convex-client";
import type { BuiltConvexQuery } from "@/lib/convexql/query";
import type { QueryPlan } from "@/lib/convexql/types";
import { Dependency } from "./base/dependency";
import type {
	BaseCollectionConfig,
	DependentQueryDef,
	Loader,
	ReactiveValueType,
	TArr,
	TState,
	TUpdater,
} from "./types";

function isReactiveValue(value: unknown): value is ReactiveValueType {
	return (
		value !== null &&
		typeof value === "object" &&
		"isReactiveValue" in value &&
		(value as { isReactiveValue: boolean }).isReactiveValue === true
	);
}

function isDependentQuery(query: unknown): query is DependentQueryDef {
	return (
		typeof query === "object" &&
		query !== null &&
		"dependencies" in query &&
		"query" in query
	);
}

export const ReactiveValue = <T>(defaultValue?: T, sync?: () => void) => {
	const hasDefault = defaultValue !== undefined;

	const config = {
		hasInitialValue: hasDefault,
		shouldSync: false,
		value: (hasDefault ? defaultValue : null) as T,
	};

	// Create ONE SINGLE IMMUTABLE promise that will be resolved when data arrives
	// This promise reference NEVER changes - React 19 Suspense requirement
	let resolvePromise: ((value: T) => void) | null = null;
	const promise = hasDefault
		? Promise.resolve(defaultValue as T)
		: new Promise<T>((resolve) => {
				resolvePromise = resolve;
			});

	const read = () => {
		return promise;
	};

	const write = (value: T) => {
		config.hasInitialValue = true;
		config.shouldSync = !!sync;
		config.value = value;

		// Resolve the ONE SINGLE promise if it's still pending
		if (resolvePromise) {
			resolvePromise(value);
			resolvePromise = null;
		}
	};

	return {
		get hasInitialValue() {
			return config.hasInitialValue;
		},
		isReactiveValue: true,
		read,
		get shouldSync() {
			return config.shouldSync;
		},
		get value() {
			return config.value;
		},
		write,
	};
};

export type BaseCollectionInstance = {
	addDerivative: <T>(key: string, derivative: Derived<T, TArr>) => void;
	addEffect: (effect: Effect) => void;
	addQueries: (queries: Record<string, Loader>) => void;
	addStore: <T>(key: string, store: Store<T, TUpdater<T>>) => void;
	config: BaseCollectionConfig;
	dispose: () => void;
	getStore: <T>(key: string) => Store<T, TUpdater<T>>;
	hasStore: (key: string) => boolean;
	load: (queryKey: string, args: Value[]) => void;
	read: (path: string, args?: Value[]) => Promise<Value>;
	sync: () => void;
	write: (path: string, value: Value) => void;
	writeMany: (updates: Record<string, Value>) => void;
};

let baseCollection: BaseCollectionInstance | null = null;

export const BaseCollection = (): BaseCollectionInstance => {
	const config: BaseCollectionConfig = {
		client: BaseClient(),
		derivatives: {},
		disposers: [],
		effects: [],
		queries: {},
		stores: {
			base: new Store({
				queries: [],
			}),
		},
		tokens: {},
	};

	const dependency = Dependency(config);

	config.client.addOnTransitionHandler((transition) => {
		for (const query of transition.queries) {
			if (query.modification.kind !== "Updated") continue;
			if (!query.modification.result?.success) continue;
			if (!query.modification.result?.value) continue;

			// Find the query key by token
			let queryKey: string | undefined;
			for (const [key, token] of Object.entries(config.tokens)) {
				if (token === query.token) {
					queryKey = key;
					break;
				}
			}

			if (!queryKey) continue;

			for (const storeName in config.stores) {
				const store = config.stores[storeName];
				if (Object.hasOwn(store.state, queryKey)) {
					const stateValue = (store.state as TState)[queryKey];
					if (isReactiveValue(stateValue)) {
						const reactiveValue = stateValue as ReactiveValueType;
						reactiveValue.write(query.modification.result.value);
						store.setState((s) => ({
							...(s as object),
							[queryKey]: reactiveValue,
						}));
						break;
					}
				}
			}
		}
	});

	const addStore = <T>(key: string, store: Store<T, TUpdater<T>>) => {
		if (config.stores[key]) {
			return;
		}
		config.stores[key] = store as Store<object, TUpdater<object>>;
	};

	const addQueries = (queries: Record<string, Loader>) => {
		Object.entries(queries).forEach(([key, query]) => {
			config.queries[key] = query;
		});
	};

	const addDerivative = <T>(key: string, derivative: Derived<T, TArr>) => {
		config.derivatives[key] = derivative as Derived<object, TArr>;
		config.disposers.push(derivative.mount());
	};

	const addEffect = (effect: Effect) => {
		config.effects.push(effect);
		config.disposers.push(effect.mount());
	};

	const dispose = () => {
		config.stores.base.setState({ queries: [] });
		for (const disposer of config.disposers) {
			disposer();
		}
		config.disposers = [];
		config.derivatives = {};
		config.effects = [];
		config.queries = {};
		config.tokens = {};
	};

	const load = (queryKey: string, args: Value[]) => {
		if (config.tokens[queryKey]) {
			return;
		}

		const queryDef = config.queries[queryKey];
		if (!queryDef) {
			throw new Error(
				`[Base Collection] Query with key "${queryKey}" not found.`,
			);
		}

		let queryFn: FunctionReference<"query">;
		let finalQuery: QueryPlan | BuiltConvexQuery | Record<string, Value>;

		if (isDependentQuery(queryDef)) {
			const deps = dependency.resolve(queryKey, queryDef);
			finalQuery = queryDef.query(deps, ...args);
			queryFn = api.convexql.engine.execute;
		} else if (typeof queryDef === "function") {
			finalQuery = queryDef(...args);
			queryFn = api.convexql.engine.execute;
		} else {
			finalQuery = {} as Record<string, Value>;
			queryFn = queryDef;
		}

		const { queryToken, unsubscribe } = config.client.subscribe(
			getFunctionName(queryFn as FunctionReference<"query">),
			finalQuery as Record<string, Value>,
		);

		config.tokens[queryKey] = queryToken;
		config.disposers.push(unsubscribe);
	};

	const subscribe = (
		key: string,
		listener: (state: TState) => void,
	): (() => void) => {
		const store = config.stores[key];
		if (!store) {
			throw new Error(`[BaseCollection] Store with key "${key}" not found.`);
		}
		return store.subscribe((value) => listener(value.currentVal as TState));
	};

	const read = (path: string, args: Value[] = []) => {
		const [storeKey, valueKey] = path.split(".");

		if (!storeKey || !valueKey) {
			throw new Error(
				`[BaseCollection] Invalid read path: "${path}". Must be in "storeName.propertyName" format.`,
			);
		}

		// Check if it's a derived value first
		const derivedValue = config.derivatives[valueKey];
		if (derivedValue) {
			const derived = derivedValue as Derived<ReactiveValueType<Value>, TArr>;
			return derived.state.read();
		}

		const store = config.stores[storeKey];
		if (!store) {
			throw new Error(
				`[BaseCollection] Store with key "${storeKey}" not found.`,
			);
		}

		const reactiveValue = (store.state as TState)[
			valueKey
		] as ReactiveValueType<Value>;

		if (!isReactiveValue(reactiveValue)) {
			return undefined;
		}

		// If no query has been loaded yet and one exists, load it
		if (!reactiveValue.hasInitialValue) {
			const query = config.queries[valueKey];
			if (query) {
				try {
					load(valueKey, args);
				} catch {
					dependency.handle(valueKey, args, load, subscribe);
				}
			}
		}

		// Always return the immutable promise from ReactiveValue
		// This is the SAME promise object every time - React 19 requirement
		return reactiveValue.read();
	};

	const write = (path: string, value: Value) => {
		const [storeKey, valueKey] = path.split(".");

		if (!storeKey || !valueKey) {
			throw new Error(
				`[BaseCollection] Invalid write path: "${path}". Must be in "storeName.propertyName" format.`,
			);
		}

		const store = config.stores[storeKey];
		if (!store) {
			throw new Error(
				`[BaseCollection] Store with key "${storeKey}" not found.`,
			);
		}

		const reactiveValue = (store.state as TState)[valueKey];
		if (!isReactiveValue(reactiveValue)) {
			throw new Error(
				`[BaseCollection] Value with key "${valueKey}" not found or is not a ReactiveValue in store "${storeKey}".`,
			);
		}

		reactiveValue.write(value);
		store.setState((s) => ({ ...(s as object) }));
	};

	const writeMany = (updates: Record<string, Value>) => {
		batch(() => {
			for (const [key, value] of Object.entries(updates)) {
				write(key, value);
			}
		});
	};

	const sync = () => {
		for (const [storeKey, store] of Object.entries(config.stores)) {
			for (const [stateKey, stateValue] of Object.entries(store.state)) {
				if (isReactiveValue(stateValue) && stateValue.shouldSync) {
					config.client.mutation(getFunctionName(api.convexql.mutator.upsert), {
						table: storeKey,
						[stateKey]: stateValue.value,
					} as Record<string, Value>);
				}
			}
		}
	};

	if (baseCollection) {
		return baseCollection;
	}

	const getStore = <T>(key: string) => {
		const store = config.stores[key];
		if (!store) {
			throw new Error(`[BaseCollection] Store with key "${key}" not found.`);
		}
		return store as Store<T, TUpdater<T>>;
	};

	const hasStore = (key: string): boolean => {
		return key in config.stores;
	};

	const baseCollectionInstance = {
		addDerivative,
		addEffect,
		addQueries,
		addStore,
		config,
		dispose,
		getStore,
		hasStore,
		load,
		read,
		sync,
		write,
		writeMany,
	};

	baseCollection = baseCollectionInstance;

	return baseCollection;
};
