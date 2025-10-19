import type { Derived, Effect, Store } from "@tanstack/react-store";
import type { BaseConvexClient, QueryToken } from "convex/browser";
import type { FunctionReference } from "convex/server";
import type { BuiltConvexQuery } from "@/lib/convexql/query";
import type { QueryPlan } from "@/lib/convexql/types";

export type Telemetry = {
	backfillScans: number;
	joinQueries: number;
	dbGetCalls: number;
	resultCount: number;
	indexFields: string[];
	indexUsed: string;
	fastPath?: "id_eq" | "or_fanout" | "join_table_first";
	warnings: string[];
};

export type BaseCollectionConfig = {
	client: BaseConvexClient;
	derivatives: Record<string, Derived<object, TArr>>;
	disposers: (() => void)[];
	effects: Effect[];
	queries: Record<string, QueryDef | FunctionReference<"query">>;
	stores: Record<string, Store<object, TUpdater<object>>>;
	tokens: Record<string, QueryToken>;
};

export type QueryTokens = {
	key: string;
	token: QueryToken | null;
	unsubscribe: () => void;
};

// biome-ignore lint/suspicious/noExplicitAny: Because I'm Batman.
export type TArr = readonly any[];

export type TUpdater<T = Record<string, unknown>> = (prevValue: T) => T;
export type TState = Record<string, unknown>;

export interface ReactiveValueType<T = unknown> {
	readonly hasInitialValue: boolean;
	readonly shouldSync: boolean;
	readonly value: T;
	isReactiveValue: true;
	read: () => Promise<T>;
	write: (value: T) => void;
}

export interface StoreStateType {
	queries: QueryFunction[];
	[key: string]: unknown;
}

export type DependentQueryDef = {
	dependencies: Record<string, string>;
	query: (
		// biome-ignore lint/suspicious/noExplicitAny: Because I'm Batman.
		deps: Record<string, any>,
		...args: TArr
	) => QueryPlan | BuiltConvexQuery;
};

export type QueryDef =
	| ((...args: TArr) => QueryPlan | BuiltConvexQuery)
	| DependentQueryDef;

export type Loader = QueryDef | FunctionReference<"query">;

export type QueryFunction = {
	token: QueryToken;
	unsubscribe: () => void;
};
