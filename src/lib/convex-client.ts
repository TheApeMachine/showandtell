import { BaseConvexClient } from "convex/browser";

/**
 * baseClient is a handle to BaseClient that provides a singleton instance.
 */
let baseClient: BaseConvexClient | null = null;

/**
 * BaseClient is a low-level Convex connection that is used to keep the collections
 * framework agnostic. This will allow us to push this into background workers in the future.
 */
export const BaseClient = (): BaseConvexClient => {
	if (baseClient) return baseClient;

	const convexUrl = import.meta.env.VITE_CONVEX_URL;

	if (!convexUrl)
		throw new Error("VITE_CONVEX_URL environment variable is not set!");

	const mainClient = (
		window as {
			convex?: {
				cachedSync?: {
					state?: {
						auth?: { value?: string };
					};
				};
			};
		}
	).convex;

	baseClient = new BaseConvexClient(convexUrl, () => {}, {
		verbose: import.meta.env.DEV,
	});

	baseClient.setAuth(
		async () => {
			return mainClient?.cachedSync?.state?.auth?.value;
		},
		(isAuthenticated) => {
			console.log(
				"[BaseClient] Auth status changed:",
				isAuthenticated ? "Authenticated" : "Not Authenticated",
			);
		},
	);

	return baseClient;
};
